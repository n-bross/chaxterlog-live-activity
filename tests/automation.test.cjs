const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const compile = (name) => ts.transpileModule(readFileSync(join(__dirname, '..', name), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

// A fixed local time (well away from midnight) that the tests advance explicitly.
const NOON = new Date(2026, 10, 28, 12, 0, 0).getTime()
function fixedClock(start = NOON) {
  let now = start
  class FixedDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super(now) }
    static now() { return now }
  }
  return { Date: FixedDate, advance: (ms) => { now += ms } }
}

const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }

function harness({
  active = false, notificationFailure, updateFails = false, endFails = false, startAllowed = false, fetchHangs = false,
  startError, fetchResponse, onFetch, activities, failingIds = [], start,
} = {}) {
  // Shared storage is what the app, the Live Activity and the Shortcuts intent all see; local
  // storage is per host. Production code must use the shared one for every key here.
  const shared = new Map(), local = new Map(), notices = [], updates = [], ends = [], starts = [], requests = [], timers = []
  const clock = fixedClock(start)
  let builderLoads = 0, cleanups = 0, activityRunning = active
  const context = vm.createContext({
    exports: {}, console: { log() {} }, Date: clock.Date,
    Storage: {
      get: (key, options) => (options?.shared ? shared : local).get(key),
      set: (key, value, options) => (options?.shared ? shared : local).set(key, value),
    },
    Keychain: { get: () => 'chx_' + 'a'.repeat(64) },
    // Timers only run when a test fires them, so deadlines are checked by value, not by waiting.
    setTimeout: (callback, ms) => { const timer = { callback, ms, cleared: false }; timers.push(timer); return timer },
    clearTimeout: (timer) => { if (timer) timer.cleared = true },
    fetch: async (url, options) => { requests.push({ url, ...options })
      if (onFetch) await onFetch()
      if (fetchHangs) return new Promise((_, reject) => {
        if (options.signal?.aborted) reject(new Error('aborted'))
        else options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
      return fetchResponse ?? { ok: true, status: 200, json: async () => ({ u15: 11, o15: 12, total: 23 }) } },
    TimeIntervalNotificationTrigger: class { constructor(options) { Object.assign(this, options) } },
  })
  const load = (file) => vm.runInContext('(function(exports, require) {' + compile(file) + '; return exports; })', context)({}, context.require)
  const config = load('config.ts')
  const last = { u15: 7, o15: 8, total: 15, changedAt: '', refreshedAt: '', message: '', flash: '' }
  shared.set(config.LAST_STATE_KEY, last)
  shared.set(config.RUNNER_KEY, 'polling-run')
  context.require = (name) => {
    if (name === './config') return config
    if (name === './live_activity') { builderLoads++; return { ChaxterActivity: () => ({ start: async (state) => {
      starts.push(state)
      if (startError) throw new Error(startError)
      if (startAllowed) activityRunning = true
      return startAllowed
    } }) } }
    if (name === './api') return load('api.ts')
    if (name !== 'scripting') throw new Error('Unexpected background import: ' + name)
    return {
      AbortController, fetch: context.fetch,
      Script: { name: 'Custom Name', env: 'intent', createRunSingleURLScheme: (name, params) => 'scripting://run_single/' + encodeURIComponent(name) + '?' + new URLSearchParams(params) },
      Notification: {
        removeAllPendingsOfCurrentScript: async () => { cleanups++; if (notificationFailure === 'clear') throw new Error('cleanup failed') },
        removeAllDeliveredsOfCurrentScript: async () => {},
        schedule: async (options) => { notices.push(options); if (notificationFailure === 'throw') throw new Error('permission denied'); return notificationFailure !== 'false' },
      },
      LiveActivity: {
        getAllActivities: async () => activities ?? (activityRunning ? [{ id: 'activity', state: 'active' }] : []),
        from: async (id) => ({ update: async (state) => { updates.push(state); if (updateFails || failingIds.includes(id)) throw new Error('update unavailable'); return true } }),
        endAllActivities: async (options) => { ends.push(options); if (endFails) throw new Error('activity unavailable'); activityRunning = false; return true },
      },
    }
  }
  const automation = load('automation.ts')
  return {
    automation, config, values: shared, local, notices, updates, ends, starts, requests, timers, clock,
    builderLoads: () => builderLoads, cleanups: () => cleanups, setActive: (value) => { activityRunning = value },
  }
}

test('a rejected background start keeps clock-in pending and immediately offers the fallback notification', async () => {
  const h = harness()
  const result = await h.automation.arrive(true)
  assert.equal(h.config.clockInPending(), true)
  assert.equal(result.pending, true)
  assert.equal(result.updated, 0)
  assert.equal(result.notificationsScheduled, true)
  assert.equal(result.launchNotificationScheduled, true)
  assert.equal(h.builderLoads(), 1)
  assert.equal(h.notices.length, 4)
  assert.equal(h.notices[0].trigger, undefined)
  assert.match(h.notices[0].tapAction.url, /Custom%20Name\?arrive=1/)
  assert.deepEqual(h.notices.slice(1).map(n => n.trigger.timeInterval), [600, 1200, 1800])
  assert.ok(h.notices.every(n => /arrive=1/.test(n.tapAction.url)), 'reminders must also allow creating a missing activity')
  assert.equal(h.values.get(h.config.RUNNER_KEY), 'polling-run')
  assert.equal(h.local.size, 0, 'all state must live in shared storage')
})

test('background arrival can update an already running activity', async () => {
  const h = harness({ active: true })
  const result = await h.automation.arrive(true)
  assert.equal(result.updated, 1)
  assert.equal(h.updates[0].u15, 7)
  assert.match(h.updates[0].clockIn, /clockIn=1/)
  assert.equal(h.builderLoads(), 1)
})

test('background departure shows clock-out and sends a reminder while stopping polling', async () => {
  const h = harness({ active: true })
  await h.automation.arrive(true)
  h.config.markClockedIn()
  h.notices.length = 0
  const result = await h.automation.leave()
  assert.equal(h.config.arrivedToday(), false)
  assert.equal(h.config.clockOutPending(), true)
  assert.equal(h.values.get(h.config.RUNNER_KEY), '')
  assert.equal(result.updated, 1)
  assert.equal(h.updates.at(-1).clockIn, '')
  assert.match(h.updates.at(-1).clockOut, /clockOut=1/)
  assert.equal(h.notices.length, 1)
  assert.match(h.notices[0].tapAction.url, /clockOut=1/)
  assert.equal(h.ends.length, 0)
})

test('departure still offers clock-out when no Live Activity exists or update fails', async () => {
  for (const options of [{}, { active: true, updateFails: true }]) {
    const h = harness(options)
    h.config.markClockedIn()
    const result = await h.automation.leave()
    assert.equal(result.updated, 0)
    assert.equal(result.notificationsScheduled, true)
    assert.match(h.notices[0].tapAction.url, /Custom%20Name\?clockOut=1/)
  }
})

test('departure without a pending clock-out dismisses the activity immediately', async () => {
  const h = harness({ active: true })
  const result = await h.automation.leave()
  assert.equal(result.pending, false)
  assert.equal(h.ends[0].dismissTimeInterval, 0)
  assert.equal(h.notices.length, 0)
})

for (const notificationFailure of ['clear', 'throw', 'false']) {
  test(`notification ${notificationFailure} failure does not prevent arrival and departure state changes`, async () => {
    const h = harness({ active: true, notificationFailure })
    const arrival = await h.automation.arrive(true)
    assert.equal(h.config.clockInPending(), true)
    assert.match(h.updates[0].clockIn, /clockIn=1/)
    assert.equal(arrival.notificationsScheduled, notificationFailure === 'clear')
    h.config.markClockedIn()
    const departure = await h.automation.leave()
    assert.equal(h.config.arrivedToday(), false)
    assert.match(h.updates.at(-1).clockOut, /clockOut=1/)
    assert.equal(departure.notificationsScheduled, notificationFailure === 'clear')
  })
}

test('repeated arrival after clock-in does not create a second clock-in reminder', async () => {
  const h = harness({ active: true })
  await h.automation.arrive(true)
  h.config.markClockedIn()
  h.notices.length = 0
  const result = await h.automation.arrive(true)
  assert.equal(result.pending, false)
  assert.equal(h.notices.length, 0)
  assert.equal(h.updates.at(-1).clockIn, '')
})

test('tapping a reminder schedules only the remaining reminders of the same visit', async () => {
  const h = harness({ active: true })
  await h.automation.arrive(true)
  h.clock.advance(12 * 60 * 1000)
  h.notices.length = 0
  await h.automation.arrive()
  assert.deepEqual(h.notices.map(n => n.trigger.timeInterval), [8 * 60, 18 * 60])
  assert.deepEqual(h.notices.map(n => n.body.match(/seit (\d+)/)[1]), ['20', '30'])
  h.clock.advance(20 * 60 * 1000)
  h.notices.length = 0
  await h.automation.arrive()
  assert.equal(h.notices.length, 0, 'after the last deadline no reminder is postponed again')
})

test('a shift that started before midnight is still open for departure after midnight', async () => {
  const h = harness({ active: true })
  h.clock.advance(11 * 60 * 60 * 1000) // 23:00
  await h.automation.arrive(true)
  h.config.markClockedIn()
  h.clock.advance(2 * 60 * 60 * 1000) // 01:00 the next day
  assert.equal(h.config.clockOutPending(), true)
  // Arriving again after midnight must neither erase the open shift nor ask for a new clock-in.
  await h.automation.arrive(true)
  assert.equal(h.config.clockOutPending(), true)
  assert.equal(h.config.clockInPending(), false)
  h.notices.length = 0
  const result = await h.automation.leave()
  assert.equal(result.pending, true)
  assert.equal(h.ends.length, 0)
  assert.match(h.notices[0].tapAction.url, /clockOut=1/)
  h.config.markClockedOut()
  assert.equal(h.config.clockOutPending(), false)
})

test('a forgotten clock-out does not stay pending for days', () => {
  const h = harness()
  h.config.markClockedIn()
  h.clock.advance(2 * 24 * 60 * 60 * 1000)
  assert.equal(h.config.clockOutPending(), false)
})

// A failed system API must not leave the old arrival reminders scheduled after departure.
test('departure clears arrival reminders even when ending an activity throws', async () => {
  const h = harness({ endFails: true })
  await h.automation.leave()
  assert.equal(h.config.arrivedToday(), false)
  assert.equal(h.cleanups(), 1)
})

test('arrival starts a missing activity directly through the background intent without an unlock notification', async () => {
  const h = harness({ startAllowed: true })
  const result = await h.automation.arrive(true)
  assert.equal(h.starts.length, 1, 'arrival must actually attempt LiveActivity.start instead of assuming it requires the foreground')
  assert.equal(result.activityReady, true)
  assert.equal(h.starts[0].u15, 11)
  assert.match(h.starts[0].clockIn, /clockIn=1/)
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].method, 'GET')
  assert.match(h.requests[0].url, /\/today$/)
  assert.equal(h.notices.length, 3, 'only delayed stamping reminders remain; no tap is needed to start')
  assert.ok(h.notices.every(notice => notice.trigger))
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].cleared, true, 'the read deadline must be cancelled once the request finishes')
})

