const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const root = join(__dirname, '..')
const compile = (file) => ts.transpileModule(readFileSync(join(root, file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }
const baseState = { u15: 1, o15: 2, total: 3, changedAt: '', refreshedAt: '', message: '', flash: '' }

// ticks: how many polling iterations run before the runner is invalidated and the loop ends.
// fetches: API results in order (the last one repeats). updates: activity update results in order.
function harness({
  action = 'clockIn', resume = false, opened = true, fetchFails = false, background = resume, notificationFailure,
  ticks = 0, fetches, updateResults = [], onFetch,
} = {}) {
  const values = new Map(), calls = []
  let active = true, visible = true, onResume, config, tick = 0, fetchCount = 0, pendingResume, resumed = false
  let token = 'chx_' + 'b'.repeat(64)
  // Scripting exports Notification from its module, rather than as a global.
  const notifications = {
    removeAllPendingsOfCurrentScript: async () => { if (notificationFailure === 'clear') throw new Error('Notifications unavailable'); calls.push({ kind: 'clear' }) },
    removeAllDeliveredsOfCurrentScript: async () => { if (notificationFailure === 'delivered') throw new Error('Notification cleanup failed') },
    schedule: async (options) => { if (notificationFailure === 'schedule') throw new Error('Notifications denied'); calls.push({ kind: 'schedule', options }); return true },
  }
  const context = vm.createContext({
    exports: {}, console: { log() {} },
    Storage: { get: (key) => values.get(key), set: (key, value) => values.set(key, value), remove: (key) => values.delete(key) },
    Keychain: { get: () => token, remove: () => { calls.push({ kind: 'clearToken' }); token = undefined } },
    TimeIntervalNotificationTrigger: class {},
    Dialog: { alert: async () => calls.push({ kind: 'alert' }) },
    BackgroundKeeper: { keepAlive: async () => { calls.push({ kind: 'keepAlive' }); return true }, stopKeepAlive: async () => {} },
    // Each poll sleep: deliver a pending resume event while its listener is still registered,
    // then either let the loop run one more iteration or stop it through the runner key.
    setTimeout: async (callback) => {
      if (pendingResume && onResume) { const event = pendingResume; pendingResume = undefined; await onResume(event); resumed = true }
      if (tick++ >= ticks) values.set(config.RUNNER_KEY, '')
      callback()
    },
  })
  const load = (file) => vm.runInContext('(function(exports, require) {' + compile(file) + '; return exports; })', context)({}, context.require)
  config = { ...load('config.ts'), BACKGROUND_POLLING: background }
  config.markArrived('old-clock-in-link', 'old-clock-out-link')
  if (action === 'clockOut') config.markClockedIn()
  values.set(config.LAST_STATE_KEY, baseState)
  const actionParams = action ? { [action]: '1' } : {}
  const script = {
    queryParameters: resume ? {} : actionParams, name: 'ChaxterLog',
    createRunSingleURLScheme: (name, params) => 'scripting://run_single/' + encodeURIComponent(name) + '?' + new URLSearchParams(params),
    createRunURLScheme: (name, params) => 'scripting://run/' + encodeURIComponent(name) + '?' + new URLSearchParams(params),
    onResume: (callback) => { onResume = callback; return () => { onResume = undefined } },
  }
  let zeus
  context.require = (name) => ({
    scripting: { Script: script, Notification: notifications, LiveActivity: {
      getAllActivities: async () => active ? [{ id: 'fixture', state: 'active' }] : [],
      from: async () => ({ update: async (state) => { calls.push({ kind: 'update', state }); return updateResults.length ? updateResults.shift() : true } }),
      endAllActivities: async (options) => { active = false; if (options?.dismissTimeInterval <= 0) visible = false; calls.push({ kind: 'end' }) },
    } },
    './config': config,
    './zeus-flow': {
      openZeusObserved: async (action) => {
        calls.push({ kind: 'zeus', action, clockInPending: config.clockInPending(), clockOutPending: config.clockOutPending(), active })
        if (opened instanceof Error) throw opened
        if (opened === 'deferred') return new Promise(resolve => { zeus = resolve })
        return opened
      },
      copyZeusObservation: async () => calls.push({ kind: 'copy' }),
    },
    './api': { fetchToday: async () => {
      calls.push({ kind: 'fetch' })
      const index = fetchCount++
      if (onFetch) await onFetch(index)
      if (fetchFails) return { ok: false, status: 0, message: 'offline' }
      if (!fetches) return { ok: true, state: baseState }
      return fetches[Math.min(index, fetches.length - 1)]
    } },
    './audio': { startSilentAudio: async () => async () => {} },
    './live_activity': { ChaxterActivity: () => ({ start: async (state) => { active = true; visible = true; calls.push({ kind: 'start', state }); return true }, update: async (state) => { calls.push({ kind: 'update', state }); return updateResults.length ? updateResults.shift() : true } }) },
  })[name]
  const automation = load('automation.ts')
  const requireModule = context.require
  context.require = (name) => name === './automation' ? automation : requireModule(name)
  const main = vm.runInContext('(function(exports, require) {' + compile('index.tsx').replace(/\nmain\(\)[\s\S]*$/, '') + '; return main; })', context)({}, context.require)
  return { calls, config, values, run: async () => {
    if (resume) pendingResume = { queryParameters: actionParams }
    await main()
    if (resume) assert.equal(resumed, true, 'the resume event must reach the registered listener')
    assert.equal(onResume, undefined, 'the polling loop must remove its resume listener')
  }, isActive: () => active, isVisible: () => visible, resolveZeus: (value) => zeus(value), token: () => token }
}

for (const resume of [false, true]) {
  test(`clock-in observes ZeusX before hiding the button (${resume ? 'resume' : 'fresh'})`, async () => {
    const h = harness({ resume })
    await h.run()
    const opening = h.calls.find(call => call.kind === 'zeus')
    assert.equal(opening.clockInPending, true)
    assert.equal(opening.clockOutPending, false)
    assert.ok(h.calls.some(call => call.kind === 'update' && call.state.clockIn === '' && call.state.clockOut === ''))
    assert.equal(h.isActive(), true)
  })
  test(`clock-out closes the activity after the embedded ZeusX flow completes (${resume ? 'resume' : 'fresh'})`, async () => {
    const h = harness({ action: 'clockOut', resume })
    await h.run()
    assert.equal(h.calls.find(call => call.kind === 'zeus').active, true)
    assert.equal(h.isActive(), false)
    assert.equal(h.isVisible(), false, 'clock-out must remove the ended activity from the Lock Screen immediately')
    assert.equal(h.config.clockOutPending(), false)
    assert.equal(h.config.arrivedToday(), false)
  })
}

test('clock-out keeps the activity until the ZeusX flow is confirmed', async () => {
  const h = harness({ action: 'clockOut', opened: 'deferred' })
  const run = h.run()
  await flush()
  assert.ok(h.calls.some(call => call.kind === 'zeus'))
  assert.equal(h.isActive(), true, 'the activity must stay while ZeusX is still open')
  assert.equal(h.isVisible(), true)
  h.resolveZeus(true)
  await run
  assert.equal(h.isActive(), false)
  assert.equal(h.isVisible(), false)
})

test('clock links do not depend on a successful count API request', async () => {
  const h = harness({ fetchFails: true })
  await h.run()
  assert.equal(h.config.clockInPending(), false)
  assert.equal(h.calls.filter(call => call.kind === 'fetch').length, 0)
})

for (const action of ['clockIn', 'clockOut']) {
  test(`${action} keeps its button if the embedded flow is cancelled`, async () => {
    const h = harness({ action, opened: false })
    await h.run()
    assert.equal(action === 'clockIn' ? h.config.clockInPending() : h.config.clockOutPending(), true)
    assert.equal(h.isActive(), true)
    assert.equal(h.calls.some(call => call.kind === 'clear'), false)
  })
}

test('a plain shortcut start shows clock-in and sets fresh single-run links', async () => {
  const h = harness({ action: null })
  await h.run()
  const start = h.calls.find(call => call.kind === 'start')
  assert.equal(start.state.clockIn, 'scripting://run_single/ChaxterLog?clockIn=1')
  assert.equal(h.calls.filter(call => call.kind === 'schedule').length, 3)
  assert.equal(h.calls.filter(call => call.kind === 'zeus').length, 0)
})


for (const resume of [false, true]) {
  test(`leaving reveals clock-out (${resume ? 'resume' : 'fresh'})`, async () => {
    const h = harness({ action: 'leave', resume })
    h.config.markClockedIn()
    await h.run()
    assert.equal(h.isActive(), true)
    const update = h.calls.findLast(call => call.kind === 'update')
    assert.ok(update, 'the existing Live Activity must be updated')
    assert.equal(update.state.clockIn, '')
    assert.equal(update.state.clockOut, h.config.clockOutLink())
    assert.equal(h.config.arrivedToday(), false)
    assert.equal(h.calls.filter(call => call.kind === 'zeus').length, 0)
  })
}

test('a fresh clock-in link keeps the count polling loop alive', async () => {
  const h = harness({ background: true, ticks: 1 })
  await h.run()
  const zeus = h.calls.findIndex(call => call.kind === 'zeus')
  assert.ok(zeus >= 0, 'ZeusX must open')
  assert.ok(h.calls.findIndex(call => call.kind === 'keepAlive') > zeus)
  assert.ok(h.calls.findIndex((call, i) => i > zeus && call.kind === 'fetch') > zeus, 'polling must request counts after ZeusX')
})

test('starting again after clock-out creates a new clock-in reminder', async () => {
  const h = harness({ action: null })
  h.config.markClockedIn()
  h.config.markClockedOut()
  h.config.clearArrival()
  await h.run()
  assert.equal(h.config.clockInPending(), true)
  const reminders = h.calls.filter(call => call.kind === 'schedule')
  assert.equal(reminders.length, 3)
  assert.ok(reminders.every(call => /Einstempeln/.test(call.options.title)))
})

test('observation export neither opens ZeusX nor starts an arrival', async () => {
  const h = harness({ action: 'zeusLog' })
  await h.run()
  assert.equal(h.calls.filter(call => call.kind === 'copy').length, 1)
  assert.equal(h.calls.filter(call => ['zeus', 'fetch', 'schedule', 'clear'].includes(call.kind)).length, 0)
})

for (const notificationFailure of ['clear', 'schedule']) {
  test(`notification ${notificationFailure} failure does not prevent Live Activity startup`, async () => {
    const h = harness({ action: null, notificationFailure })
    await h.run()
    assert.ok(h.calls.some(call => call.kind === 'start' && call.state.clockIn))
    assert.equal(h.isActive(), true)
  })
}

for (const resume of [false, true]) {
  for (const notificationFailure of ['clear', 'schedule']) {
    test(`leaving still shows clock-out when notifications ${notificationFailure} fails (${resume ? 'resume' : 'fresh'})`, async () => {
      const h = harness({ action: 'leave', resume, notificationFailure })
      h.config.markClockedIn()
      await h.run()
      assert.equal(h.isActive(), true)
      assert.ok(h.calls.some(call => call.kind === 'update' && call.state.clockOut && !call.state.clockIn))
    })
  }
}

for (const notificationFailure of ['clear', 'delivered']) {
  test(`clock-out immediately dismisses the activity even if ${notificationFailure} notifications cannot be cleared`, async () => {
    const h = harness({ action: 'clockOut', notificationFailure })
    await h.run()
    assert.equal(h.isVisible(), false)
    assert.equal(h.config.clockOutPending(), false)
  })
}

test('clock-in still hides the button when notification cleanup fails', async () => {
  const h = harness({ notificationFailure: 'clear' })
  await h.run()
  assert.equal(h.config.clockInPending(), false)
  assert.ok(h.calls.some(call => call.kind === 'update' && call.state.clockIn === ''))
})

const changed = { ...baseState, u15: 5, total: 7 }

test('a revoked token stops polling and asks for a new one', async () => {
  const h = harness({ action: null, background: true, ticks: 5, fetches: [{ ok: true, state: baseState }, { ok: false, status: 401, message: 'Ungültiger Token' }] })
  await h.run()
  assert.equal(h.calls.filter(call => call.kind === 'fetch').length, 2, 'no further requests with the rejected token')
  assert.ok(h.calls.some(call => call.kind === 'clearToken'))
  assert.match(h.calls.findLast(call => call.kind === 'update').state.message, /Token/)
})

test('a rejected activity update is retried on the next poll even if the totals did not change', async () => {
  const h = harness({ action: null, background: true, ticks: 2, fetches: [{ ok: true, state: baseState }, { ok: true, state: changed }], updateResults: [true, false, true] }) // arrival refresh, rejected poll, retry
  await h.run()
  const updates = h.calls.filter(call => call.kind === 'update' && call.state.u15 === 5)
  assert.equal(updates.length, 2)
})

test('a change of the total alone still updates the activity', async () => {
  const h = harness({ action: null, background: true, ticks: 1, fetches: [{ ok: true, state: baseState }, { ok: true, state: { ...baseState, total: 9 } }] })
  await h.run()
  assert.ok(h.calls.some(call => call.kind === 'update' && call.state.total === 9))
})

test('a tap during the poll request discards the older poll snapshot', async () => {
  let h
  h = harness({ action: null, background: true, ticks: 1, fetches: [{ ok: true, state: baseState }, { ok: true, state: changed }],
    onFetch: (index) => { if (index === 1) h.values.set(h.config.TAP_KEY, `${Date.now()}-tap`) } })
  await h.run()
  assert.equal(h.calls.some(call => call.kind === 'update' && call.state.u15 === 5), false)
  assert.notEqual(h.values.get(h.config.LAST_STATE_KEY).u15, 5)
})
