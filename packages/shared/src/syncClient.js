// Talks to the sync service(s) over the internal HTTP API. With several sync instances a board is
// pinned to one by hash for internal calls (any instance would work thanks to pub/sub, pinning just
// keeps one room warm).
import crypto from 'node:crypto'

export class SyncError extends Error {
  constructor (status, message) { super(message); this.status = status }
}

export function createSyncClient (config) {
  const urls = config.syncUrls
  const pick = boardId => urls[crypto.createHash('md5').update(boardId).digest()[0] % urls.length]
  async function call (boardId, method, action, body) {
    const res = await fetch(`${pick(boardId)}/internal/boards/${encodeURIComponent(boardId)}/${action}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-internal-secret': config.internalSecret },
      body: body ? JSON.stringify(body) : undefined
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) throw new SyncError(res.status, json.error || `sync ${res.status}`)
    return json
  }
  return {
    async state (boardId) {
      const res = await fetch(`${pick(boardId)}/internal/boards/${encodeURIComponent(boardId)}/state`, { headers: { 'x-internal-secret': config.internalSecret } })
      if (!res.ok) throw new SyncError(res.status, `sync ${res.status}`)
      return Buffer.from(await res.arrayBuffer())
    },
    objects: boardId => call(boardId, 'GET', 'objects'),
    presence: boardId => call(boardId, 'GET', 'presence'),
    aiRuns: boardId => call(boardId, 'GET', 'airuns'),
    ops: (boardId, ops, extra = {}) => call(boardId, 'POST', 'ops', { ops, ...extra }),
    revertAi: (boardId, runId) => call(boardId, 'POST', 'revert-ai', { runId }),
    saveVersion: (boardId, label, by) => call(boardId, 'POST', 'versions', { label, by }),
    restore: (boardId, versionId, by) => call(boardId, 'POST', 'restore', { versionId, by }),
    event: (boardId, event, userIds) => call(boardId, 'POST', 'event', { event, userIds }).catch(() => {}),
    compact: boardId => call(boardId, 'POST', 'compact')
  }
}
