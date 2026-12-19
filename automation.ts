import { AbortController, LiveActivity, Notification, Script } from "scripting"
import {
  ACTIVITY_NAME, LAST_STATE_KEY, LEAVE_CONFIRM_MINUTES, REMINDER_MINUTES, RUNNER_KEY, SHARED, VERSION,
  arrivedAt, shiftPhase, arrivedToday, clearArrival, clockInPending, clockOutPending, markArrived, readToken, withClockIn, type ChaxterState,
} from "./config"

const AUTOMATION_DIAGNOSTIC_KEY = "chaxterlog.automationDiagnostic.v1"
export const readAutomationDiagnostic = () => Storage.get<string>(AUTOMATION_DIAGNOSTIC_KEY, SHARED) ?? "Noch keine Hintergrund-Ankunft aufgezeichnet."

// These finite operations also run in the Shortcuts extension while the phone is locked.
// No app launch, dialog or long-running polling belongs here. Arrival may fetch today's
// totals and attempt a direct start; the native intent host decides whether iOS permits it.
export async function updateRunning(state: ChaxterState) {
  const running = (await LiveActivity.getAllActivities()).filter(({ state }) => state === "active" || state === "stale")
  if (running.length === 0) return 0
  // index.tsx has already registered the builder. The separate intent host has not.
  if (Script.env === "intent") await import("./live_activity")
  // Each activity is independent: one failure must not hide the others' successful updates.
  const results = await Promise.allSettled(running.map(async (detail) => {
    const activity = await LiveActivity.from<ChaxterState>(detail.id, ACTIVITY_NAME)
    return !!activity && !!await activity.update(withClockIn(state))
  }))
  return results.filter((result) => result.status === "fulfilled" && result.value).length
}

async function updateLastState() {
  try {
    const last = Storage.get<ChaxterState>(LAST_STATE_KEY, SHARED)
    return last ? await updateRunning(last) : 0
  } catch (error) {
    console.log(`Live Activity nicht aktualisiert: ${String(error)}`)
    return 0
  }
}

export async function clearReminders() {
  // Each cleanup is independent: a cleanup failure must not prevent a new reminder.
  try { await Notification.removeAllPendingsOfCurrentScript() } catch (error) { console.log(String(error)) }
  try { await Notification.removeAllDeliveredsOfCurrentScript() } catch (error) { console.log(String(error)) }
}

// Delays are in seconds, so a later arrival link can schedule only the remaining reminders.
async function notify(title: string, body: string, url: string, seconds?: number) {
  try {
    return await Notification.schedule({
      title, body, interruptionLevel: "timeSensitive",
      ...(seconds === undefined ? {} : { trigger: new TimeIntervalNotificationTrigger({ timeInterval: seconds, repeats: false }) }),
      tapAction: { type: "openURL", url },
    })
  } catch (error) {
    console.log(`Erinnerung nicht verfügbar: ${String(error)}`)
    return false
  }
}

// The background intent has a short time budget; the read request must not use all of it.
const BACKGROUND_FETCH_TIMEOUT_MS = 7000

const running = async () => (await LiveActivity.getAllActivities()).some(({ state }) => state === "active" || state === "stale")

// Diagnostics are readable from Shortcuts; they must never carry the token.
function redact(text: string) {
  const token = readToken()
  const withoutToken = token ? text.split(token).join("[Token]") : text
  return withoutToken.replace(/Bearer\s+\S+/gi, "Bearer [Token]").replace(/chx_[0-9a-f]+/gi, "[Token]")
}

async function startMissingActivity() {
  try {
    // A failed update is not evidence that the activity disappeared.
    if (await running()) return { started: false, reason: "Vorhandene Live Activity konnte nicht aktualisiert werden." }
    const { fetchToday } = await import("./api")
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), BACKGROUND_FETCH_TIMEOUT_MS)
    let first
    try { first = await fetchToday(controller.signal) }
    finally { clearTimeout(timeout) }
    if (!first.ok) return { started: false, reason: first.message }
    // Departure or another arrival may have run while the request was in flight.
    if (!arrivedToday()) return { started: false, reason: "Verlassen während des Starts." }
    if (await running()) return { started: false, reason: "Live Activity wurde inzwischen gestartet." }
    const { ChaxterActivity } = await import("./live_activity")
    const started = await ChaxterActivity().start(withClockIn(first.state))
    if (started) Storage.set(LAST_STATE_KEY, first.state, SHARED)
    return { started, reason: started ? "" : "iOS/Scripting hat den direkten Start abgelehnt." }
  } catch (error) {
    return { started: false, reason: String(error) }
  }
}

function diagnosticStatus(updated: number, started: boolean) {
  if (updated > 0) return "updated"
  if (started) return "started"
  return "failed"
}

