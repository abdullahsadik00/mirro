// The board document model, shared by the sync server, the API, the AI worker and the browser.
//
// Y.Doc layout
//   objects : Y.Map<objectId, Y.Map<field, value>>   one nested map per canvas object
//   aiRuns  : Y.Map<runId, plain JSON>               record of every AI edit (for "revert for everyone")
//
// Each object is its own Y.Map, so concurrent edits to *different fields* of the same
// object both survive (A moves a sticky while B retypes it). Concurrent edits to the
// *same field* resolve last-writer-wins by Yjs' deterministic ordering (Lamport clock,
// ties broken by clientID), so every replica converges to the same value.
import * as Y from 'yjs'

export const OBJECT_TYPES = ['sticky', 'rect', 'ellipse', 'text', 'connector', 'frame']

// Fields a client may set; anything else is dropped.
const NUMBER_FIELDS = ['x', 'y', 'w', 'h', 'z', 'fontSize', 'rotation', 'strokeWidth']
const STRING_FIELDS = ['type', 'text', 'color', 'stroke', 'from', 'to', 'label', 'parent', 'createdBy', 'aiRun', 'arrow', 'align']
const DEFAULT_SIZE = {
  sticky: [180, 180], rect: [200, 120], ellipse: [160, 120], text: [240, 60], connector: [200, 0], frame: [640, 480]
}
export const DEFAULT_COLORS = {
  sticky: '#fff176', rect: '#e3f2fd', ellipse: '#e8f5e9', text: 'transparent', connector: '#455a64', frame: '#ffffff'
}

export function objectsMap (doc) { return doc.getMap('objects') }
export function aiRunsMap (doc) { return doc.getMap('aiRuns') }

