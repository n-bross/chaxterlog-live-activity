const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const { test } = require('node:test')
const ts = require('typescript')
const source = ts.transpileModule(readFileSync(join(__dirname, '../audio.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText

function harness({ sourceAccepted = true, stopThrows = false, mode = 'mix' } = {}) {
  const calls = []
  const context = vm.createContext({
    exports: {}, console: { log() {} },
    FileManager: { temporaryDirectory: '/tmp/', writeAsBytes: async () => {} },
    SharedAudioSession: {
      setCategory: async () => {}, setActive: async (active) => calls.push(`active:${active}`),
      addInterruptionListener: () => calls.push('listen'), removeInterruptionListener: () => calls.push('unlisten'),
    },
    MediaPlayer: {},
    AVPlayer: class {
      setSource() { return sourceAccepted }
      play() {}
      stop() { calls.push('stop'); if (stopThrows) throw new Error('stop failed') }
      dispose() { calls.push('dispose') }
    },
  })
  const audio = vm.runInContext('(function(exports, require) {' + source + '; return exports; })', context)({}, () => ({ AUDIO_MODE: mode }))
  return { audio, calls }
}

test('a rejected audio file releases the player and the session', async () => {
  const h = harness({ sourceAccepted: false })
  assert.equal(await h.audio.startSilentAudio(), null)
  assert.ok(h.calls.includes('dispose'))
  assert.equal(h.calls.at(-1), 'active:false')
})

test('a failing cleanup step still deactivates the session', async () => {
  const h = harness({ stopThrows: true })
  const stop = await h.audio.startSilentAudio()
  await stop()
  assert.deepEqual(h.calls.slice(-4), ['unlisten', 'stop', 'dispose', 'active:false'])
})
