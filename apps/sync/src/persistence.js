// Board persistence: snapshot + incremental updates, with compaction and versions.
//
// Write path : every Yjs update the room sees is appended to board_updates (one small row).
// Read path  : load = latest snapshot + all updates with id > snapshot.upto_id.
// Compaction : merge(snapshot, updates<=N) into a new snapshot and delete those rows, inside
//              one SQL transaction. It is computed from the DB rows (not from memory), so it is
//              safe even when several sync instances append to the same board concurrently.
import * as Y from 'yjs'
import { toBuf, toU8, uid } from '@mirro/shared/db.js'
import { readObjects } from '@mirro/shared/board.js'

export class BoardStore {
  constructor (db) { this.db = db }

  loadState (boardId) {
    const snap = this.db.get('SELECT data, upto_id FROM board_snapshots WHERE board_id = ?', boardId)
    const after = snap ? snap.upto_id : 0
    const rows = this.db.all('SELECT id, data FROM board_updates WHERE board_id = ? AND id > ? ORDER BY id', boardId, after)
    const parts = []
    if (snap) parts.push(toU8(snap.data))
    for (const r of rows) parts.push(toU8(r.data))
    const lastId = rows.length ? rows[rows.length - 1].id : after
    return { update: parts.length ? Y.mergeUpdates(parts) : null, lastId, pending: rows.length }
  }

  appendUpdate (boardId, update) {
    const r = this.db.run('INSERT INTO board_updates (board_id, data, created_at) VALUES (?, ?, ?)', boardId, toBuf(update), Date.now())
    this.db.run('UPDATE boards SET updated_at = ? WHERE id = ?', Date.now(), boardId)
    return Number(r.lastInsertRowid)
  }

  pendingCount (boardId) {
    const snap = this.db.get('SELECT upto_id FROM board_snapshots WHERE board_id = ?', boardId)
    return this.db.get('SELECT COUNT(*) AS n FROM board_updates WHERE board_id = ? AND id > ?', boardId, snap ? snap.upto_id : 0).n
  }

  compact (boardId) {
    return this.db.tx(() => {
      const snap = this.db.get('SELECT data, upto_id FROM board_snapshots WHERE board_id = ?', boardId)
      const rows = this.db.all('SELECT id, data FROM board_updates WHERE board_id = ? AND id > ? ORDER BY id', boardId, snap ? snap.upto_id : 0)
      if (!rows.length) return 0
      const parts = snap ? [toU8(snap.data)] : []
      for (const r of rows) parts.push(toU8(r.data))
      // Re-encode through a doc so deleted content is garbage-collected (smaller snapshots).
      const doc = new Y.Doc()
      Y.applyUpdate(doc, Y.mergeUpdates(parts))
      const merged = Y.encodeStateAsUpdate(doc)
      doc.destroy()
      const upto = rows[rows.length - 1].id
      this.db.run(`INSERT INTO board_snapshots (board_id, data, upto_id, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT(board_id) DO UPDATE SET data = excluded.data, upto_id = excluded.upto_id, created_at = excluded.created_at`,
      boardId, toBuf(merged), upto, Date.now())
      this.db.run('DELETE FROM board_updates WHERE board_id = ? AND id <= ?', boardId, upto)
      return rows.length
    })
  }

  saveVersion (boardId, doc, { label = null, userId = null, kind = 'auto' } = {}) {
    const id = uid('ver')
    const data = Y.encodeStateAsUpdate(doc)
    const count = readObjects(doc).length
    this.db.run('INSERT INTO board_versions (id, board_id, label, data, object_count, created_by, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id, boardId, label, toBuf(data), count, userId, kind, Date.now())
    // keep history bounded: at most 200 auto versions per board
    this.db.run(`DELETE FROM board_versions WHERE board_id = ? AND kind = 'auto' AND id NOT IN (
      SELECT id FROM board_versions WHERE board_id = ? AND kind = 'auto' ORDER BY created_at DESC LIMIT 200)`, boardId, boardId)
    return { id, objectCount: count }
  }

  getVersion (boardId, versionId) {
    const v = this.db.get('SELECT data FROM board_versions WHERE id = ? AND board_id = ?', versionId, boardId)
    return v ? toU8(v.data) : null
  }
}
