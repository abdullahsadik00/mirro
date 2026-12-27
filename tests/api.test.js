// API: auth, server-side role enforcement, share links, comments/mentions/notifications, versions.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startStack, http } from './helpers.js'

let stack, h, s
before(async () => {
  stack = await startStack({ worker: false })
  h = http(stack.url)
  s = (await h.post('/api/eval/session')).body
})
after(() => stack.stop())

test('eval session returns the exact contract', () => {
  assert.deepEqual(Object.keys(s).sort(), ['board_id', 'commenter_token', 'editor_token', 'owner_token', 'viewer_token'])
})

test('objects endpoint contract: POST returns id, GET lists fields, PATCH updates', async () => {
  const r = await h.post(`/api/boards/${s.board_id}/objects`, s.editor_token, { type: 'rect', x: 10, y: 20, w: 100, h: 50, text: 'box' })
  assert.equal(r.status, 201); assert.ok(r.body.id)
  const p = await h.patch(`/api/boards/${s.board_id}/objects/${r.body.id}`, s.owner_token, { x: 99, text: 'moved' })
  assert.equal(p.status, 200)
  const g = await h.get(`/api/boards/${s.board_id}/objects`, s.viewer_token)
  const o = g.body.objects.find(x => x.id === r.body.id)
  assert.equal(o.type, 'rect'); assert.equal(o.x, 99); assert.equal(o.y, 20); assert.equal(o.w, 100); assert.equal(o.h, 50); assert.equal(o.text, 'moved')
  assert.equal((await h.patch(`/api/boards/${s.board_id}/objects/nope`, s.editor_token, { x: 1 })).status, 404)
  assert.equal((await h.post(`/api/boards/${s.board_id}/objects`, s.editor_token, { type: 'hexagon' })).status, 400)
})

test('roles are enforced on the server', async () => {
  const b = `/api/boards/${s.board_id}`
  const create = t => h.post(`${b}/objects`, t, { type: 'sticky', text: 'x' })
  assert.equal((await create(s.viewer_token)).status, 403)
  assert.equal((await create(s.commenter_token)).status, 403)
  assert.equal((await create(s.editor_token)).status, 201)
  assert.equal((await create(s.owner_token)).status, 201)
  assert.equal((await create(undefined)).status, 401)
  assert.equal((await create('garbage.token.here')).status, 401)
  const id = (await create(s.editor_token)).body.id
  assert.equal((await h.patch(`${b}/objects/${id}`, s.viewer_token, { x: 1 })).status, 403)
  assert.equal((await h.patch(`${b}/objects/${id}`, s.commenter_token, { x: 1 })).status, 403)
  assert.equal((await h.del(`${b}/objects/${id}`, s.viewer_token)).status, 403)
  // comments: commenter yes, viewer no
  assert.equal((await h.post(`${b}/comments`, s.commenter_token, { body: 'hi' })).status, 201)
  assert.equal((await h.post(`${b}/comments`, s.viewer_token, { body: 'hi' })).status, 403)
  // management: owner only
  assert.equal((await h.post(`${b}/share-links`, s.editor_token, { role: 'viewer' })).status, 403)
  assert.equal((await h.del(b, s.editor_token)).status, 403)
  // AI: editors only
  assert.equal((await h.post(`${b}/ai/summarize`, s.commenter_token)).status, 403)
  // a stranger has no access at all
  const stranger = (await h.post('/api/auth/register', null, { email: 'stranger@x.io', password: 'secret12', name: 'Stranger' })).body.token
  assert.equal((await h.get(`${b}/objects`, stranger)).status, 403)
})

test('register, login, workspaces, boards and share links', async () => {
  const reg = await h.post('/api/auth/register', null, { email: 'ana@team.io', password: 'hunter22', name: 'Ana Lopez' })
  assert.equal(reg.status, 201)
  assert.equal((await h.post('/api/auth/register', null, { email: 'ana@team.io', password: 'hunter22' })).status, 409)
  assert.equal((await h.post('/api/auth/login', null, { email: 'ana@team.io', password: 'wrong' })).status, 401)
  const ana = (await h.post('/api/auth/login', null, { email: 'ana@team.io', password: 'hunter22' })).body.token
  const ws = (await h.get('/api/workspaces', ana)).body.workspaces[0]
  assert.equal(ws.role, 'owner')
  const board = (await h.post(`/api/workspaces/${ws.id}/boards`, ana, { name: 'Retro' })).body.id
  const link = (await h.post(`/api/boards/${board}/share-links`, ana, { role: 'commenter' })).body
  const bob = (await h.post('/api/auth/register', null, { email: 'bob@team.io', password: 'hunter22', name: 'Bob' })).body.token
  assert.equal((await h.get(`/api/boards/${board}`, bob)).status, 403)
  const acc = await h.post(`/api/share/${link.token}/accept`, bob)
  assert.equal(acc.body.role, 'commenter')
  assert.equal((await h.get(`/api/boards/${board}`, bob)).body.role, 'commenter')
  assert.equal((await h.post(`/api/boards/${board}/objects`, bob, { type: 'sticky' })).status, 403)
  // revoked links stop working
  await h.del(`/api/boards/${board}/share-links/${link.token}`, ana)
  assert.equal((await h.post(`/api/share/${link.token}/accept`, bob)).status, 404)
  // owner can promote via members endpoint
  await h.post(`/api/boards/${board}/members`, ana, { email: 'bob@team.io', role: 'editor' })
  assert.equal((await h.post(`/api/boards/${board}/objects`, bob, { type: 'sticky' })).status, 201)
})

