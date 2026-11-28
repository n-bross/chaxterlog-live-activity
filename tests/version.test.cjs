const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const assert = require('node:assert/strict')
const { test } = require('node:test')

// Diagnostics and error messages report config.VERSION; it must match the installed release.
test('the version constant matches script.json', () => {
  const { version } = JSON.parse(readFileSync(join(__dirname, '../script.json'), 'utf8'))
  const config = readFileSync(join(__dirname, '../config.ts'), 'utf8')
  assert.equal(config.match(/export const VERSION = "([^"]+)"/)?.[1], version)
})
