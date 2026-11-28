const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const compile = (file) => ts.transpileModule(readFileSync(join(__dirname, '..', file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
const flush = async () => { for (let i = 0; i < 50; i++) await Promise.resolve() }
const state = (total) => ({ u15: total, o15: 0, total, changedAt: '', refreshedAt: '', message: '', flash: '' })

function harness({ updateFails = () => false } = {}) {
  let listFails = false
  const values = new Map(), updates = [], intents = {}, requests = [], timers = []
  const context = vm.createContext({
    exports: {}, console: { log() {} },
    Storage: { get: (key) => values.get(key), set: (key, value) => values.set(key, value) },
    setTimeout: (callback, ms) => { timers.push({ callback, ms }); return timers.length },
  })
  const run = (file, require) => vm.runInContext('(function(exports, require) {' + compile(file) + '; return exports; })', context)({}, require)
  const config = run('config.ts', () => ({}))
  values.set(config.LAST_STATE_KEY, state(5))
  const api = { countVisit: () => { const d = deferred(); requests.push(d); return d.promise }, fetchToday: () => deferred().promise, undoVisit: () => deferred().promise }
  run('app_intents.tsx', (name) => {
    if (name === './config') return config
    if (name === './api') return api
    if (name === './live_activity') return {}
    return {
      AppIntentManager: { register: (options) => { intents[options.name] = options; return () => ({}) } },
      AppIntentProtocol: { LiveActivityIntent: 'live' },
      LiveActivity: {
        getAllActivities: async () => { if (listFails) throw new Error('lookup failed'); return [{ id: 'a', state: 'active' }] },
        from: async () => ({ update: async (next) => { updates.push(next); if (updateFails(next)) throw new Error('update failed'); return true } }),
      },
    }
  })
  return { config, values, updates, requests, timers, failLookup: () => { listFails = true }, count: (group) => intents.ChaxterCountIntent.perform({ group }) }
}

test('a slower older tap cannot overwrite the totals of a newer tap', async () => {
  const h = harness()
  const first = h.count('u15')
  await flush()
  const second = h.count('u15')
  await flush()
  h.requests[1].resolve({ ok: true, text: 'second', state: state(7) })
  await second
  h.requests[0].resolve({ ok: true, text: 'first', state: state(6) })
  await first
  assert.equal(h.values.get(h.config.LAST_STATE_KEY).total, 7)
  assert.equal(h.updates.at(-1).total, 7)
})

test('a failing older tap does not roll back a newer result', async () => {
  const h = harness()
  const first = h.count('u15')
  await flush()
  const second = h.count('u15')
  await flush()
  h.requests[1].resolve({ ok: true, text: 'second', state: state(7) })
  await second
  h.requests[0].resolve({ ok: false, status: 0, message: 'offline' })
  await first
  assert.equal(h.values.get(h.config.LAST_STATE_KEY).total, 7)
  assert.equal(h.updates.at(-1).message, '')
})

test('a failed optimistic update still reconciles the server result', async () => {
  const h = harness({ updateFails: (next) => next.total === 6 && next.refreshedAt === '' })
  const tap = h.count('u15')
  await flush()
  h.requests[0].resolve({ ok: true, text: 'ok', state: { ...state(6), refreshedAt: '12:00:00' } })
  await tap
  assert.equal(h.values.get(h.config.LAST_STATE_KEY).refreshedAt, '12:00:00')
  assert.equal(h.updates.at(-1).flash, 'u15')
})

test('a failing highlight cleanup does not raise an unhandled rejection', async () => {
  const h = harness()
  const tap = h.count('o15')
  await flush()
  h.requests[0].resolve({ ok: true, text: 'ok', state: state(6) })
  await tap
  assert.equal(h.timers.length, 1)
  h.failLookup()
  const unhandled = []
  const onUnhandled = (error) => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  h.timers[0].callback()
  await new Promise(resolve => setImmediate(resolve))
  process.off('unhandledRejection', onUnhandled)
  assert.deepEqual(unhandled, [])
  await flush()
  assert.match(h.values.get(h.config.DEBUG_KEY), /Anzeige/)
})
