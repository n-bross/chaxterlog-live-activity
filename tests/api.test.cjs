const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const compile = (file) => ts.transpileModule(readFileSync(join(__dirname, '..', file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function load(respond) {
  const requests = []
  const context = vm.createContext({ exports: {}, Keychain: { get: () => 'chx_' + 'c'.repeat(64) }, Storage: { get() {}, set() {} } })
  const run = (file, require) => vm.runInContext('(function(exports, require) {' + compile(file) + '; return exports; })', context)({}, require)
  const config = run('config.ts', () => ({}))
  const fetch = async (url, options) => { requests.push({ url, ...options }); return respond() }
  return { api: run('api.ts', (name) => name === './config' ? config : { fetch }), requests }
}
const json = (status, body) => () => ({ ok: status < 300, status, json: async () => body })
const empty = (status) => () => ({ ok: status < 300, status, json: async () => { throw new SyntaxError('Unexpected end of JSON input') } })

test('an error status survives an empty or non-JSON body', async () => {
  const { api } = load(empty(401))
  const result = await api.fetchToday()
  assert.equal(result.ok, false)
  assert.equal(result.status, 401)
})

test('the server error text is used when present', async () => {
  const { api } = load(json(403, { text: 'Kein Zugriff' }))
  assert.deepEqual({ ...await api.fetchToday() }, { ok: false, status: 403, message: 'Kein Zugriff' })
})

for (const [name, body] of [['an empty object', {}], ['null', null], ['invalid counters', { u15: 'x', o15: 1, total: 1 }], ['negative counters', { u15: -1, o15: 1, total: 0 }]]) {
  test(`a successful response with ${name} is rejected instead of zeroing the counters`, async () => {
    const { api } = load(json(200, body))
    const result = await api.fetchToday()
    assert.equal(result.ok, false)
    assert.doesNotMatch(result.message, /Verbindung/, 'an invalid payload is not a connection failure')
  })
}

test('a valid response becomes a complete state; an invalid timestamp shows a dash', async () => {
  const { api } = load(json(200, { u15: 2, o15: 3, total: 5, updatedAt: 'not a date', text: 'ok' }))
  const result = await api.fetchToday()
  assert.equal(result.ok, true)
  assert.equal(result.state.total, 5)
  assert.equal(result.state.changedAt, '–')
  assert.match(result.state.refreshedAt, /^\d\d:\d\d:\d\d$/)
})

test('a network failure is reported as a connection failure', async () => {
  const { api } = load(() => { throw new Error('offline') })
  const result = await api.fetchToday()
  assert.equal(result.status, 0)
  assert.match(result.message, /Verbindung/)
})

test('each operation uses its own path and method', async () => {
  const { api, requests } = load(json(200, { u15: 0, o15: 0, total: 0 }))
  await api.fetchToday()
  await api.countVisit('o15')
  await api.undoVisit()
  assert.deepEqual(requests.map(r => [r.url.replace(/^.*\/api\/v1/, ''), r.method, r.body]), [
    ['/today', 'GET', undefined], ['/visit', 'POST', '{"group":"o15"}'], ['/undo', 'POST', '{}'],
  ])
})
