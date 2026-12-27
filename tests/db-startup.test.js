import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

// Every service opens the database at boot. On a brand-new file they race to switch it to WAL
// and create the schema, which once crashed a deploy with "database is locked".
test('many processes can open a brand-new database at the same moment', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirro-open-'))
  const mod = new URL('../packages/shared/src/db.js', import.meta.url).href
  const code = `const { openDb } = await import(${JSON.stringify(mod)})
    process.stdout.write('ready')
    await new Promise(r => process.stdin.once('data', r))
    for (let i = 0; i < 15; i++) openDb(process.argv[1] + '/' + i + '.db')
    process.exit(0)`
  const kids = Array.from({ length: 6 }, () => spawn(process.execPath, ['--input-type=module', '-e', code, dir]))
  const errors = []
  const exits = kids.map(k => new Promise(resolve => { k.stderr.on('data', d => errors.push(String(d))); k.once('exit', resolve) }))
  await Promise.all(kids.map(k => new Promise(resolve => k.stdout.once('data', resolve))))
  kids.forEach(k => k.stdin.write('go'))
  const codes = await Promise.all(exits)
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
  assert.deepEqual(codes, [0, 0, 0, 0, 0, 0], errors.join('').match(/Error: .*/)?.[0])
})
