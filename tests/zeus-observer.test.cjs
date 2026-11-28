const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')

const ORIGIN = 'https://zeiterfassung.grafing.de'
const BOOKING_BUTTONS = '#uiBookingActions button'
// Compiled once; each load evaluates it with fresh exports.
const source = ts.transpileModule(readFileSync(join(__dirname, '../zeus-observer.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText
const loadObserver = () => { const context = { exports: {} }; vm.runInNewContext(source, context); return context.exports }

function fixture({ delivery = 'ok', buttonLabel = 'Kommt/Geht' } = {}) {
  const observer = loadObserver()
  const records = [], clickListeners = [], mutationCallbacks = []
  let now = Date.parse('2026-11-28T08:00:00Z')
  let resultText = 'Online'
  let postMessage = async (record) => records.push(record)
  const contains = (node) => node === result || node === resultChild
  const resultChild = { kind: 'text' }
  const result = {
    get textContent() { return resultText },
    get innerText() { return resultText },
    querySelectorAll: () => [],
    contains,
  }
  // Elements inside #uiBookingActions answer the booking selector; anything else does not.
  const element = (label, inBookingActions) => {
    const node = { textContent: label, click() { throw new Error('Observer must never click') } }
    node.closest = (selector) => selector === BOOKING_BUTTONS && inBookingActions ? node : null
    return node
  }
  const button = element(buttonLabel, true)
  const otherBookingButton = element('Pause', true)
  const outsideButton = element('Kommt/Geht', false)
  class FakeDate extends Date {
    constructor(...args) { if (args.length) super(...args); else super(now) }
    static now() { return now }
  }
  const context = vm.createContext({
    Date: FakeDate,
    window: { webkit: { messageHandlers: { zeusObservation: { postMessage: (record) => postMessage(record) } } } },
    location: { origin: ORIGIN, pathname: '/ZeusX/content/workspace.aspx' },
    document: {
      documentElement: {},
      addEventListener: (name, listener) => { assert.equal(name, 'click'); clickListeners.push(listener) },
      getElementById: (id) => id === 'TerminalResult' ? result : undefined,
      querySelectorAll: (selector) => {
        if (selector === BOOKING_BUTTONS) return [otherBookingButton, button]
        assert.equal(selector, 'iframe')
        return []
      },
    },
    MutationObserver: class {
      constructor(callback) { mutationCallbacks.push(callback) }
      observe() {}
    },
    fetch() { throw new Error('Observer must not make requests') },
    XMLHttpRequest: class { constructor() { throw new Error('Observer must not make requests') } },
  })
  if (delivery === 'missing') postMessage = () => { throw new Error('no handler') }
  const install = () => vm.runInContext(observer.observerScript(ORIGIN), context)
  install()
  const dispatchClick = (event) => clickListeners.forEach(listener => listener(event))
  const tap = (trusted = true, target = button) => dispatchClick({ isTrusted: trusted, target })
  const mutate = (mutations) => mutationCallbacks.forEach(callback => callback(mutations))
  return {
    records, tap, install, otherBookingButton, outsideButton, clickListeners, mutationCallbacks,
    advance: (ms) => { now += ms },
    restoreDelivery: () => { postMessage = async (record) => records.push(record) },
    status: () => vm.runInContext('(function(){' + observer.observerStatusScript(ORIGIN) + '})()', context),
    // By default the mutation touches the terminal result, as a real response would.
    change: (text, mutations = [{ type: 'characterData', target: resultChild }]) => { resultText = text; mutate(mutations) },
  }
}

test('the observer is passive until a real user taps the terminal button', () => {
  const f = fixture()
  f.change('Saldo -2.53')
  f.tap(false)
  f.tap(true, { closest: () => null })
  f.tap(true, f.outsideButton)
  f.tap(true, f.otherBookingButton)
  f.change('Saldo -1.00')
  assert.equal(f.records.length, 0)
})

test('records the user tap and the changing terminal result, without submitting anything', () => {
  const f = fixture()
  f.tap()
  f.change('Kommt 15:30 Saldo -2.53')
  assert.equal(f.records.length, 2)
  assert.equal(f.records[0].kind, 'tap')
  assert.equal(f.records[1].kind, 'result')
  assert.equal(f.records[1].result.text, 'Kommt 15:30 Saldo -2.53')
})

test('repeated installation registers one listener and one observer and does not duplicate records', () => {
  const f = fixture()
  f.install()
  assert.equal(f.clickListeners.length, 1)
  assert.equal(f.mutationCallbacks.length, 1)
  f.tap()
  f.change('Kommt 15:30 Saldo -2.53')
  f.change('Kommt 15:30 Saldo -2.53')
  assert.equal(f.records.length, 2)
})

test('mutations outside the terminal result do not produce records', () => {
  const f = fixture()
  f.tap()
  f.change('Kommt 15:30', [{ type: 'attributes', target: { contains: () => false } }])
  assert.equal(f.records.length, 1)
  // A replacement of the result element is relevant even though it happens on an ancestor.
  f.change('Kommt 15:31', [{ type: 'childList', target: {}, addedNodes: [{ contains: (node) => node.textContent !== undefined }], removedNodes: [] }])
  assert.equal(f.records.length, 2)
})

test('terminal changes long after the tap are no longer attributed to it', () => {
  const f = fixture()
  f.tap()
  f.advance(61_000)
  f.change('Status refresh')
  assert.equal(f.records.length, 1)
})

test('a failed delivery is counted and the unchanged result is sent again on the next change', () => {
  const f = fixture({ delivery: 'missing' })
  f.tap()
  f.change('Kommt 15:30')
  assert.equal(f.status().deliveryFailures, 2)
  f.restoreDelivery()
  f.change('Kommt 15:30')
  assert.equal(f.records.length, 1)
  assert.equal(f.records[0].result.text, 'Kommt 15:30')
})

test('the native recorder discards unexpected fields such as passwords and request data', () => {
  const { normalizeObservation } = loadObserver()
  const at = new Date().toISOString()
  const normalized = normalizeObservation({
    kind: 'result', at, tapAt: at, button: 'Kommt/Geht',
    password: 'do-not-store', cookies: 'do-not-store', requestBody: 'do-not-store',
    result: { text: 'Saldo -2.53', fields: [{ tag: 'SPAN', className: 'term-result-status', text: 'OK', value: 'do-not-store' }], unexpected: 'do-not-store' },
  })
  assert.equal(normalized.result.text, 'Saldo -2.53')
  assert.deepEqual(JSON.parse(JSON.stringify(normalized.result.fields)), [{ tag: 'SPAN', className: 'term-result-status', text: 'OK' }])
  assert.equal(JSON.stringify(normalized).includes('do-not-store'), false)
  assert.equal(normalizeObservation({ kind: 'login', password: 'do-not-store' }), null)
})

test('a result message must carry a result; only a tap may have none', () => {
  const { normalizeObservation } = loadObserver()
  const at = new Date().toISOString()
  const base = { at, tapAt: at, button: 'Kommt/Geht' }
  assert.equal(normalizeObservation({ ...base, kind: 'result' }), null)
  assert.equal(normalizeObservation({ ...base, kind: 'result', result: null }), null)
  assert.equal(normalizeObservation({ ...base, kind: 'result', result: 'text' }), null)
  assert.equal(normalizeObservation({ ...base, kind: 'tap' }), null)
  assert.equal(normalizeObservation({ ...base, kind: 'tap', result: null }).result, null)
})

test('the observer readiness probe works without a booking or any page text export', () => {
  const f = fixture()
  const status = f.status()
  assert.equal(status.originAllowed, true)
  assert.equal(status.installed, true)
  assert.equal(status.bridgeAvailable, true)
  assert.equal(status.terminalButtonFound, true)
  assert.equal(status.terminalResultFound, true)
  assert.equal(status.loginPage, false)
  assert.equal(status.frameCount, 0)
  assert.equal(status.deliveryFailures, 0)
  assert.equal(f.records.length, 0)
  assert.equal(JSON.stringify(status).includes('Online'), false)
})

test('the readiness probe does not report a booking button the observer would ignore', () => {
  const f = fixture({ buttonLabel: 'Kommen' })
  assert.equal(f.status().terminalButtonFound, false)
})
