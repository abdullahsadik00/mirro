// Container entrypoint. With BACKUP_* set, the disk may be wiped at any time (free hosting):
//   1. restore the database from the most recently written backup generation
//   2. run start-all.js under Litestream, streaming every change to a new generation
// If a backup exists but can't be read, it exits instead of starting with an empty database.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { backupConfig, createStore, newGeneration, staleGenerations } from './backup.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const db = process.env.MIRRO_DB || '/data/mirro.db'
const log = m => console.log(`backup | ${m}`)
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
let child
let stopping = false
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, () => { stopping = true; child ? child.kill(sig) : process.exit(0) })
}

const run = (cmd, args, env) => new Promise((resolve, reject) => {
  child = spawn(cmd, args, { cwd: root, env, stdio: 'inherit' })
  child.on('error', reject)
  child.on('exit', (code, signal) => { child = null; resolve(code ?? (signal ? 1 : 0)) })
})

async function main () {
  const cfg = backupConfig()
  if (!cfg) {
    log('WARNING: BACKUP_* is not set, so data only survives if /data is a persistent disk')
    return run(process.execPath, ['scripts/start-all.js'], process.env)
  }
  const envFor = gen => ({
    ...process.env,
    MIRRO_DB: db,
    AWS_ACCESS_KEY_ID: cfg.keyId,
    AWS_SECRET_ACCESS_KEY: cfg.appKey,
    LS_BUCKET: cfg.bucket,
    LS_ENDPOINT: cfg.endpoint,
    LS_REGION: cfg.region,
    LS_PATH: gen
  })
  const conf = path.join(root, 'litestream.yml')
  const store = await createStore(cfg)
  fs.mkdirSync(path.dirname(db), { recursive: true })

  if (fs.existsSync(db)) log('database already on disk, keeping it')
  else {
    const gens = await store.generations()
    let restored = gens.length === 0
    if (restored) log('no backup yet, starting a new database')
    for (const gen of gens) {
      for (let attempt = 1; attempt <= 3 && !restored && !stopping; attempt++) {
        log(`restoring ${gen.path} (attempt ${attempt})`)
        const code = await run('litestream', ['restore', '-config', conf, db], envFor(gen.path))
        restored = code === 0 && fs.existsSync(db)
        if (!restored) await sleep(1000 * attempt)
      }
      if (restored || stopping) break
      log(`could not restore ${gen.path}, trying the one before it`)
    }
    if (stopping) return 0
    if (!restored) throw new Error('backups exist but none could be restored; refusing to start empty')
  }
  // Litestream's local state belongs to the previous generation; a new one starts with a full copy.
  fs.rmSync(path.join(path.dirname(db), `.${path.basename(db)}-litestream`), { recursive: true, force: true })

  const current = newGeneration()
  log(`streaming changes to ${current}`)
  setTimeout(async () => {
    try {
      for (const gen of staleGenerations(await store.generations(), { current })) {
        await store.remove(gen)
        log(`removed old backup ${gen.path}`)
      }
    } catch (e) { log(`cleanup skipped: ${e.message}`) }
  }, 5 * 60_000).unref()
  return run('litestream', ['replicate', '-config', conf, '-exec', 'node scripts/start-all.js'], envFor(current))
}

main().then(code => process.exit(stopping ? 0 : code), e => { console.error(`backup | ${e.message}`); process.exit(1) })