test('a failed update of an existing activity never creates a duplicate activity', async () => {
  const h = harness({ active: true, updateFails: true, startAllowed: true })
  const result = await h.automation.arrive(true)
  assert.equal(h.starts.length, 0)
  assert.equal(h.requests.length, 0)
  assert.equal(result.activityReady, false)
  assert.equal(h.notices.length, 4)
})

test('departure during the read request prevents a stale arrival from starting an activity', async () => {
  let h
  h = harness({ startAllowed: true, onFetch: () => h.automation.leave() })
  const result = await h.automation.arrive(true)
  assert.equal(h.starts.length, 0)
  assert.equal(result.activityReady, false)
  assert.equal(result.pending, false)
  assert.equal(h.notices.length, 0, 'the older arrival must not schedule clock-in reminders after departure')
})

test('another run starting the activity during the read request prevents a duplicate start', async () => {
  let h
  h = harness({ startAllowed: true, onFetch: () => h.setActive(true) })
  const result = await h.automation.arrive(true)
  assert.equal(h.starts.length, 0)
  assert.match(result.startError, /inzwischen/)
})

test('a stalled read request is aborted at the seven second deadline so arrival can still schedule its fallback', async () => {
  const h = harness({ fetchHangs: true })
  let result
  const arrival = h.automation.arrive(true).then(value => { result = value })
  await flush()
  assert.equal(result, undefined, 'arrival waits for the request until the deadline')
  assert.equal(h.timers.length, 1)
  assert.equal(h.timers[0].ms, 7000)
  h.timers[0].callback()
  await arrival
  assert.equal(h.requests[0].signal.aborted, true)
  assert.equal(h.starts.length, 0)
  assert.equal(result.activityReady, false)
  assert.equal(h.notices.length, 4)
})