test('comments with threads, @mentions and notifications', async () => {
  const b = `/api/boards/${s.board_id}`
  const owner = (await h.get('/api/me', s.owner_token)).body.user
  const editor = (await h.get('/api/me', s.editor_token)).body.user
  const obj = (await h.post(`${b}/objects`, s.editor_token, { type: 'sticky', text: 'Deploys are slow' })).body.id
  const handle = owner.name.replace(/\s+/g, '')
  const c = await h.post(`${b}/comments`, s.commenter_token, { objectId: obj, body: `@${handle} can you look at this?` })
  assert.equal(c.status, 201)
  assert.deepEqual(c.body.mentioned.map(m => m.id), [owner.id])
  const n = (await h.get('/api/notifications', s.owner_token)).body
  assert.equal(n.unread, 1)
  assert.equal(n.notifications[0].kind, 'mention')
  assert.equal(n.notifications[0].payload.objectId, obj)
  // reply notifies the thread author
  await h.post(`${b}/comments`, s.editor_token, { parentId: c.body.id, body: 'On it' })
  const cn = (await h.get('/api/notifications', s.commenter_token)).body
  assert.equal(cn.notifications[0].kind, 'reply')
  const list = (await h.get(`${b}/comments`, s.viewer_token)).body.comments
  const reply = list.find(x => x.parent_id === c.body.id)
  assert.equal(reply.object_id, obj); assert.equal(reply.author_id, editor.id)
  // resolve + mark read
  assert.equal((await h.patch(`${b}/comments/${c.body.id}`, s.editor_token, { resolved: true })).status, 200)
  await h.post('/api/notifications/read', s.owner_token, {})
  assert.equal((await h.get('/api/notifications', s.owner_token)).body.unread, 0)
})

test('version history: save, change, restore', async () => {
  const b = `/api/boards/${s.board_id}`
  const id = (await h.post(`${b}/objects`, s.editor_token, { type: 'text', text: 'original' })).body.id
  const v = await h.post(`${b}/versions`, s.editor_token, { label: 'checkpoint' })
  assert.equal(v.status, 201)
  await h.patch(`${b}/objects/${id}`, s.editor_token, { text: 'changed' })
  const extra = (await h.post(`${b}/objects`, s.editor_token, { type: 'sticky', text: 'added later' })).body.id
  assert.equal((await h.post(`${b}/versions/${v.body.id}/restore`, s.viewer_token)).status, 403)
  const r = await h.post(`${b}/versions/${v.body.id}/restore`, s.editor_token)
  assert.equal(r.status, 200)
  const objs = (await h.get(`${b}/objects`, s.viewer_token)).body.objects
  assert.equal(objs.find(o => o.id === id).text, 'original')
  assert.equal(objs.find(o => o.id === extra), undefined)
  const versions = (await h.get(`${b}/versions`, s.viewer_token)).body.versions
  assert.ok(versions.some(x => x.label === 'Before restore'), 'restore snapshots the current state first')
})

test('README test logins work with their roles, and only when eval hooks are on', async () => {
  const stack = await startStack({ worker: false })
  try {
    const h = http(stack.url)
    for (const [role, status] of [['owner', 201], ['editor', 201], ['commenter', 403], ['viewer', 403]]) {
      const { token } = (await h.post('/api/auth/login', null, { email: `${role}@demo.mirro.test`, password: 'mirro-demo' })).body
      const { workspaces, shared } = (await h.get('/api/workspaces', token)).body
      const boards = role === 'owner' ? (await h.get(`/api/workspaces/${workspaces[0].id}/boards`, token)).body.boards : shared
      assert.equal(boards[0].name, 'Product feedback')
      assert.equal((await h.get(`/api/boards/${boards[0].id}`, token)).body.role, role)
      assert.equal((await h.post(`/api/boards/${boards[0].id}/objects`, token, { type: 'sticky', x: 0, y: 0 })).status, status)
      if (role === 'viewer') assert.equal((await h.get(`/api/boards/${boards[0].id}/objects`, token)).body.objects.length, 8)
    }
  } finally { await stack.stop() }
  const off = await startStack({ worker: false, overrides: { evalHooks: false } })
  try {
    assert.equal((await http(off.url).post('/api/auth/login', null, { email: 'owner@demo.mirro.test', password: 'mirro-demo' })).status, 401)
    assert.equal((await http(off.url).post('/api/eval/session')).status, 404)
  } finally { await off.stop() }
})
