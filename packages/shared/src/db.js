// Persistence layer. SQLite (Node's built-in node:sqlite) in WAL mode, shared by the API,
// the sync server(s) and the AI worker. Relational data (users, workspaces, roles, comments,
// jobs) lives in normal tables; board content lives as Yjs binary:
//   board_snapshots : one compacted Yjs state per board (+ the update id it covers)
//   board_updates   : append-only incremental Yjs updates since that snapshot
//   board_versions  : named / periodic full states for version history & restore
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  password_hash TEXT, is_bot INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS workspace_members (
  workspace_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL,
  PRIMARY KEY (workspace_id, user_id));
CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, name TEXT NOT NULL,
  created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS board_members (
  board_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL,
  PRIMARY KEY (board_id, user_id));
CREATE TABLE IF NOT EXISTS share_links (
  token TEXT PRIMARY KEY, board_id TEXT NOT NULL, role TEXT NOT NULL,
  created_by TEXT, created_at INTEGER NOT NULL, revoked INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS board_updates (
  id INTEGER PRIMARY KEY AUTOINCREMENT, board_id TEXT NOT NULL, data BLOB NOT NULL, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_updates_board ON board_updates(board_id, id);
CREATE TABLE IF NOT EXISTS board_snapshots (
  board_id TEXT PRIMARY KEY, data BLOB NOT NULL, upto_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS board_versions (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL, label TEXT, data BLOB NOT NULL,
  object_count INTEGER, created_by TEXT, kind TEXT DEFAULT 'auto', created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_versions_board ON board_versions(board_id, created_at);
CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL, object_id TEXT, parent_id TEXT,
  author_id TEXT NOT NULL, body TEXT NOT NULL, resolved INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_comments_board ON comments(board_id, created_at);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, board_id TEXT, comment_id TEXT, kind TEXT NOT NULL,
  payload TEXT, read INTEGER DEFAULT 0, created_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_notif_user ON notifications(user_id, created_at);
CREATE TABLE IF NOT EXISTS ai_jobs (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL, kind TEXT NOT NULL, input TEXT, status TEXT NOT NULL,
  progress REAL DEFAULT 0, message TEXT, result TEXT, error TEXT, created_by TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON ai_jobs(status, created_at);
`

export function uid (prefix) { return `${prefix}_${crypto.randomBytes(9).toString('base64url')}` }

function retryBusy (fn, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    try { return fn() } catch (e) {
      const busy = [5, 6].includes(e.errcode & 0xff) // SQLITE_BUSY, SQLITE_LOCKED
      if (!busy || Date.now() > deadline) throw e
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 + Math.random() * 80)
    }
  }
}

export function openDb (dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  db.exec('PRAGMA busy_timeout=10000')
  // Services (and Litestream) open a new database at the same moment. SQLite can report "busy"
  // for the switch to WAL without honouring busy_timeout, so retry that step ourselves.
  retryBusy(() => {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=OFF;')
    db.exec(SCHEMA)
  })
  const cache = new Map()
  const stmt = sql => { let s = cache.get(sql); if (!s) { s = db.prepare(sql); cache.set(sql, s) } return s }
  const api = {
    raw: db,
    run: (sql, ...p) => stmt(sql).run(...p),
    get: (sql, ...p) => stmt(sql).get(...p),
    all: (sql, ...p) => stmt(sql).all(...p),
    tx (fn) {
      db.exec('BEGIN IMMEDIATE')
      try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
    },
    close: () => db.close()
  }
  return api
}

// ---------- role resolution (used by API and sync server) ----------
export function boardRole (db, boardId, userId) {
  if (!userId) return null
  const board = db.get('SELECT id, workspace_id FROM boards WHERE id = ?', boardId)
  if (!board) return null
  const RANK = { viewer: 1, commenter: 2, editor: 3, owner: 4 }
  const b = db.get('SELECT role FROM board_members WHERE board_id = ? AND user_id = ?', boardId, userId)
  const w = db.get('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?', board.workspace_id, userId)
  const roles = [b?.role, w?.role].filter(Boolean)
  if (!roles.length) return null
  return roles.sort((x, y) => RANK[y] - RANK[x])[0]
}

// ---------- Yjs storage helpers ----------
export function toBuf (u8) { return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength) }
export function toU8 (blob) { return blob instanceof Uint8Array ? new Uint8Array(blob) : new Uint8Array(Buffer.from(blob)) }
