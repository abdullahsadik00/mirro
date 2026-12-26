// Unit tests for the shared board model: conflict resolution, AI-run revert, version restore.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as Y from 'yjs'
import { applyOps, readObjects, readObject, revertAiRun, restoreFromState, sanitizeFields, ValidationError, objectsMap } from '@mirro/shared/board.js'

const sync = (a, b) => {
  Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)))
  Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)))
}

test('concurrent edits to different fields of one object both survive', () => {
  const a = new Y.Doc(); const b = new Y.Doc()
  applyOps(a, [{ op: 'create', id: 's1', fields: { type: 'sticky', x: 0, y: 0, text: 'hello' } }])
  sync(a, b)
  applyOps(a, [{ op: 'update', id: 's1', patch: { x: 500, y: 300 } }]) // A moves it
  applyOps(b, [{ op: 'update', id: 's1', patch: { text: 'edited by B' } }]) // B retypes it (concurrently)
  sync(a, b)
  for (const d of [a, b]) assert.deepEqual({ ...readObject(d, 's1'), z: 0 }, { ...readObject(a, 's1'), z: 0 })
  const o = readObject(a, 's1')
  assert.equal(o.x, 500); assert.equal(o.y, 300); assert.equal(o.text, 'edited by B')
})

test('concurrent writes to the same field converge to one deterministic winner', () => {
  const a = new Y.Doc(); const b = new Y.Doc(); const c = new Y.Doc()
  applyOps(a, [{ op: 'create', id: 's1', fields: { type: 'sticky', text: 'v0' } }])
  sync(a, b); sync(a, c)
  applyOps(a, [{ op: 'update', id: 's1', patch: { color: 'red' } }])
  applyOps(b, [{ op: 'update', id: 's1', patch: { color: 'blue' } }])
  applyOps(c, [{ op: 'update', id: 's1', patch: { color: 'green' } }])
  sync(a, b); sync(b, c); sync(a, c)
  const colors = [a, b, c].map(d => readObject(d, 's1').color)
  assert.equal(new Set(colors).size, 1, `replicas diverged: ${colors}`)
})

test('delete vs concurrent edit: delete wins, no ghost object', () => {
  const a = new Y.Doc(); const b = new Y.Doc()
  applyOps(a, [{ op: 'create', id: 's1', fields: { type: 'rect' } }])
  sync(a, b)
  applyOps(a, [{ op: 'delete', id: 's1' }])
  applyOps(b, [{ op: 'update', id: 's1', patch: { x: 99 } }])
  sync(a, b)
  assert.equal(readObject(a, 's1'), null); assert.equal(readObject(b, 's1'), null)
})

test('deleting a shape removes connectors attached to it', () => {
  const d = new Y.Doc()
  applyOps(d, [
    { op: 'create', id: 'a', fields: { type: 'rect' } }, { op: 'create', id: 'b', fields: { type: 'rect' } },
    { op: 'create', id: 'c', fields: { type: 'connector', from: 'a', to: 'b' } }
  ])
  applyOps(d, [{ op: 'delete', id: 'a' }])
  assert.deepEqual(readObjects(d).map(o => o.id).sort(), ['b'])
})

test('an AI run is one transaction and can be reverted by anyone, even on another replica', () => {
  const a = new Y.Doc(); const b = new Y.Doc()
  applyOps(a, [{ op: 'create', id: 'n1', fields: { type: 'sticky', x: 10, y: 10, text: 'x' } }])
  sync(a, b)
  let updates = 0
  a.on('update', () => updates++)
  applyOps(a, [
    { op: 'create', id: 'f1', fields: { type: 'frame', text: 'Theme' } },
    { op: 'update', id: 'n1', patch: { x: 400, y: 400, parent: 'f1' } }
  ], { aiRun: { id: 'job1', kind: 'cluster' } })
  assert.equal(updates, 1, 'AI result must be a single CRDT update')
  sync(a, b)
  assert.ok(revertAiRun(b, 'job1')) // reverted on a *different* replica
  sync(a, b)
  for (const d of [a, b]) {
    assert.equal(readObject(d, 'f1'), null)
    const n = readObject(d, 'n1')
    assert.equal(n.x, 10); assert.equal(n.y, 10); assert.equal(n.parent, undefined)
  }
  assert.equal(revertAiRun(a, 'job1'), false, 'second revert is a no-op')
})

test('AI edits are undoable through Y.UndoManager when applied with a tracked origin', () => {
  const server = new Y.Doc(); const client = new Y.Doc()
  const AI = { ai: true }
  const um = new Y.UndoManager(objectsMap(client), { trackedOrigins: new Set([AI]) })
  applyOps(server, [{ op: 'create', id: 'd1', fields: { type: 'rect', text: 'API' } }], { aiRun: { id: 'j', kind: 'diagram' } })
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server), AI)
  assert.ok(readObject(client, 'd1'))
  um.undo()
  assert.equal(readObject(client, 'd1'), null)
  // the undo is itself a normal forward update that reaches the server
  Y.applyUpdate(server, Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)))
  assert.equal(readObject(server, 'd1'), null)
})

test('restore is a forward edit that reproduces the version exactly', () => {
  const d = new Y.Doc()
  applyOps(d, [{ op: 'create', id: 'a', fields: { type: 'sticky', text: 'v1', x: 1 } }, { op: 'create', id: 'b', fields: { type: 'rect' } }])
  const version = Y.encodeStateAsUpdate(d)
  const before = readObjects(d)
  applyOps(d, [{ op: 'update', id: 'a', patch: { text: 'v2', x: 50 } }, { op: 'delete', id: 'b' }, { op: 'create', id: 'c', fields: { type: 'ellipse' } }])
  const peer = new Y.Doc(); Y.applyUpdate(peer, Y.encodeStateAsUpdate(d))
  restoreFromState(d, version)
  assert.deepEqual(readObjects(d), before)
  sync(d, peer)
  assert.deepEqual(readObjects(peer), before, 'peers receive the restore as a normal update')
})

test('input validation', () => {
  assert.throws(() => sanitizeFields({ type: 'triangle' }), ValidationError)
  assert.throws(() => sanitizeFields({ type: 'sticky', x: 'abc' }), ValidationError)
  assert.deepEqual(sanitizeFields({ type: 'sticky', x: '5', evil: 1 }), { type: 'sticky', x: 5 })
  assert.deepEqual(sanitizeFields({ text: 'hi' }, { partial: true }), { text: 'hi' })
})
