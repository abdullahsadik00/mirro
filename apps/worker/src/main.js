import { loadConfig } from '@mirro/shared/config.js'
import { createWorker } from './worker.js'

const config = loadConfig()
const worker = (await createWorker(config)).start()
console.log(`[worker] polling for AI jobs (engine: ${worker.mode}${worker.mode === 'claude' ? `, model ${config.aiModel}` : ''})`)
const shutdown = async () => { await worker.stop(); process.exit(0) }
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
