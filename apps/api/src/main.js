import { loadConfig } from '@mirro/shared/config.js'
import { createApiServer } from './server.js'

const config = loadConfig()
const api = await createApiServer(config)
const port = await api.listen(config.apiPort)
console.log(`[api] listening on :${port} (sync: ${config.syncUrls.join(', ')}; eval hooks ${config.evalHooks ? 'ON' : 'off'})`)
const shutdown = async () => { await api.close(); process.exit(0) }
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
