// AI facilitator end to end (offline engine): async job with progress, result arrives as a single
// AI-tagged CRDT update to every connected client, and can be reverted for everyone.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { startStack, http, connectClient, waitFor, wsBaseOf } from './helpers.js'
import { readObject } from '@mirro/shared/board.js'
import { clusterFallback, diagramFallback, summaryFallback } from '../apps/worker/src/ai/fallback.js'
import { clusterOps, diagramOps } from '../apps/worker/src/ai/layout.js'

let stack, h, s
before(async () => { stack = await startStack({ worker: true }); h = http(stack.url); s = (await h.post('/api/eval/session')).body })
after(() => stack.stop())

async function runJob (kind, body, token = s.editor_token) {
  const r = await h.post(`/api/boards/${s.board_id}/ai/${kind}`, token, body)
  assert.equal(r.status, 202, JSON.stringify(r.body))
  let job
  await waitFor(async () => { job = (await h.get(`/api/ai/jobs/${r.body.jobId}`, token)).body.job; return job.status === 'done' || job.status === 'failed' }, 10000, `${kind} job`)
  assert.equal(job.status, 'done', job.error)
  return job
}

test('cluster: notes grouped into labelled frames, synced live as an AI update, revertable', async () => {
  const texts = ['Deploys are slow', 'Deploy pipeline is slow', 'CI tests flaky', 'Flaky CI tests again', 'Great team spirit', 'Team spirit is great', 'Too many meetings', 'Meetings run long']
  const ids = []
  for (const [i, text] of texts.entries()) ids.push((await h.post(`/api/boards/${s.board_id}/objects`, s.editor_token, { type: 'sticky', text, x: i * 200, y: 0, w: 180, h: 180 })).body.id)
  const watcher = connectClient(wsBaseOf(stack.url), s.board_id, s.viewer_token)
  await watcher.synced()
  const job = await runJob('cluster', { objectIds: ids })
  assert.ok(job.result.themes.length >= 2)
  assert.ok(watcher.events.some(e => e.type === 'ai-job' && e.job.status === 'running'), 'progress events are pushed')
  await waitFor(() => watcher.aiUpdates.length === 1, 3000, 'AI update over the socket')
  const frames = watcher.objects().filter(o => o.type === 'frame' && o.aiRun === job.id)
  assert.equal(frames.length, job.result.themes.length)
  for (const id of ids) assert.ok(readObject(watcher.doc, id).parent, 'every note is placed into a theme frame')
  // revert for everyone
  assert.equal((await h.post(`/api/boards/${s.board_id}/ai/runs/${job.id}/revert`, s.owner_token)).body.ok, true)
  await waitFor(() => watcher.objects().filter(o => o.type === 'frame').length === 0, 3000, 'frames removed')
  assert.equal(readObject(watcher.doc, ids[0]).x, 0)
  assert.equal(readObject(watcher.doc, ids[0]).parent, undefined)
  watcher.destroy()
})

test('text to diagram produces editable shapes and connectors', async () => {
  const job = await runJob('diagram', { prompt: 'Draw the architecture of a URL shortener', x: 5000, y: 5000 })
  const objs = (await h.get(`/api/boards/${s.board_id}/objects`, s.viewer_token)).body.objects.filter(o => o.aiRun === job.id)
  const shapes = objs.filter(o => o.type === 'rect' || o.type === 'ellipse')
  const conns = objs.filter(o => o.type === 'connector')
  assert.ok(shapes.length >= 5); assert.ok(conns.length >= 4)
  for (const c of conns) { assert.ok(objs.some(o => o.id === c.from)); assert.ok(objs.some(o => o.id === c.to)) }
  // it is ordinary content: editors can change it
  assert.equal((await h.patch(`/api/boards/${s.board_id}/objects/${shapes[0].id}`, s.editor_token, { text: 'renamed' })).status, 200)
})

test('summary with action items lands on the board', async () => {
  await h.post(`/api/boards/${s.board_id}/objects`, s.editor_token, { type: 'sticky', text: 'Action: automate the release checklist' })
  const job = await runJob('summarize', {})
  assert.ok(job.result.summary.length > 20)
  assert.ok(job.result.actionItems.length >= 1)
  const objs = (await h.get(`/api/boards/${s.board_id}/objects`, s.viewer_token)).body.objects.filter(o => o.aiRun === job.id)
  assert.ok(objs.some(o => o.type === 'frame' && /summary/i.test(o.text)))
  assert.equal(objs.filter(o => o.type === 'sticky').length, job.result.actionItems.length)
})

test('critique leaves AI review comments on shapes and notifies the requester', async () => {
  const job = await runJob('critique', {}, s.owner_token)
  assert.ok(job.result.comments >= 1)
  const comments = (await h.get(`/api/boards/${s.board_id}/comments`, s.viewer_token)).body.comments.filter(c => c.author_name === 'Mirro AI')
  assert.equal(comments.length, job.result.comments)
  assert.ok(comments.every(c => c.object_id))
  const n = (await h.get('/api/notifications', s.owner_token)).body.notifications
  assert.ok(n.some(x => x.kind === 'ai-review'))
})

test('AI jobs validate input and permissions', async () => {
  assert.equal((await h.post(`/api/boards/${s.board_id}/ai/cluster`, s.editor_token, { objectIds: [] })).status, 400)
  assert.equal((await h.post(`/api/boards/${s.board_id}/ai/diagram`, s.editor_token, { prompt: '' })).status, 400)
  assert.equal((await h.post(`/api/boards/${s.board_id}/ai/diagram`, s.viewer_token, { prompt: 'x' })).status, 403)
  assert.equal((await h.post(`/api/boards/${s.board_id}/ai/teleport`, s.editor_token, {})).status, 400)
})

test('offline engines are deterministic and well-formed', () => {
  const notes = ['slow deploys', 'deploys slow again', 'flaky tests', 'tests flaky', 'happy team', 'team happy'].map((text, i) => ({ id: `n${i}`, text, x: 0, y: 0, w: 180, h: 180 }))
  const c1 = clusterFallback(notes); const c2 = clusterFallback(notes)
  assert.deepEqual(c1, c2)
  assert.deepEqual(c1.clusters.flatMap(c => c.noteIds).sort(), notes.map(n => n.id).sort())
  const ops = clusterOps(notes, c1.clusters, { x: 0, y: 0 })
  assert.equal(ops.filter(o => o.op === 'update').length, notes.length)
  const g = diagramFallback('Client -> API -> DB: write\nAPI -> Cache')
  assert.equal(g.nodes.length, 4); assert.equal(g.edges.length, 3)
  assert.equal(diagramOps(g, { x: 0, y: 0 }, 't').filter(o => o.fields?.type === 'connector').length, 3)
  const sm = summaryFallback([{ type: 'sticky', text: 'We should fix onboarding' }, { type: 'frame', text: 'Ideas' }])
  assert.equal(sm.actionItems[0].text, 'We should fix onboarding')
})
