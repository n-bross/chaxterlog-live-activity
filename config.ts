// Shared constants and state. This file must not import live_activity.tsx or app_intents.tsx:
// Scripting re-runs an entry file it reaches through an import cycle, and a second
// LiveActivity.register call with the same name throws.

// Keep in sync with script.json; tests/version.test.cjs fails when they differ.
export const VERSION = "1.5.0"
export const BASE_URL = "https://chaxterlog.jufo-grafing.de/api/v1"
export const ACTIVITY_NAME = "ChaxterLogActivity"
// Polling in the background needs Scripting PRO (BackgroundKeeper); without it Scripting shows an
// upgrade dialog. Set to false to use the activity without PRO: then only taps fetch the totals.
export const BACKGROUND_POLLING = true
const TOKEN_KEY = "chaxterlog.token"
// Storage is only visible to Live Activities and intents with the shared option.
export const SHARED = { shared: true }
export const LAST_STATE_KEY = "chaxterlog.lastState"
export const DEBUG_KEY = "chaxterlog.debug"
// Time and result of the last background poll, shown in the log on the next start.
export const POLL_DEBUG_KEY = "chaxterlog.lastPoll"
export const TAP_KEY = "chaxterlog.lastTap"
// A new run of index.tsx stores its id here; an older polling loop sees the change and ends.
export const RUNNER_KEY = "chaxterlog.runner"
// How the polling loop stays awake in the background (see audio.ts): "mix" silent audio alongside
// music, "nowPlaying" silent audio as the Now Playing app (stops other music), "off" none.
export const AUDIO_MODE: "mix" | "nowPlaying" | "off" = "mix"

