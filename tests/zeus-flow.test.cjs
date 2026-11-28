const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const compile = (file) => ts.transpileModule(readFileSync(join(__dirname, '..', file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

const ZEUS_URL = 'https://zeiterfassung.grafing.de/ZeusX/content/workspace.aspx?id=fixture'
const ZEUS_ORIGIN = 'https://zeiterfassung.grafing.de'

// injectionFails: true (always) or a number of failing attempts before the observer installs.
// record: the message the page sends while ZeusX is presented (null sends nothing).
function harness({
  choices = [0], load = true, captured = true, storage = new Map(), injectionFails = false, storageFails = false,
  record, copyFails = false, onPresent,
} = {}) {
  const calls = [], timers = []
  const observer = { exports: {} }
  vm.runInNewContext(compile('zeus-observer.ts'), observer)
  let handler, disposed = false, policy, failures = injectionFails === true ? Infinity : Number(injectionFails) || 0
  const context = vm.createContext({
    exports: {}, console: { log() {} },
    require: (name) => ({ scripting: { Script: { name: 'ChaxterLog' } }, './zeus-observer': observer.exports, './config': { CLOCK_IN_URL: ZEUS_URL, ZEUS_ORIGIN, VERSION: '9.9.9', SHARED: { shared: true } } })[name],
    Storage: { get: (key) => storage.get(key), set: (key, value) => { if (storageFails) throw new Error('storage full'); storage.set(key, value) } },
    Pasteboard: { setString: async (text) => { calls.push({ kind: 'copy', text }); if (copyFails) throw new Error('pasteboard unavailable') } },
    Dialog: { actionSheet: async (options) => { calls.push({ kind: 'choice', options }); return choices.shift() ?? -1 }, alert: async (options) => calls.push({ kind: 'alert', options }) },
    WebViewController: class {
      async addScriptMessageHandler(_name, callback) { handler = callback }
      set shouldAllowRequest(value) { policy = value }
      get shouldAllowRequest() { return policy }
      async loadURL(url) { calls.push({ kind: 'load', url }); return load }
      async evaluateJavaScript(script) {
        calls.push({ kind: 'evaluate' })
        if (failures > 0) { failures--; throw new Error('WebView evaluation failed') }
        if (script === observer.exports.observerStatusScript(ZEUS_ORIGIN)) return { originAllowed: true, installed: true, bridgeAvailable: true, loginPage: false, terminalButtonFound: true, terminalResultFound: true, frameCount: 0, deliveryFailures: 0, password: 'must-not-save' }
        assert.equal(script, observer.exports.observerScript(ZEUS_ORIGIN))
      }
      async present() {
        calls.push({ kind: 'present' })
        if (onPresent) await onPresent({ timers, storage })
        const message = record === undefined
          ? { kind: 'result', button: 'Kommt/Geht', at: new Date().toISOString(), tapAt: new Date().toISOString(), result: { text: 'fixture-response', fields: [] }, password: 'must-not-save' }
          : record
        if (captured && message) handler(message)
      }
      dispose() { disposed = true }
    },
    setTimeout: (callback, ms) => { const timer = { callback, ms, cleared: false }; timers.push(timer); return timer },
    clearTimeout: (timer) => { if (timer) timer.cleared = true },
  })
  vm.runInContext(compile('zeus-flow.ts'), context)
  return { api: context.exports, storage, calls, timers, policy: () => policy, disposed: () => disposed }
}

test('clock-in and observation share one embedded ZeusX page and local record', async () => {
  const h = harness()
  assert.equal(await h.api.openZeusObserved('in'), true)
  assert.equal(h.disposed(), true)
  assert.deepEqual(h.calls.filter(call => call.kind === 'load').map(call => call.url), [ZEUS_URL])
  const saved = h.storage.get('chaxterlog.zeus.observations.v2').captures[0]
  assert.equal(saved.action, 'in')
  assert.equal(saved.records[0].result.text, 'fixture-response')
  assert.equal(JSON.stringify([...h.storage.values()]).includes('must-not-save'), false)
})

test('a terminal response is not automatically declared a successful booking', async () => {
  const h = harness({ choices: [1] })
  assert.equal(await h.api.openZeusObserved('out'), false)
  assert.equal(h.disposed(), true)
})

test('the embedded flow can copy its observation and then complete', async () => {
  const h = harness({ choices: [2, 0] })
  assert.equal(await h.api.openZeusObserved('out'), true)
  const sequence = h.calls.filter(call => ['choice', 'copy'].includes(call.kind)).map(call => call.kind)
  assert.deepEqual(sequence, ['choice', 'copy', 'choice'], 'copying alone must never confirm a booking')
  assert.ok(h.calls.some(call => call.kind === 'copy' && call.text.includes('fixture-response')))
})

test('copying and then declining keeps the button', async () => {
  const h = harness({ choices: [2, 1] })
  assert.equal(await h.api.openZeusObserved('out'), false)
})

test('a failed copy returns to the confirmation instead of ending the flow', async () => {
  const h = harness({ choices: [2, 0], copyFails: true })
  assert.equal(await h.api.openZeusObserved('in'), true)
  assert.ok(h.calls.some(call => call.kind === 'alert' && /Kopieren fehlgeschlagen/.test(call.options.title)))
  assert.equal(h.calls.filter(call => call.kind === 'choice').length, 2)
})

test('the embedded view only allows the configured ZeusX origin', async () => {
  const h = harness()
  await h.api.openZeusObserved('in')
  const allow = h.policy()
  assert.equal(await allow({ url: ZEUS_URL }), true)
  assert.equal(await allow({ url: ZEUS_ORIGIN + '/Account/LogOn.aspx' }), true)
  assert.equal(await allow({ url: 'https://example.com/' }), false)
  assert.equal(await allow({ url: 'https://zeiterfassung.grafing.de.example.com/' }), false)
})

test('a failed first injection is retried while the page is open and polling stops after closing', async () => {
  const h = harness({ injectionFails: 1, captured: false, choices: [1], onPresent: async ({ timers }) => {
    const pending = timers.filter(timer => !timer.cleared)
    assert.equal(pending.length, 1)
    assert.equal(pending[0].ms, 250)
    pending[0].fired = true
    await pending[0].callback()
    for (let i = 0; i < 20; i++) await Promise.resolve()
  } })
  await h.api.openZeusObserved('in')
  const diagnostic = h.storage.get('chaxterlog.zeus.observerDiagnostic.v1')
  assert.equal(diagnostic.installAttempts, 2)
  assert.equal(diagnostic.evaluationFailures, 1)
  assert.equal(diagnostic.checks.installed, true)
  assert.ok(h.timers.length >= 2, 'the retry must schedule the next attempt')
  assert.ok(h.timers.every(timer => timer.fired || timer.cleared), 'closing ZeusX must cancel the next retry')
})

test('a storage failure still disposes the page and asks for confirmation', async () => {
  const h = harness({ storageFails: true })
  assert.equal(await h.api.openZeusObserved('in'), true)
  assert.equal(h.disposed(), true)
  assert.ok(h.timers.every(timer => timer.cleared))
})

test('a recorded tap without a terminal result is not described as captured feedback', async () => {
  const at = new Date().toISOString()
  const h = harness({ choices: [1], record: { kind: 'tap', button: 'Kommt/Geht', at, tapAt: at, result: null } })
  await h.api.openZeusObserved('in')
  assert.match(h.calls.find(call => call.kind === 'choice').options.message, /keine Terminal-Rückmeldung/)
})

test('an unreachable ZeusX page never completes the flow', async () => {
  const h = harness({ load: false })
  assert.equal(await h.api.openZeusObserved('in'), false)
  assert.equal(h.calls.some(call => call.kind === 'choice'), false)
  assert.equal(h.disposed(), true)
})

test('export retains clock-in and clock-out in one observation history', async () => {
  const first = harness()
  await first.api.openZeusObserved('in')
  const second = harness({ storage: first.storage })
  await second.api.openZeusObserved('out')
  await second.api.copyZeusObservation()
  const exported = JSON.parse(second.calls.find(call => call.kind === 'copy').text)
  assert.equal(exported.schema, 'zeus-observations/v2')
  assert.deepEqual(exported.captures.map(capture => capture.action), ['in', 'out'])
})

test('an existing v1 recording survives the history upgrade', async () => {
  const legacy = { schema: 'zeus-observation/v1', action: 'in', startedAt: '2026-10-23T06:00:00Z', records: [{ kind: 'tap', button: 'Kommt/Geht' }] }
  const storage = new Map([['chaxterlog.zeus.observation.v1', legacy]])
  const h = harness({ storage })
  await h.api.openZeusObserved('out')
  await h.api.copyZeusObservation()
  const history = JSON.parse(h.calls.find(call => call.kind === 'copy').text)
  assert.equal(history.captures[0].startedAt, legacy.startedAt)
  assert.deepEqual(history.captures.map(capture => capture.action), ['in', 'out'])
})

test('opening ZeusX without a recorded event keeps previous sessions', async () => {
  const first = harness()
  await first.api.openZeusObserved('in')
  const h = harness({ storage: first.storage, captured: false, choices: [1] })
  await h.api.openZeusObserved('out')
  await h.api.copyZeusObservation()
  const history = JSON.parse(h.calls.find(call => call.kind === 'copy').text)
  assert.deepEqual(history.captures.map(capture => capture.action), ['in'])
})

test('history retains the latest twenty observed sessions', async () => {
  const captures = Array.from({ length: 20 }, (_, i) => ({ schema: 'zeus-observation/v1', action: 'in', startedAt: String(i), records: [{ kind: 'tap' }] }))
  const storage = new Map([['chaxterlog.zeus.observations.v2', { schema: 'zeus-observations/v2', captures }]])
  const h = harness({ storage })
  await h.api.openZeusObserved('out')
  await h.api.copyZeusObservation()
  const history = JSON.parse(h.calls.find(call => call.kind === 'copy').text)
  assert.equal(history.captures.length, 20)
  assert.equal(history.captures[0].startedAt, '1')
  assert.equal(history.captures[19].action, 'out')
})

test('a failed observer injection exports diagnostics even without booking events', async () => {
  const h = harness({ captured: false, choices: [1], injectionFails: true })
  await h.api.openZeusObserved('in')
  await h.api.copyZeusObservation()
  const copy = h.calls.find(call => call.kind === 'copy')
  assert.ok(copy, 'an empty recording must still provide an observer diagnostic')
  const exported = JSON.parse(copy.text)
  assert.equal(exported.captures.length, 0)
  assert.equal(exported.diagnostic.action, 'in')
  assert.equal(exported.diagnostic.records, 0)
  assert.equal(exported.diagnostic.evaluationFailures, 1)
})
