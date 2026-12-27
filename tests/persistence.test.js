// Persistence: survives restarts, compaction folds updates into a snapshot without losing data,
// and a 2,000-object board loads well under 2 seconds.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { startStack, http, connectClient, waitFor, wsBaseOf } from './helpers.js'
import { BoardStore } from '../apps/sync/src/persistence.js'
import { openDb } from '@mirro/shared/db.js'
import { readObjects } from '@mirro/shared/board.js'

test('board survives a full restart of every service', async () => {
  const first = await startStack({ worker: false })
  const h1 = http(first.url)
  const s = (await h1.post('/api/eval/session')).body
  for (let i = 0; i < 25; i++) await h1.post(`/api/boards/${s.board_id}/objects`, s.editor_token, { type: 'sticky', text: `n${i}`, x: i })
  await first.stop()
  const second = await startStack({ worker: false, dbFile: first.dbPath })
  try {
    const objs = (await http(second.url).get(`/api/boards/${s.board_id}/objects`, s.viewer_token)).body.objects
    assert.equal(objs.length, 25)
  } finally { await second.stop() }
})

test('compaction: snapshot + incremental updates, nothing lost, rows folded', async () => {
  const stack = await startStack({ worker: false, overrides: { compactEvery: 1e9 } })
  try {
    const h = http(stack.url)
    const s = (await h.post('/api/eval/session')).body
    const ids = []
    for (let i = 0; i < 60; i++) ids.push((await h.post(`/api/boards/${s.board_id}/objects`, s.editor_token, { type: 'rect', x: i })).body.id)
    for (const id of ids.slice(0, 20)) await h.patch(`/api/boards/${s.board_id}/objects/${id}`, s.editor_token, { text: 'edited' })
    const db = openDb(stack.dbPath)
    const store = new BoardStore(db)
    const before = store.loadState(s.board_id)
    assert.equal(store.pendingCount(s.board_id), 80)
    const folded = store.compact(s.board_id)
    assert.equal(folded, 80)
    assert.equal(store.pendingCount(s.board_id), 0)
    const snap = db.get('SELECT upto_id FROM board_snapshots WHERE board_id = ?', s.board_id)
    assert.ok(snap.upto_id > 0)
    // more edits after compaction land as incremental rows on top of the snapshot
    await h.patch(`/api/boards/${s.board_id}/objects/${ids[59]}`, s.editor_token, { text: 'after compaction' })
    assert.equal(store.pendingCount(s.board_id), 1)
    const after = store.loadState(s.board_id)
    const d1 = new Y.Doc(); Y.applyUpdate(d1, before.update)
    const d2 = new Y.Doc(); Y.applyUpdate(d2, after.update)
    const strip = d => readObjects(d).map(o => ({ ...o, text: o.id === ids[59] ? '' : o.text }))
    assert.deepEqual(strip(d2), strip(d1))
    assert.equal(readObjects(d2).find(o => o.id === ids[59]).text, 'after compaction')
    db.close()
  } finally { await stack.stop() }
})

test('automatic compaction kicks in after N updates', async () => {
  const stack = await startStack({ worker: false, overrides: { compactEvery: 25 } })
  try {
    const h = http(stack.url)
    const s = (await h.post('/api/eval/session')).body
    for (let i = 0; i < 60; i++) await h.post(`/api/boards/${s.board_id}/objects`, s.editor_token, { type: 'sticky', x: i })
    const db = openDb(stack.dbPath)
    const pending = new BoardStore(db).pendingCount(s.board_id)
    db.close()
    assert.ok(pending < 25, `expected compaction, ${pending} updates pending`)
    assert.equal((await h.get(`/api/boards/${s.board_id}/objects`, s.viewer_token)).body.objects.length, 60)
  } finally { await stack.stop() }
})

test('2,000-object board loads in under 2 seconds (cold server + client sync)', async () => {
  const stack = await startStack({ worker: false })
  const h = http(stack.url)
  const s = (await h.post('/api/eval/session')).body
  const objects = Array.from({ length: 2000 }, (_, i) => ({ type: i % 7 === 0 ? 'rect' : 'sticky', x: (i % 50) * 210, y: Math.floor(i / 50) * 210, w: 180, h: 180, text: `Note number ${i} with some realistic text on it` }))
  for (let i = 0; i < 2000; i += 500) assert.equal((await h.post(`/api/boards/${s.board_id}/objects/batch`, s.editor_token, { objects: objects.slice(i, i + 500) })).status, 201)
  await stack.stop()
  // cold start: nothing in memory, board must be read from snapshot+updates
  const cold = await startStack({ worker: false, dbFile: stack.dbPath })
  try {
    const t0 = performance.now()
    const r = await http(cold.url).get(`/api/boards/${s.board_id}/objects`, s.viewer_token)
    const restMs = performance.now() - t0
    assert.equal(r.body.objects.length, 2000)
    const t1 = performance.now()
    const c = connectClient(wsBaseOf(cold.url), s.board_id, s.viewer_token)
    await c.synced()
    await waitFor(() => c.objects().length === 2000, 2000, 'client has 2000 objects')
    const clientMs = performance.now() - t1
    c.destroy()
    console.log(`  cold REST load ${restMs.toFixed(0)}ms, client sync ${clientMs.toFixed(0)}ms`)
    assert.ok(restMs < 2000, `REST load took ${restMs}ms`)
    assert.ok(clientMs < 2000, `client sync took ${clientMs}ms`)
  } finally { await cold.stop() }
})

test('board state over HTTP matches the live document, is compressed, and is access-checked', async () => {
  const stack = await startStack({ worker: false })
  try {
    const h = http(stack.url)
    const s = (await h.post('/api/eval/session')).body
    const other = (await h.post('/api/eval/session')).body
    await h.post(`/api/boards/${s.board_id}/objects/batch`, s.editor_token, { objects: Array.from({ length: 200 }, (_, i) => ({ type: 'sticky', x: i, y: 0, w: 100, h: 100, text: `note ${i}` })) })
    const get = token => fetch(`${stack.url}/api/boards/${s.board_id}/state`, { headers: { authorization: `Bearer ${token}` } })
    const r = await get(s.viewer_token)
    assert.equal(r.headers.get('content-encoding'), 'gzip')
    // Preloaded state followed by a websocket sync must not duplicate or lose anything.
    const c = connectClient(wsBaseOf(stack.url), s.board_id, s.viewer_token, { connect: false })
    Y.applyUpdate(c.doc, new Uint8Array(await r.arrayBuffer()), c.provider)
    assert.equal(c.objects().length, 200)
    await h.post(`/api/boards/${s.board_id}/objects`, s.editor_token, { type: 'sticky', x: 1, text: 'later' })
    c.provider.connect()
    await waitFor(() => c.objects().length === 201, 5000, 'later edit')
    c.destroy()
    assert.equal((await get(other.owner_token)).status, 403)
  } finally { await stack.stop() }
})
