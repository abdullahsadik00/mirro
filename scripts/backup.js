// Helpers for the free-hosting backup: the database is streamed to S3-compatible storage by
// Litestream, one "generation" (folder) per boot, so two overlapping instances never share one.
const PREFIX = 'mirro/'

/** Reads BACKUP_* settings. Returns null when none are set; throws when only some are. */
export function backupConfig (env = process.env) {
  const names = ['BACKUP_BUCKET', 'BACKUP_ENDPOINT', 'BACKUP_KEY_ID', 'BACKUP_APP_KEY']
  const [bucket, rawEndpoint, keyId, appKey] = names.map(n => (env[n] || '').trim())
  const missing = names.filter(n => !(env[n] || '').trim())
  if (missing.length === names.length) return null
  if (missing.length) throw new Error(`backup is only partly configured, missing: ${missing.join(', ')}`)
  const endpoint = (/^https?:\/\//.test(rawEndpoint) ? rawEndpoint : `https://${rawEndpoint}`).replace(/\/+$/, '')
  // Backblaze endpoints carry their region: s3.us-west-004.backblazeb2.com
  const region = env.BACKUP_REGION || endpoint.match(/\/\/s3\.([a-z0-9-]+)\.backblazeb2\.com/)?.[1] || 'us-east-1'
  return { bucket, endpoint, region, keyId, appKey }
}

export const newGeneration = (now = Date.now(), pid = process.pid) =>
  `${PREFIX}${new Date(now).toISOString().replace(/[:.]/g, '-')}-${pid}-${Math.random().toString(36).slice(2, 6)}`

/** Groups object listings by generation, most recently WRITTEN first (not most recently created:
 *  a failed deploy creates a newer generation while the old instance keeps taking edits). */
export function rankGenerations (objects) {
  const gens = new Map()
  for (const { Key, LastModified } of objects) {
    const m = Key.match(/^(mirro\/[^/]+)\/./)
    if (!m) continue
    const g = gens.get(m[1]) || { path: m[1], lastWrite: 0, keys: [] }
    g.lastWrite = Math.max(g.lastWrite, new Date(LastModified).getTime())
    g.keys.push(Key)
    gens.set(m[1], g)
  }
  return [...gens.values()].sort((a, b) => b.lastWrite - a.lastWrite || (a.path < b.path ? 1 : -1))
}

/** Generations safe to delete: beyond the newest `keep`, never the live one or one written recently. */
export const staleGenerations = (ranked, { current, keep = 3, minAgeMs = 3600_000, now = Date.now() }) =>
  ranked.filter(g => g.path !== current).slice(keep).filter(g => now - g.lastWrite > minAgeMs)

export async function createStore (cfg) {
  const { S3Client, ListObjectsV2Command, DeleteObjectCommand } = await import('@aws-sdk/client-s3')
  const s3 = new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    forcePathStyle: true,
    credentials: { accessKeyId: cfg.keyId, secretAccessKey: cfg.appKey }
  })
  return {
    async generations () {
      const objects = []
      let token
      do {
        const r = await s3.send(new ListObjectsV2Command({ Bucket: cfg.bucket, Prefix: PREFIX, ContinuationToken: token }))
        objects.push(...(r.Contents || []))
        token = r.IsTruncated ? r.NextContinuationToken : undefined
      } while (token)
      return rankGenerations(objects)
    },
    async remove (gen) {
      for (let i = 0; i < gen.keys.length; i += 5) {
        await Promise.all(gen.keys.slice(i, i + 5).map(Key => s3.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key }))))
      }
    }
  }
}
