const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')

const config = { ZEUS_LOG_PARAM: 'zeusLog' }

async function run(input, options = {}) {
  // Every attempt to open an app or show a dialog is recorded, even if the code under test
  // catches the stub's error, so the locked-phone guarantee does not depend on the message.
  const calls = [], results = [], foreground = []
  const Script = {
    name: 'Mein ChaxterLog',
    createRunSingleURLScheme: (name, params) => 'scripting://run_single/' + encodeURIComponent(name) + '?' + new URLSearchParams(params),
    exit: (result) => results.push(result),
  }
  const Intent = {
    shortcutParameter: input === undefined ? undefined : { type: 'text', value: input },
    textsParameter: options.textsParameter,
    text: (value) => value,
  }
  const context = vm.createContext({
    exports: {}, require: (name) => {
      if (name === 'scripting') return { Script, Intent }
      if (name === './config') return config
      if (name === './automation') return {
        readAutomationDiagnostic: () => '{"status":"failed","reason":"fixture diagnostic"}',
        // The location inputs go through the working-hours check; it wraps arrive(true) and leave().
        scheduledArrive: async () => {
          calls.push({ action: 'arrive', background: true })
          if (options.error) throw new Error('fixture error')
          if (options.outside) return { kind: 'outside', notified: true }
          return { kind: 'arrived', result: options.result ?? { pending: true, updated: 0, launchNotificationScheduled: true, remindersScheduled: true, notificationsScheduled: true } }
        },
        scheduledLeave: async () => {
          calls.push({ action: 'leave' })
          if (options.tentative) return { kind: 'tentative', notified: true }
          return { kind: 'left', result: options.result ?? { pending: true, updated: 1, notificationsScheduled: true } }
        },
        remindIfAbsent: async () => { calls.push({ action: 'remind' }); return options.present ? { kind: 'present' } : { kind: 'asked', notified: true } },
      }
      throw new Error('Unexpected import: ' + name)
    },
    // Opening an app or showing a dialog is the failure on a locked phone.
    Safari: { openURL: async (url) => { foreground.push({ kind: 'openURL', url }); throw new Error('Must not open the foreground app') } },
    Dialog: { alert: async (options) => { foreground.push({ kind: 'alert', options }); throw new Error('Must not prompt to unlock') } },
  })
  const source = ts.transpileModule(readFileSync(join(__dirname, '../intent.tsx'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText.replace(/\nrun\(\);?\s*$/, '\nglobalThis.done = run();')
  assert.match(source, /globalThis\.done = run\(\);/, 'the harness must capture the entry point promise')
  vm.runInContext(source, context)
  assert.equal(typeof context.done?.then, 'function')
  await context.done
  assert.deepEqual(foreground, [], 'background shortcuts must never open an app or show a dialog')
  assert.equal(results.length, 1)
  return { calls, results }
}

test('empty shortcut input handles arrival in the background without opening an app', async () => {
  const h = await run()
  assert.equal(h.calls[0].action, 'arrive')
  assert.equal(h.calls[0].background, true)
  assert.match(h.results[0], /Mitteilung/)
})

for (const input of ['gehen', 'leave', 'Departure', 'Verlassen']) {
  test(`${input} handles departure without opening an app`, async () => {
    const h = await run(input)
    assert.deepEqual(h.calls, [{ action: 'leave' }])
    assert.match(h.results[0], /Ausstempeln vorgemerkt/)
  })
}

test('text array input also handles departure', async () => {
  const h = await run(undefined, { textsParameter: ['gehen'] })
  assert.equal(h.calls[0].action, 'leave')
})

test('denied notifications report missing reminder permission', async () => {
  const h = await run('ankommen', { result: { pending: true, updated: 0, launchNotificationScheduled: false, remindersScheduled: false, notificationsScheduled: false } })
  assert.match(h.results[0], /Mitteilungen.*erlauben/)
  assert.doesNotMatch(h.results[0], /Mitteilung antippen/)
})

test('a failed later reminder does not claim that notifications are denied when the launch notification was scheduled', async () => {
  const h = await run('ankommen', { result: { pending: true, updated: 0, launchNotificationScheduled: true, remindersScheduled: false, notificationsScheduled: false } })
  assert.match(h.results[0], /Mitteilung antippen/)
  assert.doesNotMatch(h.results[0], /erlauben/)
})

test('departure without a pending clock-out reports that nothing is open', async () => {
  const h = await run('gehen', { result: { pending: false, updated: 0, notificationsScheduled: true } })
  assert.deepEqual(h.calls, [{ action: 'leave' }])
  assert.match(h.results[0], /keine offene Ausstempelung/)
})

test('background errors return a diagnostic without an unlock prompt', async () => {
  const h = await run(undefined, { error: true })
  assert.match(h.results[0], /fixture error/)
})

test('unknown inputs cannot accidentally mark a new arrival', async () => {
  const h = await run('typo')
  assert.equal(h.calls.length, 0)
  assert.match(h.results[0], /ankommen.*gehen/)
})

test('protokoll returns an export link without performing an arrival or opening an app', async () => {
  const h = await run('protokoll')
  assert.equal(h.calls.length, 0)
  assert.match(h.results[0], /Mein%20ChaxterLog\?zeusLog=1/)
})

test('successful background start does not tell the user to tap a notification', async () => {
  const h = await run('ankommen', { result: { pending: true, updated: 0, activityReady: true, notificationsScheduled: true } })
  assert.match(h.results[0], /Live Activity/)
  assert.doesNotMatch(h.results[0], /antippen/)
})

test('diagnose returns the last background result without restarting arrival', async () => {
  const h = await run('diagnose')
  assert.equal(h.calls.length, 0)
  assert.match(h.results[0], /fixture diagnostic/)
})

test('an arrival outside the usual working hours only asks via notification', async () => {
  const h = await run('ankommen', { outside: true })
  assert.deepEqual(h.calls, [{ action: 'arrive', background: true }])
  assert.match(h.results[0], /außerhalb der üblichen Arbeitszeit/)
})

test('an early departure keeps the activity and reports the delayed question', async () => {
  const h = await run('gehen', { tentative: true })
  assert.deepEqual(h.calls, [{ action: 'leave' }])
  assert.match(h.results[0], /Früher als üblich/)
})

test('erinnern asks only when no arrival was recorded', async () => {
  assert.match((await run('erinnern')).results[0], /Erinnerung zum Starten/)
  const present = await run('erinnern', { present: true })
  assert.deepEqual(present.calls, [{ action: 'remind' }])
  assert.match(present.results[0], /schon angekommen/)
})
