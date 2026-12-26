import { loadConfig } from '@mirro/shared/config.js'
import { createSyncServer } from './server.js'

const config = loadConfig()
const sync = await createSyncServer(config)
const port = await sync.listen(config.syncPort)
console.log(`[sync] ${sync.instanceId} listening on :${port}${config.redisUrl ? ' (redis pub/sub on)' : ''}`)
const shutdown = async () => { await sync.close(); process.exit(0) }
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