test('the background start outcome remains readable without opening the app or exporting secrets', async () => {
  const h = harness()
  await h.automation.arrive(true)
  const diagnostic = h.automation.readAutomationDiagnostic()
  const data = JSON.parse(diagnostic)
  assert.equal(data.status, 'failed')
  assert.equal(data.version, h.config.VERSION)
  assert.match(data.reason, /abgelehnt/)
  assert.ok(data.at)
  assert.doesNotMatch(diagnostic, /chx_|Authorization|Bearer/)
})

const SECRET = 'chx_' + 'a'.repeat(64)
for (const [name, options] of [
  ['API error body', { fetchResponse: { ok: false, status: 500, json: async () => ({ error: `boom Bearer ${SECRET}` }) } }],
  ['native start exception', { startError: `native failure ${SECRET} Authorization: Bearer ${SECRET}` }],
]) {
  test(`a ${name} containing the token is redacted from the stored diagnostic and shortcut result`, async () => {
    const h = harness(options)
    const result = await h.automation.arrive(true)
    const diagnostic = h.automation.readAutomationDiagnostic()
    assert.ok(JSON.parse(diagnostic).reason.length > 0)
    assert.equal(diagnostic.includes(SECRET), false)
    assert.equal(result.startError.includes(SECRET), false)
  })
}

