// Central config from env. All services read the same variables.
import path from 'node:path'
export function loadConfig (overrides = {}) {
  const env = process.env
  const cfg = {
    dbPath: env.MIRRO_DB || path.resolve(process.cwd(), 'data', 'mirro.db'),
    jwtSecret: env.JWT_SECRET || 'dev-secret-change-me',
    internalSecret: env.INTERNAL_SECRET || 'dev-internal-secret',
    apiPort: Number(env.PORT || env.API_PORT || 4000),
    syncPort: Number(env.SYNC_PORT || 4001),
    // Comma-separated list of sync instances the API talks to / proxies to.
    syncUrls: (env.SYNC_URLS || `http://127.0.0.1:${env.SYNC_PORT || 4001}`).split(',').map(s => s.trim()).filter(Boolean),
    redisUrl: env.REDIS_URL || '',
    evalHooks: env.EVAL_HOOKS === '1' || env.EVAL_HOOKS === 'true',
    aiMode: env.MIRRO_AI || 'auto', // auto | claude | fallback
    aiModel: env.MIRRO_AI_MODEL || 'claude-opus-5-5',
    webDist: env.WEB_DIST || path.resolve(process.cwd(), 'apps', 'web', 'dist'),
    compactEvery: Number(env.COMPACT_EVERY || 200),
    versionEveryMs: Number(env.VERSION_EVERY_MS || 5 * 60 * 1000),
    ...overrides
  }
  return cfg
}
