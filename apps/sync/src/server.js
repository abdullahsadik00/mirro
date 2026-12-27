// Realtime sync service: WebSocket CRDT sync for browsers + an internal HTTP API used by
// the API service (REST object hooks, restore, versions, events) and the AI worker.
// Everything that changes a board goes through a Room's Y.Doc, so browsers see it live.
import http from 'node:http'
import crypto from 'node:crypto'
import { WebSocketServer } from 'ws'
import * as Y from 'yjs'
import { openDb, boardRole } from '@mirro/shared/db.js'
import { verifyJwt } from '@mirro/shared/jwt.js'
import { can } from '@mirro/shared/roles.js'
import { applyOps, readObjects, revertAiRun, restoreFromState, sanitizeFields, ValidationError } from '@mirro/shared/board.js'
import { BoardStore } from './persistence.js'
import { Room, ORIGIN_AI, ORIGIN_REST, ORIGIN_RESTORE } from './room.js'
import { createPubSub } from './pubsub.js'

export async function createSyncServer (config) {
  const db = config.db || openDb(config.dbPath)
  const store = new BoardStore(db)
  const pubsub = await createPubSub(config)
  const instanceId = config.instanceId || process.env.INSTANCE_ID || `sync-${crypto.randomBytes(3).toString('hex')}`
  const rooms = new Map() // boardId -> Promise<Room>
  const idleMs = config.roomIdleMs ?? 60_000

  async function getRoom (boardId) {
    let p = rooms.get(boardId)
    if (!p) {
      p = new Room({ boardId, store, pubsub, instanceId, config, onEmpty: () => {} }).init()
      rooms.set(boardId, p)
    }
    const room = await p
    room.lastTouched = Date.now()
    return room
  }

  // Unload idle rooms (no sockets, not touched recently): compact + version on the way out.
  const sweeper = setInterval(async () => {
    for (const [id, p] of rooms) {
      const room = await p
      if (room.conns.size === 0 && Date.now() - room.lastTouched > idleMs) {
        rooms.delete(id)
        await room.destroy()
      }
    }
  }, Math.min(idleMs, 15_000))
  sweeper.unref?.()

  // ------------------------------------------------------------------ internal HTTP
  const readJson = req => new Promise((resolve, reject) => {
    let body = ''
    req.on('data', c => { body += c; if (body.length > 10e6) req.destroy() })
    req.on('end', () => { try { resolve(body ? JSON.parse(body) : {}) } catch (e) { reject(e) } })
    req.on('error', reject)
  })
  const send = (res, status, obj) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x')
      if (url.pathname === '/healthz') return send(res, 200, { ok: true, instance: instanceId, rooms: rooms.size })
      if (req.headers['x-internal-secret'] !== config.internalSecret) return send(res, 403, { error: 'forbidden' })
      const m = url.pathname.match(/^\/internal\/boards\/([^/]+)\/([a-z-]+)$/)
      if (!m) return send(res, 404, { error: 'not found' })
      const [, boardId, action] = m
      if (!db.get('SELECT id FROM boards WHERE id = ?', boardId)) return send(res, 404, { error: 'board not found' })
      const room = await getRoom(boardId)

      if (req.method === 'GET' && action === 'objects') return send(res, 200, { objects: readObjects(room.doc) })
      if (req.method === 'GET' && action === 'state') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' })
        return res.end(Buffer.from(Y.encodeStateAsUpdate(room.doc)))
      }
      if (req.method === 'GET' && action === 'presence') return send(res, 200, { users: room.presence(), instance: instanceId })
      if (req.method === 'GET' && action === 'airuns') {
        const runs = []; room.doc.getMap('aiRuns').forEach(v => runs.push(v))
        return send(res, 200, { runs: runs.sort((a, b) => b.at - a.at) })
      }
      const body = await readJson(req)
      if (req.method === 'POST' && action === 'ops') {
        const ops = (body.ops || []).map(op => {
          if (op.op === 'create') return { ...op, fields: sanitizeFields(op.fields) }
          if (op.op === 'update') return { ...op, patch: sanitizeFields(op.patch, { partial: true }) }
          if (op.op === 'delete') return op
          throw new ValidationError('unknown op')
        })
        const results = applyOps(room.doc, ops, { origin: body.ai ? ORIGIN_AI : ORIGIN_REST, by: body.by, aiRun: body.ai || undefined })
        return send(res, 200, { results })
      }
      if (req.method === 'POST' && action === 'revert-ai') {
        return send(res, 200, { ok: revertAiRun(room.doc, body.runId, { origin: ORIGIN_REST }) })
      }
      if (req.method === 'POST' && action === 'versions') {
        return send(res, 200, store.saveVersion(boardId, room.doc, { label: body.label || null, userId: body.by, kind: 'manual' }))
      }
      if (req.method === 'POST' && action === 'restore') {
        const data = store.getVersion(boardId, body.versionId)
        if (!data) return send(res, 404, { error: 'version not found' })
        // Save the current state first so a restore is itself reversible from history.
        store.saveVersion(boardId, room.doc, { label: 'Before restore', userId: body.by, kind: 'manual' })
        const changed = restoreFromState(room.doc, data, { origin: ORIGIN_RESTORE })
        room.broadcastEvent({ type: 'restored', versionId: body.versionId, by: body.by })
        return send(res, 200, { ok: true, changed })
      }
      if (req.method === 'POST' && action === 'event') {
        room.broadcastEvent(body.event, body.userIds || null)
        return send(res, 200, { ok: true })
      }
      if (req.method === 'POST' && action === 'compact') return send(res, 200, { compacted: room.compact() })
      return send(res, 404, { error: 'not found' })
    } catch (e) {
      if (e instanceof ValidationError) return send(res, 400, { error: e.message })
      console.error('[sync] internal error', e)
      return send(res, 500, { error: 'internal error' })
    }
  })

  // ------------------------------------------------------------------ websockets
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 50 * 1024 * 1024,
    // Compress only big messages (a board's first sync shrinks ~5x); keep no per-socket zlib state.
    perMessageDeflate: { threshold: 8192, serverNoContextTakeover: true, clientNoContextTakeover: true, zlibDeflateOptions: { level: 3 } }
  })
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x')
    const m = url.pathname.match(/^\/sync\/([^/]+)$/)
    const reject = (code, msg) => { socket.write(`HTTP/1.1 ${code} ${msg}\r\n\r\n`); socket.destroy() }
    if (!m) return reject(404, 'Not Found')
    const boardId = decodeURIComponent(m[1])
    const claims = verifyJwt(url.searchParams.get('token'), config.jwtSecret)
    if (!claims) return reject(401, 'Unauthorized')
    const role = boardRole(db, boardId, claims.sub)
    if (!role || !can.read(role)) return reject(403, 'Forbidden')
    wss.handleUpgrade(req, socket, head, async ws => {
      try {
        const room = await getRoom(boardId)
        room.addConnection(ws, { userId: claims.sub, name: claims.name, role })
        ws.isAlive = true
        ws.on('pong', () => { ws.isAlive = true })
      } catch (e) { console.error('[sync] join failed', e); ws.close() }
    })
  })
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!ws.isAlive) { ws.terminate(); continue }
      ws.isAlive = false
      ws.ping()
    }
  }, 30_000)
  heartbeat.unref?.()

  return {
    instanceId,
    server,
    rooms,
    getRoom,
    store,
    listen (port = config.syncPort, host = '0.0.0.0') {
      return new Promise(resolve => server.listen(port, host, () => resolve(server.address().port)))
    },
    async close () {
      clearInterval(sweeper); clearInterval(heartbeat)
      for (const ws of wss.clients) ws.terminate()
      for (const p of rooms.values()) await (await p).destroy()
      rooms.clear()
      await pubsub.close()
      await new Promise(resolve => server.close(() => resolve()))
      if (!config.db) db.close()
    }
  }
}
