import { AppIntentManager, AppIntentProtocol, LiveActivity } from "scripting"
import { countVisit, fetchToday, undoVisit, type ApiResult } from "./api"
import { ACTIVITY_NAME, DEBUG_KEY, FLASH_MS, LAST_STATE_KEY, SHARED, TAP_KEY, clock, withClockIn, type ChaxterState, type Flash } from "./config"

// No static import of ./live_activity: it imports this file, and the cycle would register the
// activity twice. The intent host still needs the registered builder before LiveActivity.from can
// update anything, so it is loaded lazily here, after both modules have finished initialising.
async function loadBuilder() {
  try { await import("./live_activity") } catch (error) { debug(`Builder: ${String(error)}`) }
}

// The last intent run, readable from index.tsx ("Diagnose") when an update does not show up.
function debug(message: string) {
  Storage.set(DEBUG_KEY, `${clock(new Date())} ${message}`, SHARED)
}

// Each activity is updated independently, so one failing activity does not block the others.
async function updateAll(state: ChaxterState) {
  const details = (await LiveActivity.getAllActivities()).filter((detail) => detail.state === "active")
  const results = await Promise.allSettled(details.map(async (detail) => {
    const activity = await LiveActivity.from(detail.id, ACTIVITY_NAME)
    if (!activity) return false
    return await activity.update(withClockIn(state)) !== false
  }))
  return results.filter((result) => result.status === "fulfilled" && result.value).length
}

// Rendering is best effort: a failed activity update must never stop a tap from being reconciled.
async function render(state: ChaxterState) {
  try { return await updateAll(state) } catch (error) { debug(`Anzeige: ${String(error)}`); return 0 }
}

const isLatestTap = (tap: string) => Storage.get<string>(TAP_KEY, SHARED) === tap

// Runs one tap as fast as possible: the request starts first, the activity shows the expected result
// right away, then the server's totals replace it. The highlight is cleared without making the intent
// wait, so the next tap is not held up.
async function runTap(request: Promise<ApiResult>, flash: Flash) {
  const tap = `${Date.now()}-${Math.random()}`
  Storage.set(TAP_KEY, tap, SHARED)
  const last = Storage.get<ChaxterState>(LAST_STATE_KEY, SHARED)
  await loadBuilder()
  if (last) {
    // Expected result, stored too, so quick follow-up taps build on it.
    const expected: ChaxterState = flash === "u15" || flash === "o15"
      ? { ...last, [flash]: last[flash] + 1, total: last.total + 1, flash, message: "" }
      : { ...last, flash, message: "" }
    Storage.set(LAST_STATE_KEY, expected, SHARED)
    await render(expected)
  }
  const result = await request
  // A newer tap started while this request ran. Its response (or its own rollback) is newer than
  // ours, so writing this one could put older totals back on screen.
  if (!isLatestTap(tap)) {
    debug(`${result.ok ? result.text : result.message} · überholt von neuerem Tipp`)
    return
  }
  // On failure the last known totals come back with the error underneath.
  const state: ChaxterState = result.ok ? result.state
    : { ...(last ?? { u15: 0, o15: 0, total: 0, changedAt: "–" }), refreshedAt: clock(new Date()), message: result.message, flash: "" }
  Storage.set(LAST_STATE_KEY, state, SHARED)
  const updated = await render({ ...state, flash: result.ok ? flash : "error" })
  debug(`${result.ok ? result.text : result.message} · aktualisiert ${updated}`)
  // Only the latest tap clears the highlight, with the latest totals.
  setTimeout(() => {
    if (!isLatestTap(tap)) return
    const latest = Storage.get<ChaxterState>(LAST_STATE_KEY, SHARED) ?? state
    void render({ ...latest, flash: "" })
  }, FLASH_MS)
}

// One error handler for every Live Activity button.
const perform = (start: () => Promise<ApiResult>, flash: Flash) => async () => {
  try { await runTap(start(), flash) } catch (error) { debug(`Fehler: ${String(error)}`) }
}

export const CountIntent = AppIntentManager.register({
  name: "ChaxterCountIntent",
  protocol: AppIntentProtocol.LiveActivityIntent,
  perform: async ({ group }: { group: "u15" | "o15" }) => perform(() => countVisit(group), group)(),
})

// Fetches the current totals without counting, so changes by other staff show up on demand.
// Not on a button yet; kept registered so a refresh control can be added without a new intent.
export const RefreshIntent = AppIntentManager.register({
  name: "ChaxterRefreshIntent",
  protocol: AppIntentProtocol.LiveActivityIntent,
  perform: async (_params: undefined) => perform(() => fetchToday(), "refresh")(),
})

export const UndoIntent = AppIntentManager.register({
  name: "ChaxterUndoIntent",
  protocol: AppIntentProtocol.LiveActivityIntent,
  perform: async (_params: undefined) => perform(undoVisit, "undo")(),
})
