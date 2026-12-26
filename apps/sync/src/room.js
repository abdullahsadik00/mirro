// One in-memory board ("room") on a sync instance: the authoritative Y.Doc for this process,
// the connected sockets, presence (awareness), persistence and cross-instance fan-out.
import * as Y from 'yjs'
import * as syncProtocol from 'y-protocols/sync'
import * as awarenessProtocol from 'y-protocols/awareness'
import * as encoding from 'lib0/encoding'
import * as decoding from 'lib0/decoding'
import { MSG_SYNC, MSG_AWARENESS, MSG_QUERY_AWARENESS, MSG_AI_UPDATE, MSG_EVENT } from '@mirro/shared/protocol.js'
import { can } from '@mirro/shared/roles.js'

export const ORIGIN_LOAD = Symbol('load')
export const ORIGIN_REMOTE = Symbol('remote-instance')
export const ORIGIN_REMOTE_AI = Symbol('remote-instance-ai')
export const ORIGIN_REST = Symbol('rest-api')
export const ORIGIN_AI = Symbol('ai-worker')
export const ORIGIN_RESTORE = Symbol('restore')

const b64 = u8 => Buffer.from(u8).toString('base64')
const unb64 = s => new Uint8Array(Buffer.from(s, 'base64'))

export class Room {
  constructor ({ boardId, store, pubsub, instanceId, config, onEmpty }) {
    this.boardId = boardId
    this.store = store
    this.pubsub = pubsub
    this.instanceId = instanceId
    this.config = config
    this.onEmpty = onEmpty
    this.channel = `mirro:board:${boardId}`
    this.conns = new Map() // ws -> { userId, name, role, awarenessIds:Set }
    this.doc = new Y.Doc({ gc: true })
    this.awareness = new awarenessProtocol.Awareness(this.doc)
    this.awareness.setLocalState(null)
    this.dirtySinceVersion = false
    this.pendingSinceCompact = 0
    this.lastTouched = Date.now()
  }

  async init () {
    // Subscribe first, then load: anything published meanwhile is applied twice at worst (idempotent).
    await this.pubsub.subscribe(this.channel, msg => this.onRemote(msg))
    const t0 = Date.now()
    const state = this.store.loadState(this.boardId)
    if (state.update) Y.applyUpdate(this.doc, state.update, ORIGIN_LOAD)
    this.pendingSinceCompact = state.pending
    this.loadMs = Date.now() - t0
    this.doc.on('update', (update, origin) => this.onDocUpdate(update, origin))
    this.awareness.on('update', (changes, origin) => this.onAwareness(changes, origin))
    this.versionTimer = setInterval(() => this.autoVersion(), this.config.versionEveryMs)
    this.versionTimer.unref?.()
    if (this.pendingSinceCompact >= this.config.compactEvery) this.compact()
    return this
  }

  // ---------------------------------------------------------------- doc updates
  onDocUpdate (update, origin) {
    this.lastTouched = Date.now()
    const isRemote = origin === ORIGIN_REMOTE || origin === ORIGIN_REMOTE_AI
    const isAi = origin === ORIGIN_AI || origin === ORIGIN_REMOTE_AI
    if (!isRemote) {
      // We originated it: persist once, then tell the other instances.
      this.store.appendUpdate(this.boardId, update)
      this.pendingSinceCompact++
      this.pubsub.publish(this.channel, { from: this.instanceId, kind: 'update', ai: isAi, data: b64(update) })
      if (this.pendingSinceCompact >= this.config.compactEvery) this.compact()
    }
    this.dirtySinceVersion = true
    const enc = encoding.createEncoder()
    if (isAi) {
      encoding.writeVarUint(enc, MSG_AI_UPDATE)
      encoding.writeVarUint8Array(enc, update)
    } else {
      encoding.writeVarUint(enc, MSG_SYNC)
      syncProtocol.writeUpdate(enc, update)
    }
    const msg = encoding.toUint8Array(enc)
    for (const ws of this.conns.keys()) if (ws !== origin) this.send(ws, msg)
  }

  onRemote (msg) {
    if (msg.from === this.instanceId) return
    if (msg.kind === 'update') Y.applyUpdate(this.doc, unb64(msg.data), msg.ai ? ORIGIN_REMOTE_AI : ORIGIN_REMOTE)
    else if (msg.kind === 'awareness') awarenessProtocol.applyAwarenessUpdate(this.awareness, unb64(msg.data), ORIGIN_REMOTE)
    else if (msg.kind === 'event') this.deliverEvent(msg.event, msg.userIds, false)
  }

  compact () {
    try {
      const n = this.store.compact(this.boardId)
      this.pendingSinceCompact = 0
      return n
    } catch (e) { console.error('[sync] compaction failed', this.boardId, e.message); return 0 }
  }

  autoVersion () {
    if (!this.dirtySinceVersion) return
    this.dirtySinceVersion = false
    this.store.saveVersion(this.boardId, this.doc, { kind: 'auto' })
  }

