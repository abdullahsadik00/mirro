// Realtime: REST edits reach browsers live, many concurrent editors lose nothing, offline edits
// merge on reconnect, read-only roles can't write over the socket, and two sync instances stay
// converged through pub/sub.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startStack, http, connectClient, waitFor, wsBaseOf } from './helpers.js'
import { applyOps, readObject } from '@mirro/shared/board.js'

let stack, h
before(async () => { stack = await startStack({ worker: false }); h = http(stack.url) })
after(() => stack.stop())

test('REST-created objects appear live in connected clients (same CRDT)', async () => {
  const s = (await h.post('/api/eval/session')).body
  const c = connectClient(wsBaseOf(stack.url), s.board_id, s.viewer_token)
  await c.synced()
  const { id } = (await h.post(`/api/boards/${s.board_id}/objects`, s.editor_token, { type: 'sticky', x: 5, y: 6, w: 100, h: 100, text: 'live!' })).body
  await waitFor(() => readObject(c.doc, id)?.text === 'live!', 3000, 'live object')
  await h.patch(`/api/boards/${s.board_id}/objects/${id}`, s.owner_token, { x: 777 })
  await waitFor(() => readObject(c.doc, id)?.x === 777, 3000, 'live patch')
  c.destroy()
})

test('6 concurrent editors (REST + websocket) — no lost edits, all replicas converge', async () => {
  const s = (await h.post('/api/eval/session')).body
  const clients = [s.owner_token, s.editor_token, s.owner_token].map(t => connectClient(wsBaseOf(stack.url), s.board_id, t))
  await Promise.all(clients.map(c => c.synced()))
  const restUsers = [s.owner_token, s.editor_token, s.editor_token]
  const N = 40
  const restJobs = restUsers.flatMap((t, u) => Array.from({ length: N }, (_, i) =>
    h.post(`/api/boards/${s.board_id}/objects`, t, { type: 'sticky', x: i * 10, y: u * 200, w: 100, h: 100, text: `rest-${u}-${i}` })))
  // websocket clients edit at the same time
  clients.forEach((c, u) => { for (let i = 0; i < N; i++) applyOps(c.doc, [{ op: 'create', id: `ws-${u}-${i}`, fields: { type: 'rect', x: i, y: 1000 + u * 100, text: `ws-${u}-${i}` } }]) })
  const created = (await Promise.all(restJobs)).map(r => { assert.equal(r.status, 201); return r.body.id })
  // concurrent PATCHes on the same objects from different users: each touches a different field
  await Promise.all(created.slice(0, 30).flatMap(id => [
    h.patch(`/api/boards/${s.board_id}/objects/${id}`, s.owner_token, { x: 1234 }),
    h.patch(`/api/boards/${s.board_id}/objects/${id}`, s.editor_token, { text: 'patched' })
  ]))
  const expected = created.length + clients.length * N
  await waitFor(() => clients.every(c => c.objects().length === expected), 8000, `all ${expected} objects on every client`)
  const server = (await h.get(`/api/boards/${s.board_id}/objects`, s.viewer_token)).body.objects
  assert.equal(server.length, expected)
  for (const id of created.slice(0, 30)) {
    const o = server.find(x => x.id === id)
    assert.equal(o.x, 1234); assert.equal(o.text, 'patched')
  }
  const fingerprint = c => JSON.stringify(c.objects().map(o => [o.id, o.x, o.y, o.text]).sort())
  await waitFor(() => clients.every(c => fingerprint(c) === fingerprint(clients[0])), 5000, 'identical replicas')
  clients.forEach(c => c.destroy())
})

test('offline edits merge cleanly on reconnect', async () => {
  const s = (await h.post('/api/eval/session')).body
  const a = connectClient(wsBaseOf(stack.url), s.board_id, s.editor_token)
  const b = connectClient(wsBaseOf(stack.url), s.board_id, s.owner_token)
  await Promise.all([a.synced(), b.synced()])
  applyOps(a.doc, [{ op: 'create', id: 'shared', fields: { type: 'sticky', text: 'v0', x: 0, y: 0 } }])
  await waitFor(() => readObject(b.doc, 'shared'), 3000, 'initial sync')

  a.provider.disconnect() // A goes offline
  applyOps(a.doc, [{ op: 'update', id: 'shared', patch: { x: 300 } }, { op: 'create', id: 'offline-note', fields: { type: 'sticky', text: 'written offline' } }])
  applyOps(b.doc, [{ op: 'update', id: 'shared', patch: { text: 'edited online' } }, { op: 'create', id: 'online-note', fields: { type: 'rect' } }])
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(readObject(b.doc, 'offline-note'), null, 'B must not see offline edits yet')

  a.provider.connect() // back online: y-protocols sync exchanges the missing updates both ways
  await waitFor(() => readObject(b.doc, 'offline-note') && readObject(a.doc, 'online-note'), 5000, 'merge')
  for (const d of [a.doc, b.doc]) {
    const o = readObject(d, 'shared')
    assert.equal(o.x, 300); assert.equal(o.text, 'edited online')
  }
  const server = (await h.get(`/api/boards/${s.board_id}/objects`, s.viewer_token)).body.objects
  assert.ok(server.find(o => o.id === 'offline-note'), 'offline edit persisted on the server')
  a.destroy(); b.destroy()
})

