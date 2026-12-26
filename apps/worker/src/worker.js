// Async AI worker. Claims queued jobs from the ai_jobs table, reports progress (DB + a live event
// pushed to every browser on the board), computes the result with Claude (or the offline
// fallback), and lands it on the board through the sync service as ONE CRDT transaction tagged
// as an AI run. That makes the result:
//   * synced to everyone like any other edit,
//   * undoable with Ctrl+Z by everyone online (clients apply AI updates with an origin their
//     UndoManager tracks), and
//   * revertable later by anyone, even after a reload, via the aiRuns record in the doc.
import { openDb, uid } from '@mirro/shared/db.js'
import { boardBounds } from '@mirro/shared/board.js'
import { createSyncClient } from '@mirro/shared/syncClient.js'
import { clusterFallback, diagramFallback, summaryFallback, critiqueFallback } from './ai/fallback.js'
import { clusterOps, diagramOps, summaryOps } from './ai/layout.js'

const AI_BOT_ID = 'usr_mirro_ai'

function hasClaudeCredentials () {
  const e = process.env
  return !!(e.ANTHROPIC_API_KEY || e.ANTHROPIC_AUTH_TOKEN || e.ANTHROPIC_PROFILE || e.ANTHROPIC_FEDERATION_RULE_ID)
}

/**
 * Lay out at the requested spot (the requester's viewport centre) unless the result would cover
 * existing objects; then put it to the right of everything on the board.
 */
function placeFree (layout, input, objects, fallback) {
  if (!Number.isFinite(input.x) || !Number.isFinite(input.y)) return layout(fallback)
  const ops = layout({ x: input.x, y: input.y })
  const f = ops[0].fields
  const hits = objects.some(o => o.type !== 'connector' && o.x < f.x + f.w && o.x + o.w > f.x && o.y < f.y + f.h && o.y + o.h > f.y)
  return hits ? layout(fallback) : ops
}

