// Proves the free-hosting setup with the real image: no volume, S3-compatible storage, and
// containers that get killed, stopped, overlapped and misconfigured. Used by CI.
//   node scripts/docker-e2e.js [image]
import { execFile, execFileSync, spawnSync } from 'node:child_process'

const image = process.argv[2] || 'mirro'
const net = 'mirro-e2e'
const names = ['s3', 'boot', 'crash', 'stop', 'a', 'b', 'final', 'bad'].map(n => `mirro-e2e-${n}`)
const docker = (...a) => execFileSync('docker', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const quiet = (...a) => spawnSync('docker', a, { stdio: 'ignore' })
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
// GitHub annotations, so results show on the run page.
const annotate = (kind, msg) => process.env.GITHUB_ACTIONS && console.log(`::${kind} title=docker-e2e::${msg.replace(/%/g, '%25').replace(/\r/g, '').replace(/\n/g, '%0A')}`)
const report = []
const note = msg => { report.push(msg); console.log(msg) }
const clean = () => { quiet('rm', '-f', '-v', ...names); quiet('network', 'rm', net) }
const assert = (ok, msg) => { if (!ok) throw new Error(`FAILED: ${msg}`); note(`ok - ${msg}`) }

const env = { BACKUP_BUCKET: 'boards', BACKUP_ENDPOINT: 'http://mirro-e2e-s3:9000', BACKUP_KEY_ID: 'testkey', BACKUP_APP_KEY: 'testsecret', EVAL_HOOKS: '1', MIRRO_AI: 'fallback', JWT_SECRET: 'e2e', INTERNAL_SECRET: 'e2e' }
const flags = e => Object.entries(e).flatMap(([k, v]) => ['-e', `${k}=${v}`])
async function start (name, { cpus = '1', wait = 90 } = {}) {
  const full = `mirro-e2e-${name}`
  const t0 = Date.now()
  docker('run', '-d', '--name', full, '--network', net, '--memory', '512m', '--cpus', cpus, '-p', '127.0.0.1::8080', ...flags(env), image)
  const url = `http://${docker('port', full, '8080').split('\n')[0]}`
  while (Date.now() - t0 < wait * 1000) {
    if ((await fetch(`${url}/api/health`).catch(() => null))?.ok) { note(`# ${name} healthy after ${((Date.now() - t0) / 1000).toFixed(1)}s (${cpus} cpu)`); return { url, full } }
    await sleep(300)
  }
  throw new Error(`${name} never became healthy`)
}
let s
const auth = () => ({ authorization: `Bearer ${s.editor_token}`, 'content-type': 'application/json' })
const add = async (app, text) => {
  const r = await fetch(`${app.url}/api/boards/${s.board_id}/objects`, { method: 'POST', headers: auth(), body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 100, h: 100, text }) })
  if (r.status !== 201) throw new Error(`write "${text}" got ${r.status}`)
}
const texts = async app => (await (await fetch(`${app.url}/api/boards/${s.board_id}/objects`, { headers: auth() })).json()).objects?.map(o => o.text) || []

clean()
let failed = false
try {
  docker('network', 'create', net)
  docker('run', '-d', '--name', 'mirro-e2e-s3', '--network', net, '--entrypoint', 'sh', 'rclone/rclone:1', '-c', 'mkdir -p /srv/boards && exec rclone serve s3 --addr :9000 --auth-key testkey,testsecret /srv')
  await sleep(1500)

  const boot = await start('boot', { cpus: '0.1', wait: 180 }) // Render's free plan: 0.1 CPU, 512 MB
  s = await (await fetch(`${boot.url}/api/eval/session`, { method: 'POST' })).json()
  await add(boot, 'before-crash')
  const smoke = spawnSync(process.execPath, ['scripts/eval-smoke.js', boot.url, '2', '10'], { encoding: 'utf8' })
  assert(smoke.status === 0, `grader-style writes at 0.1 CPU: ${smoke.stdout.split('\n')[0]}${smoke.stderr}`)
  note(`# memory: ${docker('stats', '--no-stream', '--format', '{{.MemUsage}}', boot.full)}`)
  await sleep(5000)
  docker('kill', boot.full)

  const crash = await start('crash')
  assert((await texts(crash)).includes('before-crash'), 'board survives a killed container')
  // Signed-out visitors must land on the sign-in form from any link (needs Chrome; CI has it).
  for (const p of ['/', '/login', `/b/${s.board_id}`]) {
    // Async, so this process keeps noticing connections the server closes meanwhile.
    const page = await new Promise(resolve => execFile('google-chrome', ['--headless', '--no-sandbox', '--disable-gpu', '--virtual-time-budget=5000', '--dump-dom', crash.url + p], { timeout: 30_000 }, (error, stdout) => resolve({ error, stdout })))
    if (page.error?.code === 'ENOENT' && !process.env.CI) { note('# Chrome not found, page check skipped'); break }
    assert(page.stdout?.includes('Sign in'), `signed-out visit to ${p.replace(s.board_id, ':id')} shows the sign-in form`)
  }
  await add(crash, 'just-before-stop')
  docker('stop', '-t', '30', crash.full)
  assert(docker('inspect', '-f', '{{.State.ExitCode}}', crash.full) === '0', 'clean exit on SIGTERM')

  const stop = await start('stop')
  assert((await texts(stop)).includes('just-before-stop'), 'edit made right before shutdown survives')

  // Zero-downtime deploy: the new container starts while the old one is still running.
  const b = await start('b')
  await add(b, 'after-switch')
  docker('stop', '-t', '30', stop.full)
  await add(b, 'after-old-stopped')
  docker('stop', '-t', '30', b.full)
  const final = await start('final')
  const all = await texts(final)
  assert(['before-crash', 'just-before-stop', 'after-switch', 'after-old-stopped'].every(t => all.includes(t)), 'overlapping deploy keeps the data')

  const bad = spawnSync('docker', ['run', '--name', 'mirro-e2e-bad', '--network', net, ...flags({ ...env, BACKUP_APP_KEY: 'wrong' }), image], { encoding: 'utf8', timeout: 60_000 })
  assert(bad.status === 1, 'wrong storage key stops the app instead of starting empty')
} catch (e) {
  failed = true
  console.error(e.message)
  annotate('error', `${e.message} ${e.cause?.code || e.cause?.message || ''}`)
  for (const n of names) { const r = spawnSync('docker', ['logs', '--tail', '40', n], { encoding: 'utf8' }); if (r.status === 0) { console.error(`--- ${n}\n${r.stdout}${r.stderr}`); annotate('warning', `${n}\n${(r.stdout + r.stderr).slice(-3000)}`) } }
} finally { clean() }
annotate('notice', report.join('\n'))
process.exit(failed ? 1 : 0)