let idCounter = 0
export function newId (prefix = 'o') {
  idCounter = (idCounter + 1) % 1e6
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}${idCounter.toString(36)}`
}

export class ValidationError extends Error {}

/** Validate & normalise user input into plain fields. `partial` = PATCH semantics. */
export function sanitizeFields (input, { partial = false } = {}) {
  if (!input || typeof input !== 'object') throw new ValidationError('body must be an object')
  const out = {}
  for (const k of NUMBER_FIELDS) {
    if (input[k] === undefined || input[k] === null) continue
    const n = Number(input[k])
    if (!Number.isFinite(n)) throw new ValidationError(`${k} must be a number`)
    out[k] = n
  }
  for (const k of STRING_FIELDS) {
    if (input[k] === undefined || input[k] === null) continue
    out[k] = String(input[k]).slice(0, k === 'text' ? 20000 : 200)
  }
  if (!partial) {
    if (!OBJECT_TYPES.includes(out.type)) throw new ValidationError(`type must be one of ${OBJECT_TYPES.join('|')}`)
  } else if (out.type !== undefined && !OBJECT_TYPES.includes(out.type)) {
    throw new ValidationError(`type must be one of ${OBJECT_TYPES.join('|')}`)
  }
  if (out.w !== undefined && out.type !== 'connector') out.w = Math.max(1, out.w)
  if (out.h !== undefined && out.type !== 'connector') out.h = Math.max(1, out.h)
  return out
}

function withDefaults (fields) {
  const [w, h] = DEFAULT_SIZE[fields.type] || [100, 100]
  return {
    x: 0, y: 0, w, h, text: '', color: DEFAULT_COLORS[fields.type] || '#ffffff', z: Date.now() + Math.random(), ...fields
  }
}

export function objectToJSON (id, ymap) {
  const o = { id }
  ymap.forEach((v, k) => { o[k] = v })
  return o
}

export function readObjects (doc) {
  const out = []
  objectsMap(doc).forEach((ymap, id) => out.push(objectToJSON(id, ymap)))
  out.sort((a, b) => (a.z ?? 0) - (b.z ?? 0))
  return out
}

export function readObject (doc, id) {
  const m = objectsMap(doc).get(id)
  return m ? objectToJSON(id, m) : null
}

/** Must be called inside a transaction for atomicity; works standalone too. */
export function createObject (doc, fields, { id = newId(), by } = {}) {
  const f = withDefaults(fields)
  if (by && !f.createdBy) f.createdBy = by
  const m = new Y.Map()
  for (const [k, v] of Object.entries(f)) m.set(k, v)
  objectsMap(doc).set(id, m)
  return id
}

export function updateObject (doc, id, patch) {
  const m = objectsMap(doc).get(id)
  if (!m) return false
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'id') continue
    if (m.get(k) !== v) m.set(k, v)
  }
  return true
}

export function deleteObject (doc, id) {
  const objs = objectsMap(doc)
  if (!objs.has(id)) return false
  objs.delete(id)
  // Remove connectors that pointed at the deleted object.
  objs.forEach((m, cid) => {
    if (m.get('type') === 'connector' && (m.get('from') === id || m.get('to') === id)) objs.delete(cid)
  })
  return true
}

/**
 * Apply a list of ops atomically (one Yjs transaction => one update => one undo step).
 * ops: [{op:'create', id?, fields}, {op:'update', id, patch}, {op:'delete', id}]
 * When `aiRun` is given, the run is recorded so anybody can revert it later, even
 * clients that were offline when it happened.
 */
export function applyOps (doc, ops, { origin = null, by, aiRun } = {}) {
  const results = []
  doc.transact(() => {
    const before = {}
    const created = []
    for (const op of ops) {
      if (op.op === 'create') {
        const id = createObject(doc, op.fields, { id: op.id || newId(), by })
        if (aiRun) objectsMap(doc).get(id).set('aiRun', aiRun.id)
        created.push(id)
        results.push({ op: 'create', id })
      } else if (op.op === 'update') {
        const m = objectsMap(doc).get(op.id)
        if (aiRun && m && !before[op.id]) {
          before[op.id] = {}
          for (const k of Object.keys(op.patch)) before[op.id][k] = m.get(k) ?? null
        }
        results.push({ op: 'update', id: op.id, ok: updateObject(doc, op.id, op.patch) })
      } else if (op.op === 'delete') {
        results.push({ op: 'delete', id: op.id, ok: deleteObject(doc, op.id) })
      }
    }
    if (aiRun) {
      aiRunsMap(doc).set(aiRun.id, {
        id: aiRun.id, kind: aiRun.kind, label: aiRun.label || aiRun.kind, by: by || null,
        at: Date.now(), created, before, reverted: false
      })
    }
  }, origin)
  return results
}

/** Undo an AI run as a new forward CRDT edit: delete what it created, restore what it changed. */
export function revertAiRun (doc, runId, { origin = null } = {}) {
  const run = aiRunsMap(doc).get(runId)
  if (!run || run.reverted) return false
  doc.transact(() => {
    for (const id of run.created) deleteObject(doc, id)
    for (const [id, fields] of Object.entries(run.before || {})) {
      const m = objectsMap(doc).get(id)
      if (!m) continue
      for (const [k, v] of Object.entries(fields)) { if (v === null) m.delete(k); else m.set(k, v) }
    }
    aiRunsMap(doc).set(runId, { ...run, reverted: true, revertedAt: Date.now() })
  }, origin)
  return true
}

/**
 * Restore the board to an earlier version *as a forward edit*: we never rewind CRDT
 * history (that would fight with peers). Instead we diff the live doc against the
 * version and emit the deletes/creates/sets needed to make them equal. Peers simply
 * receive a normal update, and objects keep their ids.
 */
export function restoreFromState (doc, versionUpdate, { origin = null } = {}) {
  const old = new Y.Doc()
  Y.applyUpdate(old, versionUpdate)
  const target = new Map(readObjects(old).map(o => [o.id, o]))
  let changed = 0
  doc.transact(() => {
    const objs = objectsMap(doc)
    for (const id of Array.from(objs.keys())) {
      if (!target.has(id)) { objs.delete(id); changed++ }
    }
    for (const [id, o] of target) {
      const { id: _drop, ...fields } = o
      const m = objs.get(id)
      if (!m) { createObject(doc, fields, { id }); changed++; continue }
      for (const k of Array.from(m.keys())) if (!(k in fields)) { m.delete(k); changed++ }
      for (const [k, v] of Object.entries(fields)) if (m.get(k) !== v) { m.set(k, v); changed++ }
    }
  }, origin)
  old.destroy()
  return changed
}

export function boardBounds (objects) {
  if (!objects.length) return { x: 0, y: 0, w: 0, h: 0 }
  let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity
  for (const o of objects) {
    if (o.type === 'connector') continue
    x1 = Math.min(x1, o.x); y1 = Math.min(y1, o.y); x2 = Math.max(x2, o.x + o.w); y2 = Math.max(y2, o.y + o.h)
  }
  if (x1 === Infinity) return { x: 0, y: 0, w: 0, h: 0 }
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 }
}