test('one failing activity does not hide successful updates of the others', async () => {
  const h = harness({ activities: [{ id: 'a', state: 'active' }, { id: 'b', state: 'active' }], failingIds: ['a'] })
  assert.equal(await h.automation.updateRunning(h.values.get(h.config.LAST_STATE_KEY)), 1)
  assert.equal(h.updates.length, 2, 'both activities must be attempted')
})

// 28.11.2026 is a Saturday, 27.11.2026 a Friday, 26.11.2026 a Thursday.
const at = (day, hours, minutes = 0) => new Date(2026, 10, day, hours, minutes, 0).getTime()

test('shiftPhase follows the usual Friday and Saturday hours', () => {
  const { config } = harness()
  const phase = (day, h, m) => config.shiftPhase(new Date(2026, 10, day, h, m))
  assert.equal(phase(27, 15, 0), 'off')
  assert.equal(phase(27, 17, 30), 'early')
  assert.equal(phase(27, 21, 15), 'late')
  assert.equal(phase(28, 16, 0), 'early')
  assert.equal(phase(28, 23, 45), 'off')
  assert.equal(phase(26, 17, 0), 'off', 'Thursday is no usual working day')
})

test('a scheduled arrival during the shift starts the visit as before', async () => {
  const h = harness({ start: at(27, 17, 10) })
  const result = await h.automation.scheduledArrive()
  assert.equal(result.kind, 'arrived')
  assert.equal(h.config.arrivedToday(), true)
  assert.equal(h.config.clockInPending(), true)
})

test('a scheduled arrival outside the usual hours records nothing and only asks', async () => {
  const h = harness({ start: at(26, 17, 0) })
  const result = await h.automation.scheduledArrive()
  assert.equal(result.kind, 'outside')
  assert.equal(h.config.arrivedToday(), false)
  assert.equal(h.starts.length, 0)
  assert.equal(h.notices.length, 1)
  assert.equal(h.notices[0].trigger, undefined)
  assert.match(h.notices[0].tapAction.url, /arrive=1/)
})

test('an early departure keeps the visit and asks later; arriving again cancels the question', async () => {
  const h = harness({ start: at(28, 16, 5), active: true })
  await h.automation.scheduledArrive()
  h.notices.length = 0
  const cleanupsBefore = h.cleanups()
  const result = await h.automation.scheduledLeave()
  assert.equal(result.kind, 'tentative')
  assert.equal(h.config.arrivedToday(), true)
  assert.equal(h.ends.length, 0)
  assert.equal(h.notices.length, 1)
  assert.equal(h.notices[0].trigger.timeInterval, 600)
  assert.match(h.notices[0].tapAction.url, /leave=1/)
  assert.equal(h.cleanups(), cleanupsBefore + 1)
  h.clock.advance(5 * 60 * 1000)
  await h.automation.scheduledArrive()
  assert.equal(h.cleanups(), cleanupsBefore + 2, 'the new arrival clears the pending question')
})

test('a departure in the usual end window ends the visit right away', async () => {
  const h = harness({ start: at(27, 17, 0), active: true })
  await h.automation.scheduledArrive()
  h.clock.advance(4 * 60 * 60 * 1000)
  const result = await h.automation.scheduledLeave()
  assert.equal(result.kind, 'left')
  assert.equal(h.config.arrivedToday(), false)
  assert.equal(h.ends.length, 1)
})

test('an early departure without a visit is handled like a normal departure', async () => {
  const h = harness({ start: at(27, 17, 0) })
  const result = await h.automation.scheduledLeave()
  assert.equal(result.kind, 'left')
})

test('remindIfAbsent asks once when no arrival was recorded and stays quiet otherwise', async () => {
  const h = harness({ start: at(27, 18, 15) })
  assert.equal((await h.automation.remindIfAbsent()).kind, 'asked')
  assert.match(h.notices[0].tapAction.url, /arrive=1/)
  await h.automation.scheduledArrive()
  h.notices.length = 0
  assert.equal((await h.automation.remindIfAbsent()).kind, 'present')
  assert.equal(h.notices.length, 0)
})
