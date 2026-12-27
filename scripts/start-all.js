// Launches every service as its own process: N sync instances, the API/gateway, and the AI worker.
// Production runs this inside scripts/start-cloud.js; `npm run dev` adds the Vite dev server.
import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const env = { ...process.env }
const syncBase = Number(env.SYNC_PORT || 4001)
// Two sync instances behind the gateway when Redis is available (bonus: horizontal realtime scaling).
const instances = Number(env.SYNC_INSTANCES || (env.REDIS_URL ? 2 : 1))
const syncUrls = Array.from({ length: instances }, (_, i) => `http://127.0.0.1:${syncBase + i}`)
env.SYNC_URLS = env.SYNC_URLS || syncUrls.join(',')
env.MIRRO_DB = env.MIRRO_DB || path.join(root, 'data', 'mirro.db')
env.WEB_DIST = env.WEB_DIST || path.join(root, 'apps', 'web', 'dist')

const children = []
function run (name, file, extra = {}) {
  const child = spawn(process.execPath, [path.join(root, file)], { env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'], cwd: root })
  const tag = line => line && console.log(`${name.padEnd(7)}| ${line}`)
  child.stdout.on('data', d => String(d).split('\n').forEach(tag))
  child.stderr.on('data', d => String(d).split('\n').forEach(tag))
  child.on('exit', code => {
    console.log(`${name} exited with ${code}`)
    if (!shuttingDown) { shuttingDown = true; children.forEach(c => c.kill()); process.exit(code || 1) }
  })
  children.push(child)
}
let shuttingDown = false
for (let i = 0; i < instances; i++) run(`sync-${i + 1}`, 'apps/sync/src/main.js', { SYNC_PORT: String(syncBase + i), INSTANCE_ID: `sync-${i + 1}` })
setTimeout(() => {
  run('api', 'apps/api/src/main.js')
  run('worker', 'apps/worker/src/main.js')
  if (process.argv.includes('--vite')) {
    const vite = spawn(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'dev', '-w', '@mirro/web'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32', env })
    children.push(vite)
  }
}, 400)
// Exit only once every service has flushed and closed the database (8s at most).
const stop = () => {
  if (shuttingDown) return
  shuttingDown = true
  const running = children.filter(c => c.exitCode === null && c.signalCode === null)
  Promise.all(running.map(c => new Promise(resolve => c.once('exit', resolve)))).then(() => process.exit(0))
  running.forEach(c => c.kill())
  setTimeout(() => process.exit(0), 8000)
}
process.on('SIGINT', stop)
process.on('SIGTERM', stop)
