// Test harness: boots the real services in-process (sync instance(s) + API + AI worker) against a
// throwaway SQLite file, and provides a headless Yjs client speaking the same websocket protocol
// as the browser.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as Y from 'yjs'
import WebSocket from 'ws'
import { WebsocketProvider } from 'y-websocket'
import * as decoding from 'lib0/decoding'
import { loadConfig } from '@mirro/shared/config.js'
import { openDb } from '@mirro/shared/db.js'
import { MSG_AI_UPDATE, MSG_EVENT } from '@mirro/shared/protocol.js'
import { readObjects } from '@mirro/shared/board.js'
import { createSyncServer } from '../apps/sync/src/server.js'
import { createApiServer } from '../apps/api/src/server.js'
import { createWorker } from '../apps/worker/src/worker.js'

export async function startStack ({ syncInstances = 1, worker = true, dbFile, overrides = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mirro-test-'))
  const dbPath = dbFile || path.join(dir, 'test.db')
  const base = loadConfig({ dbPath, evalHooks: true, aiMode: 'fallback', pubsub: syncInstances > 1 ? 'memory' : undefined, roomIdleMs: 60_000, workerPollMs: 100, ...overrides })
  const syncs = []
  for (let i = 0; i < syncInstances; i++) {
    const s = await createSyncServer({ ...base, instanceId: `test-sync-${i + 1}` })
    const port = await s.listen(0, '127.0.0.1')
    syncs.push({ server: s, url: `http://127.0.0.1:${port}`, port })
  }
  const config = { ...base, syncUrls: syncs.map(s => s.url) }
  const api = await createApiServer(config)
  const apiPort = await api.listen(0, '127.0.0.1')
  const w = worker ? (await createWorker(config)).start() : null
  const url = `http://127.0.0.1:${apiPort}`
  return {
    url, config, syncs, api, worker: w, dbPath, dir,
    db: () => openDb(dbPath),
    async stop () {
      if (w) await w.stop()
      await api.close()
      for (const s of syncs) await s.server.close()
    }
  }
}

export function http (base) {
  async function req (method, p, token, body) {
    const res = await fetch(base + p, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
    const json = await res.json().catch(() => ({}))
    return { status: res.status, body: json }
  }
  return {
    get: (p, t) => req('GET', p, t),
    post: (p, t, b) => req('POST', p, t, b ?? {}),
    patch: (p, t, b) => req('PATCH', p, t, b),
    del: (p, t) => req('DELETE', p, t)
  }
}

/** A headless collaborator: Y.Doc + y-websocket provider, exactly like the browser client. */
export function connectClient (wsBase, boardId, token, { connect = true } = {}) {
  const doc = new Y.Doc()
  const provider = new WebsocketProvider(wsBase, boardId, doc, { params: { token }, WebSocketPolyfill: WebSocket, connect, disableBc: true })
  const events = []
  const aiUpdates = []
  provider.messageHandlers[MSG_AI_UPDATE] = (_e, dec) => { const u = decoding.readVarUint8Array(dec); aiUpdates.push(u); Y.applyUpdate(doc, u, 'ai') }
  provider.messageHandlers[MSG_EVENT] = (_e, dec) => events.push(JSON.parse(decoding.readVarString(dec)))
  return {
    doc, provider, events, aiUpdates,
    objects: () => readObjects(doc),
    synced: () => waitFor(() => provider.synced, 5000, 'client sync'),
    destroy: () => { provider.destroy(); doc.destroy() }
  }
}

export async function waitFor (fn, timeout = 5000, what = 'condition') {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    if (await fn()) return true
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`timed out waiting for ${what}`)
}

export const wsBaseOf = url => url.replace(/^http/, 'ws') + '/sync'