// Clock-in reminder. Arriving at work (a background Shortcuts action records arrival, see README)
// shows an "Einstempeln" button that stays until it is tapped, and reminders follow after these
// minutes. After clocking in only the three counters remain; leaving reveals "Ausstempeln".
// Both buttons open the observed ZeusX page inside ChaxterLog; the user stamps there manually.
export const CLOCK_IN_URL = "https://zeiterfassung.grafing.de/ZeusX/content/workspace.aspx?id=ac6ee697-ebcd-4323-9acb-cafb0303a9ff"
// The only origin the embedded WebView may load and the observer scripts accept.
export const ZEUS_ORIGIN = CLOCK_IN_URL.match(/^https:\/\/[^/?#]+/)?.[0] ?? ""
// Query parameter of the link that copies the ZeusX recording (shortcut output and index.tsx).
export const ZEUS_LOG_PARAM = "zeusLog"
export const REMINDER_MINUTES = [10, 20, 30]

// Usual working hours, by weekday (0 = Sunday … 6 = Saturday), local "HH:MM". The location
// automations only act on their own inside these windows:
// - from … until: arrivals start the activity; outside, a notification only asks.
// - before leaveFrom: a departure is treated as tentative (GPS drift, a short errand) and only
//   asks after LEAVE_CONFIRM_MINUTES; arriving again in the meantime cancels the question.
// Starting the script by hand always works, also on other days.
export const SHIFTS: Record<number, { from: string; leaveFrom: string; until: string }> = {
  5: { from: "15:30", leaveFrom: "19:30", until: "23:30" }, // Freitag: Beginn 16–18 Uhr, Ende 20–22 Uhr
  6: { from: "15:30", leaveFrom: "19:30", until: "23:30" }, // Samstag: Beginn 16 Uhr, Ende 20–22 Uhr
}
export const LEAVE_CONFIRM_MINUTES = 10
const minutesOf = (hhmm: string) => {
  const [hours, minutes] = hhmm.split(":").map(Number)
  return hours * 60 + minutes
}
// "off": no usual shift at this time; "early": in a shift, before the usual end; "late": usual end window.
export function shiftPhase(date = new Date()): "off" | "early" | "late" {
  const shift = SHIFTS[date.getDay()]
  if (!shift) return "off"
  const now = date.getHours() * 60 + date.getMinutes()
  if (now < minutesOf(shift.from) || now > minutesOf(shift.until)) return "off"
  return now < minutesOf(shift.leaveFrom) ? "early" : "late"
}
const ARRIVED_KEY = "chaxterlog.arrivedOn"
const ARRIVED_AT_KEY = "chaxterlog.arrivedAt"
const CLOCKED_IN_KEY = "chaxterlog.clockedInOn"
const CLOCKED_OUT_KEY = "chaxterlog.clockedOutOn"
const CLOCK_IN_LINK_KEY = "chaxterlog.clockInLink"
const CLOCK_OUT_LINK_KEY = "chaxterlog.clockOutLink"

export type ChaxterState = {
  u15: number
  o15: number
  total: number
  // "HH:MM:SS" of the team's last change and of the last fetch; strings keep the state JSON-safe.
  changedAt: string
  refreshedAt: string
  message: string
  // Which button just succeeded ("u15", "o15", "undo", "refresh") or "error"; "" when idle.
  flash: Flash
  // Links behind the "Einstempeln" and "Ausstempeln" buttons; empty or missing hides a button.
  clockIn?: string
  clockOut?: string
}
export type Flash = "" | "u15" | "o15" | "undo" | "refresh" | "error"
// How long a confirmed tap stays highlighted before the activity returns to normal.
export const FLASH_MS = 1400

// The token lives in this script's Keychain, never in the code or the repository.
export const readToken = () => Keychain.get(TOKEN_KEY)
export const saveToken = (token: string) => Keychain.set(TOKEN_KEY, token)
export const clearToken = () => Keychain.remove(TOKEN_KEY)
export const isToken = (value: string) => /^chx_[0-9a-f]{64}$/.test(value)

const pad = (value: number) => String(value).padStart(2, "0")
export const clock = (date: Date) => `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`

// Days are the phone's calendar days, so the clock-in button starts fresh every morning.
const dayOf = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
export const today = () => dayOf(new Date())
const yesterday = () => {
  const date = new Date()
  date.setDate(date.getDate() - 1)
  return dayOf(date)
}
// A clock-in stays open until it is clocked out, also across midnight (late events). Only a
// clock-in from today or yesterday counts, so a forgotten clock-out does not linger for days.
// Days are "YYYY-MM-DD", so string order is date order.
const shiftOpen = () => {
  const clockedIn = Storage.get<string>(CLOCKED_IN_KEY, SHARED) ?? ""
  if (clockedIn !== today() && clockedIn !== yesterday()) return false
  return (Storage.get<string>(CLOCKED_OUT_KEY, SHARED) ?? "") < clockedIn
}
export const markArrived = (clockInLink: string, clockOutLink: string) => {
  // A new visit after clock-out starts with a fresh reminder, even on the same day.
  if (Storage.get<string>(ARRIVED_KEY, SHARED) !== today()) {
    if (!shiftOpen()) {
      Storage.set(CLOCKED_IN_KEY, "", SHARED)
      Storage.set(CLOCKED_OUT_KEY, "", SHARED)
    }
    Storage.set(ARRIVED_AT_KEY, new Date().toISOString(), SHARED)
  } else if (!Storage.get<string>(ARRIVED_AT_KEY, SHARED)) {
    Storage.set(ARRIVED_AT_KEY, new Date().toISOString(), SHARED)
  }
  Storage.set(ARRIVED_KEY, today(), SHARED)
  Storage.set(CLOCK_IN_LINK_KEY, clockInLink, SHARED)
  Storage.set(CLOCK_OUT_LINK_KEY, clockOutLink, SHARED)
}
// When this visit began; repeated arrivals during the same visit keep the first time.
export const arrivedAt = () => {
  const at = Date.parse(Storage.get<string>(ARRIVED_AT_KEY, SHARED) ?? "")
  return Number.isFinite(at) ? at : Date.now()
}
export const markClockedIn = () => Storage.set(CLOCKED_IN_KEY, today(), SHARED)
export const markClockedOut = () => Storage.set(CLOCKED_OUT_KEY, today(), SHARED)
export const clearArrival = () => Storage.set(ARRIVED_KEY, "", SHARED)
export const arrivedToday = () => Storage.get<string>(ARRIVED_KEY, SHARED) === today()
// The button shows from today's arrival until clock-in.
export const clockInPending = () => arrivedToday() && !shiftOpen() && Storage.get<string>(CLOCKED_IN_KEY, SHARED) !== today()
// The clock-out button shows from clock-in until clock-out.
export const clockOutPending = shiftOpen
export const clockOutLink = () => Storage.get<string>(CLOCK_OUT_LINK_KEY, SHARED) ?? ""
export const withClockIn = (state: ChaxterState): ChaxterState => ({
  ...state,
  clockIn: clockInPending() ? Storage.get<string>(CLOCK_IN_LINK_KEY, SHARED) ?? "" : "",
  clockOut: !arrivedToday() && clockOutPending() ? clockOutLink() : "",
})
