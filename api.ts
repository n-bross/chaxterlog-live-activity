import { fetch, type AbortSignal } from "scripting"
import { BASE_URL, clock, readToken, type ChaxterState } from "./config"

export type ApiResult = { ok: true; state: ChaxterState; text: string } | { ok: false; status: number; message: string }

// Each operation has exactly one path and method, so callers cannot mix them up.
const ENDPOINTS = {
  today: { path: "/today", method: "GET" },
  visit: { path: "/visit", method: "POST" },
  undo: { path: "/undo", method: "POST" },
} as const

const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0

// Turns a response body into a complete Live Activity state, or null if it is not one.
function parseState(data: unknown): { state: ChaxterState; text: string } | null {
  if (!data || typeof data !== "object") return null
  const body = data as Record<string, unknown>
  if (!count(body.u15) || !count(body.o15) || !count(body.total)) return null
  const updatedAt = typeof body.updatedAt === "string" || typeof body.updatedAt === "number" ? new Date(body.updatedAt) : null
  return {
    text: typeof body.text === "string" ? body.text : "",
    state: {
      u15: body.u15 as number,
      o15: body.o15 as number,
      total: body.total as number,
      changedAt: updatedAt && Number.isFinite(updatedAt.getTime()) ? clock(updatedAt) : "–",
      refreshedAt: clock(new Date()),
      message: "",
      flash: "",
    },
  }
}

// One request helper for the app, the intents and the polling loop. Every ChaxterLog
// response carries today's totals, so each call yields a complete Live Activity state.
async function callApi(operation: keyof typeof ENDPOINTS, body?: Record<string, unknown>, signal?: AbortSignal): Promise<ApiResult> {
  const token = readToken()
  if (!token) return { ok: false, status: 401, message: "Kein Token gespeichert. Skript in Scripting starten." }
  const { path, method } = ENDPOINTS[operation]
  let response
  try {
    response = await fetch(BASE_URL + path, {
      method,
      ...(signal ? { signal } : {}),
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      ...(method === "POST" ? { body: JSON.stringify(body ?? {}) } : {}),
    })
  } catch {
    return { ok: false, status: 0, message: "Keine Verbindung zu ChaxterLog." }
  }
  let data: unknown = null
  try { data = await response.json() } catch { /* empty or non-JSON body */ }
  if (!response.ok) {
    const error = data && typeof data === "object" ? data as Record<string, unknown> : {}
    let message = `Fehler ${response.status}`
    if (typeof error.text === "string") message = error.text
    else if (typeof error.error === "string") message = error.error
    return { ok: false, status: response.status, message }
  }
  const parsed = parseState(data)
  if (!parsed) return { ok: false, status: response.status, message: "Unerwartete Antwort von ChaxterLog." }
  return { ok: true, ...parsed }
}

export const fetchToday = (signal?: AbortSignal) => callApi("today", undefined, signal)
export const countVisit = (group: "u15" | "o15") => callApi("visit", { group })
export const undoVisit = () => callApi("undo")
