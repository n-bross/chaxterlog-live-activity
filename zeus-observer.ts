// Injected into the user's own WebView. Never reads forms, cookies or network traffic.
// The selectors and the label are shared by the observer and its readiness probe, so the probe
// reports a button only if the observer would also record a tap on it.
const BUTTON_SELECTOR = "#uiBookingActions button"
const BUTTON_LABEL = "Kommt/Geht"
const RESULT_ID = "TerminalResult"
const LOGIN_PATH = /\/Account\/LogOn\.aspx/i
// How long after a tap terminal changes still count as its response.
const TAP_WINDOW_MS = 60_000

export function observerScript(origin: string) {
  return `
(() => {
  const ORIGIN = ${JSON.stringify(origin)}, BUTTON_SELECTOR = ${JSON.stringify(BUTTON_SELECTOR)}, BUTTON_LABEL = ${JSON.stringify(BUTTON_LABEL)};
  const RESULT_ID = ${JSON.stringify(RESULT_ID)}, TAP_WINDOW_MS = ${TAP_WINDOW_MS};
  if (!ORIGIN || location.origin !== ORIGIN || !document.documentElement || window.__zeusObserverInstalled) return;
  window.__zeusObserverInstalled = true;
  window.__zeusObserverDeliveryFailures = 0;
  let activeTap = null;
  let tapStartedAt = 0;
  let previous = '';
  let changes = 0;
  let lastResult = null;
  const snapshot = () => {
    const result = document.getElementById(RESULT_ID);
    lastResult = result || null;
    if (!result) return null;
    return {
      text: (result.innerText || result.textContent || '').trim().slice(0, 4000),
      fields: Array.from(result.querySelectorAll('.term-result-status, .term-result-action, .term-result-time, .term-result-value, .term-result-type'))
        .slice(0, 30).map(e => ({ tag: e.tagName, className: e.className, text: (e.textContent || '').trim().slice(0, 300) })),
    };
  };
  // A failed delivery is counted (bounded) for the readiness probe and forgets the last snapshot,
  // so the next change sends the current result again instead of treating it as delivered.
  const failed = () => {
    window.__zeusObserverDeliveryFailures = Math.min(1000, (window.__zeusObserverDeliveryFailures || 0) + 1);
    previous = '';
  };
  const send = (kind, result) => {
    if (!activeTap) return;
    try {
      const reply = window.webkit.messageHandlers.zeusObservation.postMessage({
        kind, at: new Date().toISOString(), tapAt: activeTap,
        button: BUTTON_LABEL, result,
      });
      if (reply && reply.catch) reply.catch(failed);
    } catch (_) { failed(); }
  };
  const isTerminalButton = (element) => !!element && (element.textContent || '').trim() === BUTTON_LABEL;
  document.addEventListener('click', event => {
    if (!event.isTrusted) return;
    const button = event.target?.closest?.(BUTTON_SELECTOR);
    if (!isTerminalButton(button)) return;
    activeTap = new Date().toISOString();
    tapStartedAt = Date.now();
    changes = 0;
    const result = snapshot();
    previous = JSON.stringify(result);
    send('tap', result);
  }, true);
  const contains = (node, other) => !!node && !!other && (node === other || (typeof node.contains === 'function' && node.contains(other)));
  // Only mutations inside the terminal result, or ones that add or remove it, need a new snapshot.
  const touchesResult = (records) => {
    if (!Array.isArray(records)) return true;
    const current = document.getElementById(RESULT_ID);
    return records.some(record => {
      if (contains(current, record.target) || contains(lastResult, record.target)) return true;
      if (record.type !== 'childList') return false;
      return [...(record.addedNodes || []), ...(record.removedNodes || [])]
        .some(node => contains(node, current) || contains(node, lastResult));
    });
  };
  new MutationObserver((records) => {
    if (!activeTap) return;
    if (Date.now() - tapStartedAt > TAP_WINDOW_MS || changes >= 60) { activeTap = null; return; }
    if (!touchesResult(records)) return;
    const result = snapshot();
    if (!result) return;
    const serialized = JSON.stringify(result);
    if (serialized === previous) return;
    previous = serialized;
    changes++;
    send('result', result);
  }).observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
})();`
}

export type Observation = {
  kind: "tap" | "result"
  at: string
  tapAt: string
  button: "Kommt/Geht"
  result: null | { text: string; fields: { tag: string; className: string; text: string }[] }
}

// The native side only accepts the small, explicit observation schema.
export function normalizeObservation(value: unknown): Observation | null {
  if (!value || typeof value !== "object") return null
  const data = value as Record<string, unknown>
  if ((data.kind !== "tap" && data.kind !== "result") || data.button !== "Kommt/Geht"
    || typeof data.at !== "string" || !Number.isFinite(Date.parse(data.at))
    || typeof data.tapAt !== "string" || !Number.isFinite(Date.parse(data.tapAt))) return null
  // A tap may carry the terminal state before the tap (or null); a result must carry the result.
  if (data.result === null && data.kind === "tap") {
    return { kind: data.kind, at: data.at, tapAt: data.tapAt, button: "Kommt/Geht", result: null }
  }
  if (!data.result || typeof data.result !== "object") return null
  const raw = data.result as Record<string, unknown>
  if (typeof raw.text !== "string" || !Array.isArray(raw.fields)) return null
  const result = {
    text: raw.text.slice(0, 4000),
    fields: raw.fields.slice(0, 30).filter((f) => f && typeof f.tag === "string" && typeof f.className === "string" && typeof f.text === "string")
      .map((f) => ({ tag: f.tag.slice(0, 20), className: f.className.slice(0, 150), text: f.text.slice(0, 300) })),
  }
  return { kind: data.kind, at: data.at, tapAt: data.tapAt, button: "Kommt/Geht", result }
}

// Returns only readiness flags and counters; never page text, login values, cookies or request data.
export function observerStatusScript(origin: string) {
  return `return (() => {
  const ORIGIN = ${JSON.stringify(origin)}, BUTTON_SELECTOR = ${JSON.stringify(BUTTON_SELECTOR)}, BUTTON_LABEL = ${JSON.stringify(BUTTON_LABEL)};
  const allowed = !!ORIGIN && location.origin === ORIGIN;
  return {
    originAllowed: allowed,
    installed: allowed && window.__zeusObserverInstalled === true,
    bridgeAvailable: allowed && typeof window.webkit?.messageHandlers?.zeusObservation?.postMessage === 'function',
    loginPage: allowed && ${LOGIN_PATH.toString()}.test(location.pathname),
    terminalButtonFound: allowed && Array.from(document.querySelectorAll(BUTTON_SELECTOR)).some(b => (b.textContent || '').trim() === BUTTON_LABEL),
    terminalResultFound: allowed && !!document.getElementById(${JSON.stringify(RESULT_ID)}),
    frameCount: allowed ? Math.min(100, document.querySelectorAll('iframe').length) : 0,
    deliveryFailures: allowed ? Math.min(1000, Number(window.__zeusObserverDeliveryFailures) || 0) : 0,
  };
})();`
}
