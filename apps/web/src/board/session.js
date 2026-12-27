// Browser side of a board: the Y.Doc, offline persistence (IndexedDB), the websocket provider,
// presence, a per-user undo manager, and an incremental object cache for the renderer.
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { IndexeddbPersistence } from 'y-indexeddb'
import * as decoding from 'lib0/decoding'
import { MSG_AI_UPDATE, MSG_EVENT } from '@mirro/shared/protocol.js'
import { objectsMap, objectToJSON, applyOps, revertAiRun, aiRunsMap } from '@mirro/shared/board.js'

export const LOCAL = { name: 'local-user' } // origin for this user's own edits
export const AI_ORIGIN = { name: 'ai' } // origin for AI results pushed by the server

const COLORS = ['#e11d48', '#2563eb', '#16a34a', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#4f46e5']
export const colorFor = id => COLORS[[...String(id)].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length]

export class BoardSession {
  constructor ({ boardId, token, user, preload }) {
    this.boardId = boardId
    this.user = user
    this.doc = new Y.Doc()
    this.objects = objectsMap(this.doc)
    this.cache = new Map() // id -> plain object
    this.sorted = [] // objects sorted by z (render order)
    this.listeners = new Set()
    this.eventListeners = new Set()
    this.role = null
    this.status = 'connecting'
    this.synced = false
    this.version = 0

    // Per-user undo: only this user's edits and AI results are on the stack.
    // Remote people's edits are never undone by me.
    this.undo = new Y.UndoManager(this.objects, { trackedOrigins: new Set([LOCAL, AI_ORIGIN]), captureTimeout: 400 })
    this.undo.on('stack-item-added', () => this.emit())
    this.undo.on('stack-item-popped', () => this.emit())

    this.objects.observeDeep(events => this.onDeep(events))

    // Offline-first: the doc is persisted locally; edits made offline are merged by the CRDT on reconnect.
    this.idb = new IndexeddbPersistence(`mirro:${boardId}:${user.id}`, this.doc)
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    this.provider = new WebsocketProvider(`${proto}://${location.host}/sync`, boardId, this.doc, { params: { token }, connect: false, maxBackoffTime: 5000 })
    this.provider.messageHandlers[MSG_AI_UPDATE] = (_enc, dec) => {
      // AI result from the worker: apply with the AI origin so it is its own undo step for everyone online.
      const update = decoding.readVarUint8Array(dec)
      this.undo.stopCapturing()
      Y.applyUpdate(this.doc, update, AI_ORIGIN)
      this.undo.stopCapturing()
    }
    this.provider.messageHandlers[MSG_EVENT] = (_enc, dec) => {
      const ev = JSON.parse(decoding.readVarString(dec))
      if (ev.type === 'hello') { this.role = ev.role; this.instance = ev.instance; this.emit() }
      for (const l of this.eventListeners) l(ev)
    }
    this.provider.on('status', ({ status }) => { this.status = status; this.emit() })
    this.provider.on('sync', s => { this.synced = s; this.emit() })
    this.awareness = this.provider.awareness
    this.awareness.setLocalStateField('user', { id: user.id, name: user.name, color: colorFor(user.id) })
    this.idb.whenSynced.then(() => { this.rebuild(); this.provider.connect() })
    // Board state fetched over HTTP. The provider is the origin, so it is neither undoable nor sent back.
    preload?.then(update => { if (update && !this.destroyed) Y.applyUpdate(this.doc, update, this.provider) }).catch(() => {})
    this.rebuild()

    this.onOnline = () => this.provider.connect()
    window.addEventListener('online', this.onOnline)
  }

  rebuild () {
    this.cache.clear()
    this.objects.forEach((m, id) => this.cache.set(id, objectToJSON(id, m)))
    this.resort()
  }

  onDeep (events) {
    for (const ev of events) {
      if (ev.target === this.objects) {
        ev.changes.keys.forEach((change, id) => {
          if (change.action === 'delete') this.cache.delete(id)
          else { const m = this.objects.get(id); if (m) this.cache.set(id, objectToJSON(id, m)) }
        })
      } else {
        const id = ev.path[0]
        const m = this.objects.get(id)
        if (m) this.cache.set(id, objectToJSON(id, m))
      }
    }
    this.resort()
  }

  resort () {
    this.sorted = Array.from(this.cache.values()).sort((a, b) => (a.z ?? 0) - (b.z ?? 0))
    this.emit()
  }

  emit () { this.version++; for (const l of this.listeners) l() }
  subscribe (fn) { this.listeners.add(fn); return () => this.listeners.delete(fn) }
  onEvent (fn) { this.eventListeners.add(fn); return () => this.eventListeners.delete(fn) }

  get canEdit () { return this.role === 'editor' || this.role === 'owner' }
  get canComment () { return this.canEdit || this.role === 'commenter' }

  // ---- edits (all go through one transaction with the LOCAL origin => undoable for me) ----
  ops (ops) { if (!this.canEdit) return []; return applyOps(this.doc, ops, { origin: LOCAL, by: this.user.id }) }
  transact (fn) { if (!this.canEdit) return; this.doc.transact(fn, LOCAL) }
  set (id, patch) {
    if (!this.canEdit) return
    const m = this.objects.get(id)
    if (!m) return
    this.doc.transact(() => { for (const [k, v] of Object.entries(patch)) if (m.get(k) !== v) m.set(k, v) }, LOCAL)
  }

  revertAi (runId) { return revertAiRun(this.doc, runId, { origin: LOCAL }) }
  aiRuns () { const out = []; aiRunsMap(this.doc).forEach(v => out.push(v)); return out.sort((a, b) => b.at - a.at) }

  maxZ () { return this.sorted.length ? (this.sorted[this.sorted.length - 1].z ?? 0) : 0 }

  destroy () {
    this.destroyed = true
    window.removeEventListener('online', this.onOnline)
    this.provider.destroy()
    this.idb.destroy()
    this.undo.destroy()
    this.doc.destroy()
  }
}