export async function createWorker (config) {
  const db = config.db || openDb(config.dbPath)
  const sync = createSyncClient(config)
  db.run("INSERT OR IGNORE INTO users (id, email, name, is_bot, created_at) VALUES (?, 'ai@mirro.local', 'Mirro AI', 1, ?)", AI_BOT_ID, Date.now())

  const useClaude = config.aiMode === 'claude' || (config.aiMode === 'auto' && hasClaudeCredentials())
  let claude = null
  if (useClaude) {
    const { createClaude } = await import('./ai/claude.js')
    claude = createClaude({ model: config.aiModel })
  }
  const concurrency = config.workerConcurrency || 3
  const pollMs = config.workerPollMs || 400
  let running = 0
  let stopped = false
  let timer = null

  function jobView (j) {
    return { id: j.id, boardId: j.board_id, kind: j.kind, status: j.status, progress: j.progress, message: j.message, error: j.error, result: j.result ? JSON.parse(j.result) : null, createdAt: j.created_at, updatedAt: j.updated_at }
  }
  function update (job, fields) {
    const sets = Object.keys(fields).map(k => `${k} = ?`).join(', ')
    db.run(`UPDATE ai_jobs SET ${sets}, updated_at = ? WHERE id = ?`, ...Object.values(fields), Date.now(), job.id)
    const row = db.get('SELECT * FROM ai_jobs WHERE id = ?', job.id)
    sync.event(job.board_id, { type: 'ai-job', job: jobView(row) })
    return row
  }
  const progress = (job, p, message) => update(job, { progress: p, message })

  function claim () {
    return db.get(`UPDATE ai_jobs SET status = 'running', progress = 0.05, message = 'Starting', updated_at = ?
      WHERE id = (SELECT id FROM ai_jobs WHERE status = 'queued' ORDER BY created_at LIMIT 1) AND status = 'queued' RETURNING *`, Date.now())
  }

  /** Run with Claude when configured; fall back to the deterministic engine on any failure. */
  async function engine (job, name, claudeFn, fallbackFn) {
    if (claude) {
      try {
        progress(job, 0.3, 'Asking Claude…')
        return { out: await claudeFn(), engine: 'claude' }
      } catch (e) {
        console.error(`[worker] Claude ${name} failed, using fallback:`, e.message)
        progress(job, 0.5, 'Claude unavailable, using built-in engine…')
      }
    } else {
      progress(job, 0.3, 'Analysing…')
    }
    return { out: fallbackFn(), engine: 'fallback' }
  }

  async function run (job) {
    const input = JSON.parse(job.input || '{}')
    progress(job, 0.1, 'Reading board')
    const { objects } = await sync.objects(job.board_id)
    const bounds = boardBounds(objects)
    const rightOfBoard = { x: bounds.x + bounds.w + 200, y: bounds.y }
    const aiRun = { id: job.id, kind: job.kind }
    let ops = []
    let result = {}

    if (job.kind === 'cluster') {
      const ids = new Set(input.objectIds || [])
      const notes = objects.filter(o => ids.has(o.id) && (o.type === 'sticky' || o.type === 'text') && o.text?.trim())
      if (notes.length < 2) throw new Error('Select at least 2 sticky notes with text')
      const { out, engine: eng } = await engine(job, 'cluster', () => claude.cluster(notes), () => clusterFallback(notes))
      const anchor = { x: Math.min(...notes.map(n => n.x)), y: Math.min(...notes.map(n => n.y)) }
      ops = clusterOps(notes, out.clusters, anchor)
      aiRun.label = `Clustered ${notes.length} notes into ${out.clusters.length} themes`
      result = { engine: eng, themes: out.clusters.map(c => ({ label: c.label, count: c.noteIds.length })) }
    } else if (job.kind === 'diagram') {
      const prompt = String(input.prompt).slice(0, 2000)
      const { out, engine: eng } = await engine(job, 'diagram', () => claude.diagram(prompt), () => diagramFallback(prompt))
      ops = placeFree(origin => diagramOps(out, origin, out.title || prompt.slice(0, 60)), input, objects, rightOfBoard)
      aiRun.label = `Diagram: ${out.title || prompt.slice(0, 40)}`
      result = { engine: eng, title: out.title, nodes: out.nodes.length, edges: out.edges.length }
    } else if (job.kind === 'summarize') {
      const content = objects.filter(o => o.text?.trim() || o.type === 'connector')
      if (!content.length) throw new Error('The board is empty — nothing to summarise')
      const { out, engine: eng } = await engine(job, 'summarize', () => claude.summarize(content), () => summaryFallback(objects))
      out.actionItems = (out.actionItems || []).map(a => ({ text: a.text, owner: a.owner || '' }))
      ops = placeFree(origin => summaryOps(out, origin), input, objects, rightOfBoard)
      aiRun.label = 'Board summary'
      result = { engine: eng, summary: out.summary, actionItems: out.actionItems }
    } else if (job.kind === 'critique') {
      const content = objects.filter(o => o.text?.trim() || o.type === 'connector')
      if (!content.length) throw new Error('The board is empty — nothing to review')
      const { out, engine: eng } = await engine(job, 'critique', () => claude.critique(content), () => critiqueFallback(objects))
      progress(job, 0.8, 'Writing review comments')
      const valid = new Set(objects.map(o => o.id))
      const comments = out.comments.filter(c => valid.has(c.objectId))
      const now = Date.now()
      comments.forEach((c, i) => {
        db.run('INSERT INTO comments (id, board_id, object_id, parent_id, author_id, body, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?)',
          uid('cmt'), job.board_id, c.objectId, AI_BOT_ID, `🤖 ${c.comment}`, now + i)
      })
      if (job.created_by) {
        const board = db.get('SELECT name FROM boards WHERE id = ?', job.board_id)
        db.run('INSERT INTO notifications (id, user_id, board_id, kind, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)', uid('ntf'), job.created_by, job.board_id, 'ai-review',
          JSON.stringify({ boardId: job.board_id, boardName: board?.name, from: 'Mirro AI', excerpt: `${comments.length} design review comments` }), now)
        sync.event(job.board_id, { type: 'notification', kind: 'ai-review' }, [job.created_by])
      }
      sync.event(job.board_id, { type: 'comments-changed' })
      result = { engine: eng, comments: comments.length }
    } else {
      throw new Error(`unknown job kind ${job.kind}`)
    }

    if (ops.length) {
      progress(job, 0.85, 'Placing on canvas')
      await sync.ops(job.board_id, ops, { by: job.created_by, ai: aiRun })
      result.runId = aiRun.id
      result.label = aiRun.label
    }
    update(job, { status: 'done', progress: 1, message: 'Done', result: JSON.stringify(result) })
  }

  async function tick () {
    if (stopped) return
    try {
      while (running < concurrency) {
        const job = claim()
        if (!job) break
        sync.event(job.board_id, { type: 'ai-job', job: jobView(job) })
        running++
        run(job)
          .catch(e => {
            console.error('[worker] job failed', job.id, e.message)
            update(job, { status: 'failed', message: 'Failed', error: e.message.slice(0, 500) })
          })
          .finally(() => { running--; setImmediate(tick) })
      }
    } catch (e) { console.error('[worker] poll error', e.message) }
    if (!stopped) { clearTimeout(timer); timer = setTimeout(tick, pollMs) }
  }

  // Jobs left 'running' by a crashed worker are re-queued on start.
  db.run("UPDATE ai_jobs SET status = 'queued', message = 'Requeued after restart' WHERE status = 'running' AND updated_at < ?", Date.now() - 60_000)

  return {
    mode: claude ? 'claude' : 'fallback',
    start () { tick(); return this },
    async stop () {
      stopped = true
      clearTimeout(timer)
      while (running > 0) await new Promise(resolve => setTimeout(resolve, 50))
      if (!config.db) db.close()
    }
  }
}