export async function arrive(background = false) {
  markArrived(
    Script.createRunSingleURLScheme(Script.name, { clockIn: "1" }),
    Script.createRunSingleURLScheme(Script.name, { clockOut: "1" }),
  )
  const updated = await updateLastState()
  const start = background && updated === 0 ? await startMissingActivity() : { started: false, reason: "" }
  const activityReady = updated > 0 || start.started
  const startError = redact(start.reason)
  if (background) Storage.set(AUTOMATION_DIAGNOSTIC_KEY, JSON.stringify({
    version: VERSION, at: new Date().toISOString(), status: diagnosticStatus(updated, start.started), reason: startError,
  }), SHARED)
  await clearReminders()
  // Re-read after the awaits above: a departure in the meantime cancels the reminders.
  const pending = clockInPending()
  // Whether the immediate "open ChaxterLog" notification was needed and scheduled.
  let launchNotificationScheduled = true
  let remindersScheduled = true
  if (pending) {
    // A notification tap can enter the foreground and start a missing activity. Linking directly
    // to clockIn would open ZeusX but leave the user without an activity afterwards.
    const link = Script.createRunSingleURLScheme(Script.name, { arrive: "1" })
    const launch = background && !activityReady
      ? notify("Einstempeln nicht vergessen", "Tippen, um ChaxterLog zu öffnen und die Live Activity zu starten.", link)
      : Promise.resolve(true)
    // Reminders count from the start of this visit. Tapping a reminder runs arrive again, which
    // must schedule only the remaining ones instead of starting the series over.
    const elapsed = (Date.now() - arrivedAt()) / 1000
    const reminders = REMINDER_MINUTES
      .map((minutes) => ({ minutes, seconds: Math.round(minutes * 60 - elapsed) }))
      .filter(({ seconds }) => seconds > 0)
      .map(({ minutes, seconds }) => notify("Einstempeln nicht vergessen", `Du bist seit ${minutes} Minuten in der Arbeit. Tippen, um ChaxterLog zu öffnen.`, link, seconds))
    launchNotificationScheduled = await launch
    remindersScheduled = (await Promise.all(reminders)).every(Boolean)
  }
  return {
    pending, updated, activityReady, startError, launchNotificationScheduled, remindersScheduled,
    notificationsScheduled: launchNotificationScheduled && remindersScheduled,
  }
}

export async function leave() {
  Storage.set(RUNNER_KEY, "", SHARED)
  clearArrival()
  const pending = clockOutPending()
  const updated = pending ? await updateLastState() : 0
  if (!pending) {
    try { await LiveActivity.endAllActivities({ dismissTimeInterval: 0 }) } catch (error) { console.log(`Live Activity nicht beendet: ${String(error)}`) }
  }
  await clearReminders()
  // Generate the link even if arrival never ran (for example after updating the script).
  const notificationsScheduled = !pending || await notify(
    "Ausstempeln nicht vergessen", "Du hast die Arbeit verlassen. Tippen zum Ausstempeln.",
    Script.createRunSingleURLScheme(Script.name, { clockOut: "1" }),
  )
  return { pending, updated, notificationsScheduled }
}

// The location automations call these instead of arrive/leave: they check the usual working hours
// (SHIFTS in config.ts) so a late, early or false location event does not start or end a visit.
const present = () => arrivedToday() || clockOutPending()

export async function scheduledArrive() {
  if (shiftPhase() === "off" && !present()) {
    const notified = await notify(
      "Bist du in der Arbeit?", "Ankunft außerhalb deiner üblichen Zeiten. Tippen, um ChaxterLog zu starten.",
      Script.createRunSingleURLScheme(Script.name, { arrive: "1" }),
    )
    return { kind: "outside" as const, notified }
  }
  // Also cancels a pending "Schon Feierabend?" question: arrive clears this script's notifications.
  return { kind: "arrived" as const, result: await arrive(true) }
}

export async function scheduledLeave() {
  if (shiftPhase() === "early" && present()) {
    // Keep the visit and the activity; only ask later. A new arrival before then removes the question.
    await clearReminders()
    const notified = await notify(
      "Schon Feierabend?", "Du hast die Arbeit früher als üblich verlassen. Tippen, wenn du wirklich gehst.",
      Script.createRunSingleURLScheme(Script.name, { leave: "1" }), LEAVE_CONFIRM_MINUTES * 60,
    )
    return { kind: "tentative" as const, notified }
  }
  return { kind: "left" as const, result: await leave() }
}

// Optional time automation (e.g. Friday 18:15, Saturday 16:15): a fallback when the location
// trigger did not fire. It only asks; it never records an arrival by itself.
export async function remindIfAbsent() {
  if (present()) return { kind: "present" as const }
  const notified = await notify(
    "Schon in der Arbeit?", "Deine Schicht beginnt normalerweise jetzt. Tippen, um ChaxterLog zu starten.",
    Script.createRunSingleURLScheme(Script.name, { arrive: "1" }),
  )
  return { kind: "asked" as const, notified }
}