  // ---------------------------------------------------------------- awareness / presence
  onAwareness ({ added, updated, removed }, origin) {
    const changed = added.concat(updated, removed)
    const meta = this.conns.get(origin)
    if (meta) {
      added.forEach(id => meta.awarenessIds.add(id))
      removed.forEach(id => meta.awarenessIds.delete(id))
    }
    const update = awarenessProtocol.encodeAwarenessUpdate(this.awareness, changed)
    if (origin !== ORIGIN_REMOTE) this.pubsub.publish(this.channel, { from: this.instanceId, kind: 'awareness', data: b64(update) })
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MSG_AWARENESS)
    encoding.writeVarUint8Array(enc, update)
    const msg = encoding.toUint8Array(enc)
    for (const ws of this.conns.keys()) this.send(ws, msg)
  }

  presence () {
    const users = []
    this.awareness.getStates().forEach((s, clientId) => { if (s?.user) users.push({ clientId, ...s.user }) })
    return users
  }

  // ---------------------------------------------------------------- side-channel events
  /** JSON events to browsers (comments changed, AI progress, notifications). */
  broadcastEvent (event, userIds = null) {
    this.deliverEvent(event, userIds, true)
  }

  deliverEvent (event, userIds, publish) {
    if (publish) this.pubsub.publish(this.channel, { from: this.instanceId, kind: 'event', event, userIds })
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MSG_EVENT)
    encoding.writeVarString(enc, JSON.stringify(event))
    const msg = encoding.toUint8Array(enc)
    for (const [ws, meta] of this.conns) if (!userIds || userIds.includes(meta.userId)) this.send(ws, msg)
  }

  // ---------------------------------------------------------------- sockets
  addConnection (ws, meta) {
    this.conns.set(ws, { ...meta, awarenessIds: new Set() })
    this.lastTouched = Date.now()
    ws.binaryType = 'arraybuffer'
    ws.on('message', data => {
      try { this.onMessage(ws, new Uint8Array(data)) } catch (e) { console.error('[sync] bad message', e.message) }
    })
    ws.on('close', () => this.removeConnection(ws))
    ws.on('error', () => this.removeConnection(ws))
    // Hello: role info, then sync step 1, then current presence.
    this.sendEvent(ws, { type: 'hello', role: meta.role, userId: meta.userId, instance: this.instanceId })
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MSG_SYNC)
    syncProtocol.writeSyncStep1(enc, this.doc)
    this.send(ws, encoding.toUint8Array(enc))
    const states = Array.from(this.awareness.getStates().keys())
    if (states.length) {
      const a = encoding.createEncoder()
      encoding.writeVarUint(a, MSG_AWARENESS)
      encoding.writeVarUint8Array(a, awarenessProtocol.encodeAwarenessUpdate(this.awareness, states))
      this.send(ws, encoding.toUint8Array(a))
    }
  }

  removeConnection (ws) {
    const meta = this.conns.get(ws)
    if (!meta) return
    this.conns.delete(ws)
    if (meta.awarenessIds.size) awarenessProtocol.removeAwarenessStates(this.awareness, Array.from(meta.awarenessIds), null)
    if (this.conns.size === 0) this.onEmpty?.(this)
  }

  onMessage (ws, buf) {
    const meta = this.conns.get(ws)
    if (!meta) return
    const decoder = decoding.createDecoder(buf)
    const type = decoding.readVarUint(decoder)
    if (type === MSG_SYNC) {
      const syncType = decoding.readVarUint(decoder)
      if (syncType === syncProtocol.messageYjsSyncStep1) {
        const enc = encoding.createEncoder()
        encoding.writeVarUint(enc, MSG_SYNC)
        syncProtocol.readSyncStep1(decoder, enc, this.doc)
        this.send(ws, encoding.toUint8Array(enc))
      } else if (syncType === syncProtocol.messageYjsSyncStep2 || syncType === syncProtocol.messageYjsUpdate) {
        // Server-side permission check: viewers and commenters can never write board content.
        if (!can.edit(meta.role)) {
          // (sync step 2 is the client's routine reply to our step 1; only warn on real edit attempts)
          if (syncType === syncProtocol.messageYjsUpdate && !meta.warned) { meta.warned = true; this.sendEvent(ws, { type: 'error', code: 'read_only', message: 'Your role cannot edit this board' }) }
          return
        }
        const update = decoding.readVarUint8Array(decoder)
        Y.applyUpdate(this.doc, update, ws)
      }
    } else if (type === MSG_AWARENESS) {
      awarenessProtocol.applyAwarenessUpdate(this.awareness, decoding.readVarUint8Array(decoder), ws)
    } else if (type === MSG_QUERY_AWARENESS) {
      const enc = encoding.createEncoder()
      encoding.writeVarUint(enc, MSG_AWARENESS)
      encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(this.awareness, Array.from(this.awareness.getStates().keys())))
      this.send(ws, encoding.toUint8Array(enc))
    }
  }

  sendEvent (ws, event) {
    const enc = encoding.createEncoder()
    encoding.writeVarUint(enc, MSG_EVENT)
    encoding.writeVarString(enc, JSON.stringify(event))
    this.send(ws, encoding.toUint8Array(enc))
  }

  send (ws, msg) {
    if (ws.readyState !== 1) return
    ws.send(msg, err => { if (err) this.removeConnection(ws) })
  }

  async destroy () {
    clearInterval(this.versionTimer)
    this.autoVersion()
    this.compact()
    await this.pubsub.unsubscribe(this.channel)
    this.doc.destroy()
  }
}
