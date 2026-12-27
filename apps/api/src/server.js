// API service: auth, workspaces, boards, roles, share links, comments + notifications,
// version history, AI job submission, the eval test hooks, and a gateway that serves the
// web client and proxies /sync websockets to the sync instance(s).
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import express from 'express'
import httpProxy from 'http-proxy'
import zlib from 'node:zlib'
import { promisify } from 'node:util'
import { openDb, boardRole, uid } from '@mirro/shared/db.js'
import { signJwt, verifyJwt } from '@mirro/shared/jwt.js'
import { can, isRole } from '@mirro/shared/roles.js'
import { OBJECT_TYPES } from '@mirro/shared/board.js'
import { createSyncClient, SyncError } from '@mirro/shared/syncClient.js'

const AI_KINDS = ['cluster', 'diagram', 'summarize', 'critique']
export const AI_BOT_ID = 'usr_mirro_ai'

class HttpError extends Error { constructor (status, message) { super(message); this.status = status } }
const bad = msg => new HttpError(400, msg)
const gzipAsync = promisify(zlib.gzip)

function hashPassword (pw) {
  const salt = crypto.randomBytes(16)
  const hash = crypto.scryptSync(pw, salt, 32)
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`
}
function checkPassword (pw, stored) {
  if (!stored) return false
  const [, s, h] = stored.split('$')
  const hash = crypto.scryptSync(pw, Buffer.from(s, 'base64'), 32)
  return crypto.timingSafeEqual(hash, Buffer.from(h, 'base64'))
}

export async function createApiServer (config) {
  const db = config.db || openDb(config.dbPath)
  const sync = createSyncClient(config)
  const app = express()
  app.disable('x-powered-by')
  app.use(express.json({ limit: '5mb' }))

  // Ensure the AI bot user exists (author of AI critique comments).
  db.run("INSERT OR IGNORE INTO users (id, email, name, is_bot, created_at) VALUES (?, 'ai@mirro.local', 'Mirro AI', 1, ?)", AI_BOT_ID, Date.now())

  // ------------------------------------------------------------------ helpers
  const tokenFor = user => signJwt({ sub: user.id, name: user.name }, config.jwtSecret)
  const publicUser = u => u && { id: u.id, email: u.email, name: u.name }

  function createUser ({ email, name, password }) {
    const id = uid('usr')
    db.run('INSERT INTO users (id, email, name, password_hash, created_at) VALUES (?, ?, ?, ?, ?)',
      id, email.toLowerCase(), name, password ? hashPassword(password) : null, Date.now())
    return db.get('SELECT * FROM users WHERE id = ?', id)
  }
  function createWorkspace (ownerId, name) {
    const id = uid('ws')
    db.run('INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, ?)', id, name, ownerId, Date.now())
    db.run('INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)', id, ownerId, 'owner')
    return id
  }
  function createBoard (workspaceId, name, userId) {
    const id = uid('brd')
    const now = Date.now()
    db.run('INSERT INTO boards (id, workspace_id, name, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', id, workspaceId, name, userId, now, now)
    return id
  }
  function setBoardMember (boardId, userId, role) {
    db.run(`INSERT INTO board_members (board_id, user_id, role) VALUES (?, ?, ?)
      ON CONFLICT(board_id, user_id) DO UPDATE SET role = excluded.role`, boardId, userId, role)
  }
  function boardParticipants (boardId) {
    return db.all(`SELECT u.id, u.name, u.email, bm.role AS brole, wm.role AS wrole FROM users u
      LEFT JOIN board_members bm ON bm.user_id = u.id AND bm.board_id = ?
      LEFT JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = (SELECT workspace_id FROM boards WHERE id = ?)
      WHERE bm.role IS NOT NULL OR wm.role IS NOT NULL`, boardId, boardId)
      .map(u => ({ id: u.id, name: u.name, email: u.email, role: boardRole(db, boardId, u.id) }))
  }

  /** Public test logins listed in the README: one user per role on a shared demo board. */
  function seedDemo () {
    if (db.get('SELECT id FROM users WHERE email = ?', 'owner@demo.mirro.test')) return
    const user = Object.fromEntries(['owner', 'editor', 'commenter', 'viewer'].map(role =>
      [role, createUser({ email: `${role}@demo.mirro.test`, name: `Demo ${role}`, password: 'mirro-demo' })]))
    const boardId = createBoard(createWorkspace(user.owner.id, 'Demo workspace'), 'Product feedback', user.owner.id)
    for (const role of ['editor', 'commenter', 'viewer']) setBoardMember(boardId, user[role].id, role)
    const notes = ['Login page is slow', 'Users love dark mode', 'Pricing is confusing', 'Slow checkout page load', 'Dark mode theme praised', 'Confusing pricing tiers']
    const ops = notes.map((text, i) => ({ op: 'create', fields: { type: 'sticky', x: (i % 3) * 220, y: Math.floor(i / 3) * 220, w: 180, h: 180, text } }))
    // The sync service may still be starting; the board is usable without the notes.
    const fill = (left = 20) => sync.ops(boardId, ops, { by: user.owner.id }).catch(() => { if (left) setTimeout(fill, 1000, left - 1).unref() })
    fill()
  }

  // ------------------------------------------------------------------ auth middleware
  function auth (req, _res, next) {
    const h = req.headers.authorization || ''
    const token = h.startsWith('Bearer ') ? h.slice(7) : null
    const claims = verifyJwt(token, config.jwtSecret)
    if (!claims) return next(new HttpError(401, 'missing or invalid token'))
    const user = db.get('SELECT id, email, name FROM users WHERE id = ?', claims.sub)
    if (!user) return next(new HttpError(401, 'unknown user'))
    req.user = user
    next()
  }
  /** Role check against the board in :boardId. Roles are always resolved server-side. */
  const boardAccess = needed => (req, _res, next) => {
    const board = db.get('SELECT * FROM boards WHERE id = ?', req.params.boardId)
    if (!board) return next(new HttpError(404, 'board not found'))
    const role = boardRole(db, board.id, req.user.id)
    if (!role) return next(new HttpError(403, 'no access to this board'))
    if (!can[needed](role)) return next(new HttpError(403, `requires ${needed} permission (you are ${role})`))
    req.board = board
    req.role = role
    next()
  }
  const wrap = fn => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next)

  // ------------------------------------------------------------------ health
  app.get('/api/health', (_req, res) => res.json({ ok: true }))

  // ------------------------------------------------------------------ auth
  app.post('/api/auth/register', (req, res) => {
    const { email, name, password } = req.body || {}
    if (!email || !/^[^@\s]+@[^@\s]+$/.test(email)) throw bad('valid email required')
    if (!password || password.length < 6) throw bad('password must be at least 6 characters')
    if (db.get('SELECT id FROM users WHERE email = ?', email.toLowerCase())) throw new HttpError(409, 'email already registered')
    const user = createUser({ email, name: (name || email.split('@')[0]).slice(0, 60), password })
    createWorkspace(user.id, `${user.name}'s workspace`)
    res.status(201).json({ token: tokenFor(user), user: publicUser(user) })
  })
  app.post('/api/auth/login', (req, res) => {
    const { email, password } = req.body || {}
    const user = email && db.get('SELECT * FROM users WHERE email = ?', String(email).toLowerCase())
    if (!user || !checkPassword(String(password || ''), user.password_hash)) throw new HttpError(401, 'invalid email or password')
    res.json({ token: tokenFor(user), user: publicUser(user) })
  })
  app.get('/api/me', auth, (req, res) => res.json({ user: req.user }))

  // ------------------------------------------------------------------ workspaces
  app.get('/api/workspaces', auth, (req, res) => {
    const rows = db.all(`SELECT w.id, w.name, w.owner_id, wm.role FROM workspaces w
      JOIN workspace_members wm ON wm.workspace_id = w.id WHERE wm.user_id = ? ORDER BY w.created_at`, req.user.id)
    // Boards shared directly with the user (e.g. via share link) appear in a virtual "Shared with me" list.
    const shared = db.all(`SELECT b.id, b.name, b.workspace_id, b.updated_at, bm.role FROM boards b JOIN board_members bm ON bm.board_id = b.id
      WHERE bm.user_id = ? AND b.workspace_id NOT IN (SELECT workspace_id FROM workspace_members WHERE user_id = ?)
      ORDER BY b.updated_at DESC`, req.user.id, req.user.id)
    res.json({ workspaces: rows, shared })
  })
  app.post('/api/workspaces', auth, (req, res) => {
    const name = String(req.body?.name || '').trim()
    if (!name) throw bad('name required')
    const id = createWorkspace(req.user.id, name.slice(0, 80))
    res.status(201).json({ id, name, role: 'owner' })
  })
  function wsRole (workspaceId, userId) {
    return db.get('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?', workspaceId, userId)?.role
  }
  app.get('/api/workspaces/:wsId/members', auth, (req, res) => {
    if (!wsRole(req.params.wsId, req.user.id)) throw new HttpError(403, 'not a member')
    res.json({ members: db.all('SELECT u.id, u.name, u.email, wm.role FROM workspace_members wm JOIN users u ON u.id = wm.user_id WHERE wm.workspace_id = ?', req.params.wsId) })
  })
  app.post('/api/workspaces/:wsId/members', auth, (req, res) => {
    if (wsRole(req.params.wsId, req.user.id) !== 'owner') throw new HttpError(403, 'only workspace owners can add members')
    const { email, role } = req.body || {}
    if (!isRole(role)) throw bad('invalid role')
    const user = db.get('SELECT * FROM users WHERE email = ?', String(email || '').toLowerCase())
    if (!user) throw new HttpError(404, 'no user with that email (they must sign up first)')
    db.run(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, ?)
      ON CONFLICT(workspace_id, user_id) DO UPDATE SET role = excluded.role`, req.params.wsId, user.id, role)
    res.status(201).json({ ok: true })
  })

  // ------------------------------------------------------------------ boards
  app.get('/api/workspaces/:wsId/boards', auth, (req, res) => {
    if (!wsRole(req.params.wsId, req.user.id)) throw new HttpError(403, 'not a member')
    const boards = db.all('SELECT id, name, workspace_id, created_at, updated_at FROM boards WHERE workspace_id = ? ORDER BY updated_at DESC', req.params.wsId)
      .map(b => ({ ...b, role: boardRole(db, b.id, req.user.id) }))
    res.json({ boards })
  })
  app.post('/api/workspaces/:wsId/boards', auth, (req, res) => {
    const role = wsRole(req.params.wsId, req.user.id)
    if (!role || !can.edit(role)) throw new HttpError(403, 'editors and owners can create boards')
    const id = createBoard(req.params.wsId, String(req.body?.name || 'Untitled board').slice(0, 120), req.user.id)
    res.status(201).json({ id })
  })
  app.get('/api/boards/:boardId', auth, boardAccess('read'), (req, res) => {
    res.json({ board: req.board, role: req.role, members: boardParticipants(req.board.id) })
  })
  app.patch('/api/boards/:boardId', auth, boardAccess('edit'), (req, res) => {
    const name = String(req.body?.name || '').trim()
    if (!name) throw bad('name required')
    db.run('UPDATE boards SET name = ?, updated_at = ? WHERE id = ?', name.slice(0, 120), Date.now(), req.board.id)
    sync.event(req.board.id, { type: 'board-renamed', name })
    res.json({ ok: true })
  })
  app.delete('/api/boards/:boardId', auth, boardAccess('manage'), (req, res) => {
    const id = req.board.id
    db.tx(() => {
      for (const t of ['board_updates', 'board_snapshots', 'board_versions', 'board_members', 'share_links', 'comments', 'ai_jobs']) db.run(`DELETE FROM ${t} WHERE board_id = ?`, id)
      db.run('DELETE FROM boards WHERE id = ?', id)
    })
    res.json({ ok: true })
  })

  // members & share links (owner only)
  app.get('/api/boards/:boardId/members', auth, boardAccess('read'), (req, res) => res.json({ members: boardParticipants(req.board.id) }))
  app.post('/api/boards/:boardId/members', auth, boardAccess('manage'), (req, res) => {
    const { email, role } = req.body || {}
    if (!isRole(role)) throw bad('invalid role')
    const user = db.get('SELECT * FROM users WHERE email = ?', String(email || '').toLowerCase())
    if (!user) throw new HttpError(404, 'no user with that email (they must sign up first)')
    setBoardMember(req.board.id, user.id, role)
    sync.event(req.board.id, { type: 'members-changed' })
    res.status(201).json({ ok: true })
  })
  app.get('/api/boards/:boardId/share-links', auth, boardAccess('manage'), (req, res) => {
    res.json({ links: db.all('SELECT token, role, created_at FROM share_links WHERE board_id = ? AND revoked = 0 ORDER BY created_at DESC', req.board.id) })
  })
  app.post('/api/boards/:boardId/share-links', auth, boardAccess('manage'), (req, res) => {
    const role = req.body?.role || 'viewer'
    if (!isRole(role) || role === 'owner') throw bad('role must be viewer, commenter or editor')
    const token = crypto.randomBytes(18).toString('base64url')
    db.run('INSERT INTO share_links (token, board_id, role, created_by, created_at) VALUES (?, ?, ?, ?, ?)', token, req.board.id, role, req.user.id, Date.now())
    res.status(201).json({ token, role, url: `/join/${token}` })
  })
  app.delete('/api/boards/:boardId/share-links/:token', auth, boardAccess('manage'), (req, res) => {
    db.run('UPDATE share_links SET revoked = 1 WHERE token = ? AND board_id = ?', req.params.token, req.board.id)
    res.json({ ok: true })
  })
  app.get('/api/share/:token', (req, res) => {
    const link = db.get('SELECT s.role, b.id AS board_id, b.name FROM share_links s JOIN boards b ON b.id = s.board_id WHERE s.token = ? AND s.revoked = 0', req.params.token)
    if (!link) throw new HttpError(404, 'link is invalid or revoked')
    res.json(link)
  })
  app.post('/api/share/:token/accept', auth, (req, res) => {
    const link = db.get('SELECT * FROM share_links WHERE token = ? AND revoked = 0', req.params.token)
    if (!link) throw new HttpError(404, 'link is invalid or revoked')
    const current = boardRole(db, link.board_id, req.user.id)
    // A link never downgrades an existing, higher role.
    if (!current || !can[link.role === 'editor' ? 'edit' : link.role === 'commenter' ? 'comment' : 'read'](current)) setBoardMember(link.board_id, req.user.id, link.role)
    sync.event(link.board_id, { type: 'members-changed' })
    res.json({ boardId: link.board_id, role: boardRole(db, link.board_id, req.user.id) })
  })

  // ------------------------------------------------------------------ objects (go through the CRDT)
  app.get('/api/boards/:boardId/objects', auth, boardAccess('read'), wrap(async (req, res) => {
    res.json(await sync.objects(req.board.id))
  }))
  // The board as one Yjs update. Browsers fetch it while the websocket is still connecting, so a
  // large board appears after one round trip; the socket then only syncs what changed since.
  app.get('/api/boards/:boardId/state', auth, boardAccess('read'), wrap(async (req, res) => {
    const state = await sync.state(req.board.id)
    res.set({ 'content-type': 'application/octet-stream', 'cache-control': 'private, no-store', vary: 'Accept-Encoding' })
    if (state.length < 2048 || !req.acceptsEncodings('gzip')) return res.send(state)
    res.set('content-encoding', 'gzip').send(await gzipAsync(state, { level: 3 }))
  }))
  app.post('/api/boards/:boardId/objects', auth, boardAccess('edit'), wrap(async (req, res) => {
    const body = req.body || {}
    if (!OBJECT_TYPES.includes(body.type)) throw bad(`type must be one of ${OBJECT_TYPES.join('|')}`)
    const { id: wanted, ...fields } = body
    const { results } = await sync.ops(req.board.id, [{ op: 'create', id: typeof wanted === 'string' && wanted ? wanted.slice(0, 80) : undefined, fields }], { by: req.user.id })
    res.status(201).json({ id: results[0].id })
  }))
  // Bulk endpoint: many ops in one CRDT transaction (used by seeding/benchmarks).
  app.post('/api/boards/:boardId/objects/batch', auth, boardAccess('edit'), wrap(async (req, res) => {
    const ops = Array.isArray(req.body?.ops) ? req.body.ops : (req.body?.objects || []).map(fields => ({ op: 'create', fields }))
    if (ops.length > 5000) throw bad('max 5000 ops per batch')
    const { results } = await sync.ops(req.board.id, ops, { by: req.user.id })
    res.status(201).json({ results })
  }))
  app.patch('/api/boards/:boardId/objects/:objectId', auth, boardAccess('edit'), wrap(async (req, res) => {
    const { id: _ignore, ...patch } = req.body || {}
    const { results } = await sync.ops(req.board.id, [{ op: 'update', id: req.params.objectId, patch }], { by: req.user.id })
    if (!results[0].ok) throw new HttpError(404, 'object not found')
    res.json({ id: req.params.objectId, ok: true })
  }))
  app.delete('/api/boards/:boardId/objects/:objectId', auth, boardAccess('edit'), wrap(async (req, res) => {
    const { results } = await sync.ops(req.board.id, [{ op: 'delete', id: req.params.objectId }], { by: req.user.id })
    if (!results[0].ok) throw new HttpError(404, 'object not found')
    res.json({ ok: true })
  }))
  app.get('/api/boards/:boardId/presence', auth, boardAccess('read'), wrap(async (req, res) => res.json(await sync.presence(req.board.id))))

  // ------------------------------------------------------------------ version history
  app.get('/api/boards/:boardId/versions', auth, boardAccess('read'), (req, res) => {
    res.json({
      versions: db.all(`SELECT v.id, v.label, v.kind, v.object_count, v.created_at, u.name AS created_by_name FROM board_versions v
      LEFT JOIN users u ON u.id = v.created_by WHERE v.board_id = ? ORDER BY v.created_at DESC LIMIT 200`, req.board.id)
    })
  })
  app.post('/api/boards/:boardId/versions', auth, boardAccess('edit'), wrap(async (req, res) => {
    res.status(201).json(await sync.saveVersion(req.board.id, String(req.body?.label || 'Saved version').slice(0, 120), req.user.id))
  }))
  app.post('/api/boards/:boardId/versions/:versionId/restore', auth, boardAccess('edit'), wrap(async (req, res) => {
    res.json(await sync.restore(req.board.id, req.params.versionId, req.user.id))
  }))

  // ------------------------------------------------------------------ comments, mentions, notifications
  function commentView (c) {
    return { ...c, resolved: !!c.resolved }
  }
  function listComments (boardId) {
    return db.all(`SELECT c.id, c.board_id, c.object_id, c.parent_id, c.body, c.resolved, c.created_at, c.author_id, u.name AS author_name
      FROM comments c JOIN users u ON u.id = c.author_id WHERE c.board_id = ? ORDER BY c.created_at`, boardId).map(commentView)
  }
  /** Parse @mentions: @email, or @name with spaces removed (case-insensitive), against people on the board. */
  function findMentions (boardId, body) {
    const people = boardParticipants(boardId)
    const tokens = [...body.matchAll(/@([\w.+-]+(?:@[\w.-]+)?)/g)].map(m => m[1].toLowerCase().replace(/[.,]+$/, ''))
    const hits = new Map()
    for (const t of tokens) {
      for (const p of people) {
        const handle = p.name.toLowerCase().replace(/\s+/g, '')
        if (t === p.email || t === handle || t === p.email.split('@')[0] || t === p.name.toLowerCase().split(/\s+/)[0]) hits.set(p.id, p)
      }
    }
    return [...hits.values()]
  }
  function notify (userIds, boardId, commentId, kind, payload) {
    const ids = [...new Set(userIds)]
    for (const uidv of ids) {
      db.run('INSERT INTO notifications (id, user_id, board_id, comment_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        uid('ntf'), uidv, boardId, commentId, kind, JSON.stringify(payload), Date.now())
    }
    if (ids.length) sync.event(boardId, { type: 'notification', kind, payload }, ids)
  }
  function addComment ({ boardId, author, objectId, parentId, body }) {
    const id = uid('cmt')
    db.run('INSERT INTO comments (id, board_id, object_id, parent_id, author_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, boardId, objectId || null, parentId || null, author.id, body, Date.now())
    const board = db.get('SELECT name FROM boards WHERE id = ?', boardId)
    const payload = { boardId, boardName: board.name, commentId: id, objectId: objectId || null, from: author.name, excerpt: body.slice(0, 140) }
    const mentioned = findMentions(boardId, body).filter(p => p.id !== author.id)
    notify(mentioned.map(p => p.id), boardId, id, 'mention', payload)
    if (parentId) {
      const thread = db.all('SELECT DISTINCT author_id FROM comments WHERE (id = ? OR parent_id = ?) AND author_id != ?', parentId, parentId, author.id)
      notify(thread.map(r => r.author_id).filter(x => !mentioned.some(m => m.id === x) && x !== AI_BOT_ID), boardId, id, 'reply', payload)
    }
    sync.event(boardId, { type: 'comments-changed' })
    return { id, mentioned: mentioned.map(p => ({ id: p.id, name: p.name })) }
  }
  app.locals.addComment = addComment

  app.get('/api/boards/:boardId/comments', auth, boardAccess('read'), (req, res) => res.json({ comments: listComments(req.board.id) }))
  app.post('/api/boards/:boardId/comments', auth, boardAccess('comment'), (req, res) => {
    const body = String(req.body?.body || '').trim()
    if (!body) throw bad('body required')
    const parentId = req.body?.parentId || null
    let objectId = req.body?.objectId || null
    if (parentId) {
      const parent = db.get('SELECT * FROM comments WHERE id = ? AND board_id = ?', parentId, req.board.id)
      if (!parent) throw bad('parent comment not found')
      objectId = parent.object_id
    }
    res.status(201).json(addComment({ boardId: req.board.id, author: req.user, objectId, parentId, body: body.slice(0, 4000) }))
  })
  app.patch('/api/boards/:boardId/comments/:commentId', auth, boardAccess('comment'), (req, res) => {
    const c = db.get('SELECT * FROM comments WHERE id = ? AND board_id = ?', req.params.commentId, req.board.id)
    if (!c) throw new HttpError(404, 'comment not found')
    if (req.body?.resolved !== undefined) db.run('UPDATE comments SET resolved = ? WHERE id = ?', req.body.resolved ? 1 : 0, c.id)
    if (req.body?.body !== undefined) {
      if (c.author_id !== req.user.id) throw new HttpError(403, 'only the author can edit a comment')
      db.run('UPDATE comments SET body = ? WHERE id = ?', String(req.body.body).slice(0, 4000), c.id)
    }
    sync.event(req.board.id, { type: 'comments-changed' })
    res.json({ ok: true })
  })
  app.delete('/api/boards/:boardId/comments/:commentId', auth, boardAccess('comment'), (req, res) => {
    const c = db.get('SELECT * FROM comments WHERE id = ? AND board_id = ?', req.params.commentId, req.board.id)
    if (!c) throw new HttpError(404, 'comment not found')
    if (c.author_id !== req.user.id && !can.manage(req.role)) throw new HttpError(403, 'only the author or an owner can delete')
    db.run('DELETE FROM comments WHERE id = ? OR parent_id = ?', c.id, c.id)
    sync.event(req.board.id, { type: 'comments-changed' })
    res.json({ ok: true })
  })
  app.get('/api/notifications', auth, (req, res) => {
    const rows = db.all('SELECT id, board_id, comment_id, kind, payload, read, created_at FROM notifications WHERE user_id = ? ORDER BY created_at DESC LIMIT 100', req.user.id)
    res.json({ notifications: rows.map(n => ({ ...n, read: !!n.read, payload: JSON.parse(n.payload || '{}') })), unread: rows.filter(n => !n.read).length })
  })
  app.post('/api/notifications/read', auth, (req, res) => {
    const ids = req.body?.ids
    if (Array.isArray(ids)) for (const id of ids) db.run('UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?', id, req.user.id)
    else db.run('UPDATE notifications SET read = 1 WHERE user_id = ?', req.user.id)
    res.json({ ok: true })
  })

  // ------------------------------------------------------------------ AI facilitator (async jobs)
  function jobView (j) {
    return j && { id: j.id, boardId: j.board_id, kind: j.kind, status: j.status, progress: j.progress, message: j.message, error: j.error, result: j.result ? JSON.parse(j.result) : null, input: JSON.parse(j.input || '{}'), createdAt: j.created_at, updatedAt: j.updated_at }
  }
  app.post('/api/boards/:boardId/ai/:kind', auth, boardAccess('edit'), (req, res) => {
    const kind = req.params.kind
    if (!AI_KINDS.includes(kind)) throw bad(`kind must be one of ${AI_KINDS.join('|')}`)
    const input = req.body || {}
    if (kind === 'cluster' && (!Array.isArray(input.objectIds) || input.objectIds.length < 2)) throw bad('select at least 2 sticky notes (objectIds)')
    if (kind === 'diagram' && !String(input.prompt || '').trim()) throw bad('prompt required')
    const id = uid('job')
    const now = Date.now()
    db.run('INSERT INTO ai_jobs (id, board_id, kind, input, status, progress, message, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)',
      id, req.board.id, kind, JSON.stringify(input), 'queued', 'Queued', req.user.id, now, now)
    const job = jobView(db.get('SELECT * FROM ai_jobs WHERE id = ?', id))
    sync.event(req.board.id, { type: 'ai-job', job })
    res.status(202).json({ jobId: id, job })
  })
  app.get('/api/ai/jobs/:jobId', auth, (req, res) => {
    const j = db.get('SELECT * FROM ai_jobs WHERE id = ?', req.params.jobId)
    if (!j || !boardRole(db, j.board_id, req.user.id)) throw new HttpError(404, 'job not found')
    res.json({ job: jobView(j) })
  })
  app.get('/api/boards/:boardId/ai/jobs', auth, boardAccess('read'), (req, res) => {
    res.json({ jobs: db.all('SELECT * FROM ai_jobs WHERE board_id = ? ORDER BY created_at DESC LIMIT 30', req.board.id).map(jobView) })
  })
  app.get('/api/boards/:boardId/ai/runs', auth, boardAccess('read'), wrap(async (req, res) => res.json(await sync.aiRuns(req.board.id))))
  app.post('/api/boards/:boardId/ai/runs/:runId/revert', auth, boardAccess('edit'), wrap(async (req, res) => {
    res.json(await sync.revertAi(req.board.id, req.params.runId))
  }))

  // ------------------------------------------------------------------ eval test hooks (env-gated)
  if (config.evalHooks) {
    seedDemo()
    app.post('/api/eval/session', (_req, res) => {
      const tag = crypto.randomBytes(4).toString('hex')
      const mk = role => createUser({ email: `eval-${role}-${tag}@mirro.test`, name: `${role[0].toUpperCase()}${role.slice(1)} ${tag.slice(0, 4)}`, password: crypto.randomBytes(12).toString('hex') })
      const owner = mk('owner')
      const wsId = createWorkspace(owner.id, `Eval ${tag}`)
      const boardId = createBoard(wsId, `Eval board ${tag}`, owner.id)
      const out = { board_id: boardId, owner_token: tokenFor(owner) }
      for (const role of ['editor', 'commenter', 'viewer']) {
        const u = mk(role)
        setBoardMember(boardId, u.id, role)
        out[`${role}_token`] = tokenFor(u)
      }
      res.status(201).json(out)
    })
  }

  // ------------------------------------------------------------------ errors
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'not found')))
  // eslint-disable-next-line no-unused-vars
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500
    if (status >= 500 && !(err instanceof SyncError)) console.error('[api]', err)
    res.status(status).json({ error: err.message || 'internal error' })
  })

  // ------------------------------------------------------------------ static web client + ws gateway
  const root = express()
  root.use(app)
  if (fs.existsSync(config.webDist)) {
    root.use(express.static(config.webDist, { maxAge: '1h', index: false }))
    // A missing build file must be a 404, not index.html (an old cached page would go blank).
    root.get(/^\/(?!api\/|sync\/|assets\/).*/, (_req, res) => res.sendFile(path.join(config.webDist, 'index.html')))
  }
  const server = http.createServer(root)
  // Outlive the idle connections that proxies (Render, Cloudflare) keep open. With Node's 5s default
  // the server can close one just as a request arrives on it, and that request fails.
  server.keepAliveTimeout = 120_000
  server.headersTimeout = 125_000
  const proxy = httpProxy.createProxyServer({ ws: true, xfwd: true })
  proxy.on('error', (e, _req, sock) => { console.error('[api] ws proxy error', e.message); try { sock.destroy?.() } catch {} })
  let rr = 0
  server.on('upgrade', (req, socket, head) => {
    if (!req.url.startsWith('/sync/')) return socket.destroy()
    // Round-robin: with 2+ sync instances, people on the same board land on different
    // instances and Redis pub/sub keeps them converged.
    const target = config.syncUrls[rr++ % config.syncUrls.length]
    proxy.ws(req, socket, head, { target })
  })

  return {
    app,
    server,
    db,
    listen (port = config.apiPort, host = '0.0.0.0') { return new Promise(resolve => server.listen(port, host, () => resolve(server.address().port))) },
    async close () {
      proxy.close()
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(() => resolve()))
      if (!config.db) db.close()
    }
  }
}