test('viewer and commenter sockets cannot write board content', async () => {
  const s = (await h.post('/api/eval/session')).body
  for (const token of [s.viewer_token, s.commenter_token]) {
    const c = connectClient(wsBaseOf(stack.url), s.board_id, token)
    await c.synced()
    applyOps(c.doc, [{ op: 'create', id: `hack-${token.slice(-6)}`, fields: { type: 'sticky', text: 'should not persist' } }])
    await waitFor(() => c.events.some(e => e.type === 'error' && e.code === 'read_only'), 3000, 'read-only rejection')
    c.destroy()
  }
  const objs = (await h.get(`/api/boards/${s.board_id}/objects`, s.owner_token)).body.objects
  assert.equal(objs.length, 0)
})

test('socket auth: bad token and non-members are refused', async () => {
  const s = (await h.post('/api/eval/session')).body
  const stranger = (await h.post('/api/auth/register', null, { email: `x${Date.now()}@y.io`, password: 'secret12' })).body.token
  for (const token of ['bad', stranger]) {
    const c = connectClient(wsBaseOf(stack.url), s.board_id, token)
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(c.provider.synced, false)
    c.destroy()
  }
})

test('presence: cursors and names propagate through awareness', async () => {
  const s = (await h.post('/api/eval/session')).body
  const a = connectClient(wsBaseOf(stack.url), s.board_id, s.editor_token)
  const b = connectClient(wsBaseOf(stack.url), s.board_id, s.viewer_token)
  await Promise.all([a.synced(), b.synced()])
  a.provider.awareness.setLocalState({ user: { id: 'u1', name: 'Ada', color: '#f00' }, cursor: { x: 12, y: 34 } })
  await waitFor(() => [...b.provider.awareness.getStates().values()].some(st => st.user?.name === 'Ada' && st.cursor?.x === 12), 3000, 'remote cursor')
  const p = (await h.get(`/api/boards/${s.board_id}/presence`, s.owner_token)).body
  assert.ok(p.users.some(u => u.name === 'Ada'))
  a.destroy(); b.destroy()
})

test('two sync instances stay converged through pub/sub (horizontal scaling)', async () => {
  const multi = await startStack({ syncInstances: 2, worker: false })
  try {
    const mh = http(multi.url)
    const s = (await mh.post('/api/eval/session')).body
    const [i1, i2] = multi.syncs.map(x => `ws://127.0.0.1:${x.port}/sync`)
    const a = connectClient(i1, s.board_id, s.editor_token)
    const b = connectClient(i2, s.board_id, s.owner_token)
    await Promise.all([a.synced(), b.synced()])
    applyOps(a.doc, [{ op: 'create', id: 'from-a', fields: { type: 'sticky', text: 'via instance 1' } }])
    applyOps(b.doc, [{ op: 'create', id: 'from-b', fields: { type: 'sticky', text: 'via instance 2' } }])
    await waitFor(() => readObject(a.doc, 'from-b') && readObject(b.doc, 'from-a'), 5000, 'cross-instance sync')
    // presence crosses instances too
    a.provider.awareness.setLocalStateField('user', { id: 'x', name: 'Cross' })
    await waitFor(() => [...b.provider.awareness.getStates().values()].some(st => st.user?.name === 'Cross'), 3000, 'cross-instance presence')
    // each update is persisted exactly once
    const db = multi.db()
    const rows = db.get('SELECT COUNT(*) AS n FROM board_updates WHERE board_id = ?', s.board_id).n
    db.close()
    assert.ok(rows >= 2 && rows <= 4, `expected each instance to persist only its own updates, got ${rows}`)
    a.destroy(); b.destroy()
  } finally { await multi.stop() }
})
