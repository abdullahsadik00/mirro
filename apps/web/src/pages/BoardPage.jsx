import React, { useCallback, useEffect, useRef, useState } from 'react'
import { api, getAuth, setAuth, navigate } from '../api.js'
import { BoardSession } from '../board/session.js'
import { CanvasController } from '../board/controller.js'
import { FONT } from '../board/render.js'
import { exportBoard, templateOps } from '../board/exporters.js'
import { CommentsPanel, AIPanel, HistoryPanel, SharePanel, NotificationsMenu, Menu, usePresence } from '../board/Panels.jsx'
import { newId } from '@mirro/shared/board.js'

const TOOLS = [
  ['select', '↖', 'Select (V)'], ['hand', '✋', 'Pan (H / Space)'], ['sticky', '🗒', 'Sticky note (N)'], ['rect', '▭', 'Rectangle (R)'],
  ['ellipse', '◯', 'Ellipse (O)'], ['text', 'T', 'Text (T)'], ['connector', '↗', 'Connector (C) — drag from a shape to another'], ['frame', '⬚', 'Frame (F)']
]
const STICKY_COLORS = ['#fff176', '#ffcc80', '#a5d6a7', '#90caf9', '#f48fb1', '#ce93d8', '#ffffff']
const SHAPE_COLORS = ['#e3f2fd', '#e8f5e9', '#fff3e0', '#fce4ec', '#ede9fe', '#f1f5f9', '#ffffff']

/** Opening /b/:id?token=… (as the eval harness does) signs in with that token. */
async function ensureAuthFromUrl () {
  const params = new URLSearchParams(location.search)
  const token = params.get('token')
  if (!token) return getAuth()
  const { user } = await api('/me', { token })
  const auth = { token, user }
  setAuth(auth)
  params.delete('token')
  history.replaceState({}, '', location.pathname + (params.toString() ? `?${params}` : ''))
  return auth
}

/** The board as a Yjs update; null if it can't be fetched (the websocket sync covers that case). */
const fetchState = (boardId, token) => fetch(`/api/boards/${boardId}/state`, { headers: { authorization: `Bearer ${token}` } })
  .then(async r => r.ok ? new Uint8Array(await r.arrayBuffer()) : null).catch(() => null)

export default function BoardPage ({ boardId }) {
  const [auth, setAuthState] = useState(null)
  const [board, setBoard] = useState(null)
  const [error, setError] = useState('')
  const [session, setSession] = useState(null)

  useEffect(() => {
    let s
    ensureAuthFromUrl().then(async a => {
      setAuthState(a)
      const preload = fetchState(boardId, a?.token)
      const info = await api(`/boards/${boardId}`)
      setBoard(info)
      s = new BoardSession({ boardId, token: a.token, user: a.user, preload })
      window.__mirro = s // handy for debugging / e2e checks
      setSession(s)
    }).catch(e => setError(e.status === 403 ? 'You do not have access to this board.' : e.message))
    return () => s?.destroy()
  }, [boardId])

  if (error) return <div className='center-msg'><p>{error}</p><button onClick={() => navigate('/')}>Back to boards</button></div>
  if (!session || !board) return <div className='center-msg'><p className='muted'>Loading board…</p></div>
  return <Board session={session} board={board} setBoard={setBoard} auth={auth} />
}

function Board ({ session, board, setBoard, auth }) {
  const boardId = board.board.id
  const canvasRef = useRef()
  const ctrlRef = useRef()
  const [, setTick] = useState(0)
  const [tool, setTool] = useState('select')
  const [selection, setSelection] = useState(new Set())
  const [editing, setEditing] = useState(null)
  const [panel, setPanel] = useState(null)
  const [commentObject, setCommentObject] = useState(null)
  const [comments, setComments] = useState([])
  const [jobs, setJobs] = useState([])
  const [runs, setRuns] = useState([])
  const [notifs, setNotifs] = useState([])
  const [toast, setToast] = useState(null)
  const [historyKey, setHistoryKey] = useState(0)
  const [zoom, setZoom] = useState(1)
  const [stickyColor, setStickyColor] = useState(STICKY_COLORS[0])
  const [listening, setListening] = useState(false)
  const presence = usePresence(session)
  const role = session.role || board.role
  const canEdit = role === 'editor' || role === 'owner'
  const canComment = canEdit || role === 'commenter'

  const flash = useCallback((msg, kind = 'info') => { setToast({ msg, kind }); clearTimeout(flash.t); flash.t = setTimeout(() => setToast(null), 3500) }, [])

  // ---- re-render on session changes (throttled to animation frames)
  useEffect(() => {
    let scheduled = false
    return session.subscribe(() => {
      if (scheduled) return
      scheduled = true
      requestAnimationFrame(() => { scheduled = false; setTick(t => t + 1); setRuns(session.aiRuns()) })
    })
  }, [session])

  // ---- canvas controller
  useEffect(() => {
    const c = new CanvasController(canvasRef.current, session, {
      onSelection: sel => setSelection(new Set(sel)),
      onTool: t => setTool(t),
      onEditText: id => setEditing(id),
      onOpenComments: id => { setCommentObject(id); setPanel('comments') },
      onCamera: cam => setZoom(cam.zoom)
    })
    ctrlRef.current = c
    window.__mirroCanvas = c
    setZoom(c.cam.zoom)
    // first visit: fit the board once it has loaded
    if (!localStorage.getItem(`mirro.cam.${boardId}`)) {
      const once = session.subscribe(() => { if (session.synced && session.sorted.length) { c.fit(); once() } })
    }
    return () => c.destroy()
  }, [session])
  useEffect(() => { if (ctrlRef.current) ctrlRef.current.stickyColor = stickyColor }, [stickyColor])

  // ---- comments, jobs, notifications
  const loadComments = useCallback(() => api(`/boards/${boardId}/comments`).then(r => setComments(r.comments)).catch(() => {}), [boardId])
  const loadNotifs = useCallback(() => api('/notifications').then(r => setNotifs(r.notifications)).catch(() => {}), [])
  useEffect(() => {
    loadComments(); loadNotifs()
    api(`/boards/${boardId}/ai/jobs`).then(r => setJobs(r.jobs)).catch(() => {})
    const poll = setInterval(loadNotifs, 30000)
    return () => clearInterval(poll)
  }, [boardId])
  useEffect(() => {
    const counts = new Map()
    for (const c of comments) if (c.object_id && !c.resolved) counts.set(c.object_id, (counts.get(c.object_id) || 0) + 1)
    if (ctrlRef.current) { ctrlRef.current.commentCounts = counts; ctrlRef.current.dirty = true }
  }, [comments])
  useEffect(() => session.onEvent(ev => {
    if (ev.type === 'comments-changed') loadComments()
    else if (ev.type === 'notification') { loadNotifs(); flash(ev.kind === 'mention' ? `🔔 ${ev.payload?.from} mentioned you` : ev.kind === 'ai-review' ? '🤖 AI design review is in' : '🔔 New reply') }
    else if (ev.type === 'ai-job') {
      setJobs(js => [ev.job, ...js.filter(j => j.id !== ev.job.id)].sort((a, b) => b.createdAt - a.createdAt))
      if (ev.job.status === 'done') flash(`✨ AI ${ev.job.kind} done${ev.job.result?.label ? `: ${ev.job.result.label}` : ''} — Ctrl+Z to undo`, 'ok')
      if (ev.job.status === 'failed') flash(`AI ${ev.job.kind} failed: ${ev.job.error}`, 'error')
    } else if (ev.type === 'restored') { flash('Board restored from history'); setHistoryKey(k => k + 1) }
    else if (ev.type === 'board-renamed') setBoard(b => ({ ...b, board: { ...b.board, name: ev.name } }))
    else if (ev.type === 'members-changed') api(`/boards/${boardId}`).then(setBoard)
    else if (ev.type === 'error' && ev.code === 'read_only') flash('Read-only: your role cannot edit this board', 'error')
  }), [session, boardId])

  // ---- actions
  const ctrl = () => ctrlRef.current
  const sel = [...selection].map(id => session.cache.get(id)).filter(Boolean)
  async function runAI (kind, body = {}) {
    const center = ctrl().viewportCenter()
    const extra = kind === 'diagram' || kind === 'summarize' ? { x: Math.round(center.x - 300), y: Math.round(center.y - 200) } : {}
    const r = await api(`/boards/${boardId}/ai/${kind}`, { method: 'POST', body: { ...extra, ...body } })
    setJobs(js => [r.job, ...js.filter(j => j.id !== r.job.id)])
    flash(`AI ${kind} started…`)
  }
  function applyTemplate (kind) {
    const c = ctrl().viewportCenter()
    const ops = templateOps(kind, { x: Math.round(c.x - 600), y: Math.round(c.y - 300) })
    const results = session.ops(ops)
    const ids = new Set(results.map(r => r.id))
    setTimeout(() => ctrl().fit(session.sorted.filter(o => ids.has(o.id))), 50)
  }
  async function doExport (format, onlySelection) {
    try {
      const objs = onlySelection && sel.length ? sel : session.sorted
      await exportBoard(format, objs, session.cache, board.board.name)
    } catch (e) { flash(e.message, 'error') }
  }
  function setColor (color) {
    session.transact(() => { for (const o of sel) { const m = session.objects.get(o.id); if (o.type === 'frame' || o.type === 'connector') m.set(o.type === 'frame' ? 'stroke' : 'color', color === '#ffffff' ? '#94a3b8' : color); else m.set('color', color) } })
  }
  function reorder (front) {
    const zs = session.sorted.map(o => o.z ?? 0)
    let z = front ? Math.max(...zs) : Math.min(...zs)
    session.transact(() => { for (const o of sel) session.objects.get(o.id)?.set('z', front ? ++z : --z) })
  }
  async function rename () {
    const name = prompt('Board name', board.board.name)
    if (!name) return
    await api(`/boards/${boardId}`, { method: 'PATCH', body: { name } })
    setBoard(b => ({ ...b, board: { ...b.board, name } }))
  }
  function voiceSticky () {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!SR) return flash('Voice input is not supported in this browser (try Chrome or Edge)', 'error')
    const rec = new SR()
    rec.lang = navigator.language || 'en-US'
    rec.interimResults = false
    rec.continuous = true
    let n = 0
    rec.onresult = e => {
      for (let i = e.resultIndex; i < e.results.length; i++) {
        if (!e.results[i].isFinal) continue
        const text = e.results[i][0].transcript.trim()
        if (!text) continue
        const c = ctrl().viewportCenter()
        session.ops([{ op: 'create', id: newId('o'), fields: { type: 'sticky', x: Math.round(c.x - 90 + (n % 4) * 200 - 300), y: Math.round(c.y - 90 + Math.floor(n / 4) * 200), w: 180, h: 180, text, color: stickyColor, z: session.maxZ() + 1 } }])
        n++
      }
    }
    rec.onend = () => setListening(false)
    rec.onerror = e => { flash(`Voice: ${e.error}`, 'error'); setListening(false) }
    rec.start(); setListening(rec)
    flash('Listening… each sentence becomes a sticky note. Click 🎙 again to stop.')
  }
  function focusRun (r) {
    const objs = session.sorted.filter(o => o.aiRun === r.id || Object.keys(r.before || {}).includes(o.id))
    if (objs.length) { ctrl().fit(objs); ctrl().select(objs.map(o => o.id)) }
  }
  async function openNotification (n) {
    await api('/notifications/read', { method: 'POST', body: { ids: [n.id] } }); loadNotifs()
    if (n.board_id !== boardId) return navigate(`/b/${n.board_id}`)
    setPanel('comments')
    if (n.payload.objectId) { setCommentObject(n.payload.objectId); ctrl().focusObject(n.payload.objectId) }
  }

  const statusLabel = session.status === 'connected' ? (session.synced ? 'Live' : 'Syncing…') : navigator.onLine ? 'Reconnecting… (edits saved locally)' : 'Offline — edits saved locally'
  const stats = ctrlRef.current?.stats

  return (
    <div className='board-page'>
      <header className='topbar'>
        <a className='brand' href='/' onClick={e => { e.preventDefault(); navigate('/') }}><span className='logo' />Mirro</a>
        <span className='board-name' onDoubleClick={canEdit ? rename : undefined} title={canEdit ? 'Double-click to rename' : ''}>{board.board.name}</span>
        <span className={'status ' + (session.status === 'connected' ? 'on' : 'off')}>● {statusLabel}</span>
        <span className='badge role'>{role}</span>
        <div className='spacer' />
        <div className='avatars'>
          {presence.slice(0, 8).map(u => <span key={u.id} className='avatar' style={{ background: u.color }} title={u.name + (u.me ? ' (you)' : '')}>{u.name.slice(0, 1).toUpperCase()}</span>)}
          {presence.length > 8 && <span className='avatar more'>+{presence.length - 8}</span>}
        </div>
        <Menu label='Templates' disabled={!canEdit} items={[{ label: 'Retrospective', onClick: () => applyTemplate('retro') }, { label: 'User journey map', onClick: () => applyTemplate('journey') }, { label: 'Brainstorm', onClick: () => applyTemplate('brainstorm') }]} />
        <Menu label='Export' items={[
          { label: 'PNG', onClick: () => doExport('png') }, { label: 'SVG', onClick: () => doExport('svg') }, { label: 'PDF', onClick: () => doExport('pdf') },
          ...(sel.length ? [{ label: 'Selection as PNG', onClick: () => doExport('png', true) }] : [])
        ]} />
        <NotificationsMenu items={notifs} onOpen={openNotification} onReadAll={() => api('/notifications/read', { method: 'POST', body: {} }).then(loadNotifs)} />
        {[['comments', '💬 Comments'], ['ai', '✨ AI'], ['history', '🕘 History'], ['share', '👥 Share']].map(([k, l]) => (
          <button key={k} className={panel === k ? 'active' : ''} onClick={() => setPanel(panel === k ? null : k)}>{l}</button>
        ))}
      </header>

      <div className='board-main'>
        <div className='toolbar'>
          {TOOLS.map(([t, icon, title]) => (
            <button key={t} title={title} className={'tool' + (tool === t ? ' active' : '')} disabled={!canEdit && !['select', 'hand'].includes(t)} onClick={() => ctrl().setTool(t)}>{icon}</button>
          ))}
          <div className='sep' />
          {tool === 'sticky' && STICKY_COLORS.slice(0, 6).map(c => <button key={c} className={'swatch' + (stickyColor === c ? ' active' : '')} style={{ background: c }} onClick={() => setStickyColor(c)} />)}
          <button className='tool' title='Voice → sticky notes' disabled={!canEdit} onClick={() => listening ? listening.stop() : voiceSticky()}>{listening ? '⏹' : '🎙'}</button>
          <div className='sep' />
          <button className='tool' title='Undo (Ctrl+Z)' disabled={!session.undo.canUndo()} onClick={() => session.undo.undo()}>↶</button>
          <button className='tool' title='Redo (Ctrl+Shift+Z)' disabled={!session.undo.canRedo()} onClick={() => session.undo.redo()}>↷</button>
        </div>

        <div className='canvas-wrap'>
          <canvas ref={canvasRef} />
          {editing && <TextEditor key={editing} id={editing} session={session} ctrl={ctrlRef.current} onDone={() => setEditing(null)} readOnly={!canEdit} />}
          {sel.length > 0 && (
            <div className='selbar'>
              <span className='muted small'>{sel.length} selected</span>
              {canEdit && (sel.some(o => o.type === 'sticky') ? STICKY_COLORS : SHAPE_COLORS).map(c => <button key={c} className='swatch' style={{ background: c }} onClick={() => setColor(c)} />)}
              {canEdit && <button onClick={() => reorder(true)} title='Bring to front'>⤒</button>}
              {canEdit && <button onClick={() => reorder(false)} title='Send to back'>⤓</button>}
              {canComment && sel.length === 1 && <button onClick={() => { setCommentObject(sel[0].id); setPanel('comments') }}>💬 Comment</button>}
              {canEdit && sel.filter(o => o.type === 'sticky' && o.text).length >= 2 && <button onClick={() => runAI('cluster', { objectIds: sel.filter(o => o.type === 'sticky' && o.text).map(o => o.id) }).catch(e => flash(e.message, 'error'))}>✨ Cluster</button>}
              {canEdit && <button onClick={() => ctrl().deleteSelection()} title='Delete'>🗑</button>}
            </div>
          )}
          <div className='zoombar'>
            <button onClick={() => ctrl().zoomBy(1 / 1.2)}>−</button>
            <span>{Math.round(zoom * 100)}%</span>
            <button onClick={() => ctrl().zoomBy(1.2)}>+</button>
            <button onClick={() => ctrl().fit()} title='Fit board (Shift+1)'>Fit</button>
            {stats && <span className='muted small' title='objects drawn / total · frame time'>{stats.drawn}/{stats.total} · {stats.frameMs?.toFixed(1)}ms</span>}
          </div>
          {!canEdit && <div className='readonly-banner'>{role === 'commenter' ? 'You can comment but not edit' : 'View only'}</div>}
          {toast && <div className={'toast ' + toast.kind}>{toast.msg}</div>}
        </div>

        {panel && (
          <aside className='side-panel'>
            <div className='panel-head'><b>{{ comments: 'Comments', ai: 'AI facilitator', history: 'Version history', share: 'Share' }[panel]}</b><div className='spacer' /><button className='x' onClick={() => setPanel(null)}>×</button></div>
            {panel === 'comments' && <CommentsPanel boardId={boardId} comments={comments} members={board.members} objectId={commentObject && session.cache.has(commentObject) ? commentObject : null} objects={session.cache}
              canComment={canComment} me={auth.user.id} onFocus={id => ctrl().focusObject(id)} onClearObject={() => setCommentObject(null)} />}
            {panel === 'ai' && <AIPanel boardId={boardId} jobs={jobs} runs={runs} selection={selection} objects={session.cache} canEdit={canEdit}
              onRun={runAI} onRevert={id => { session.revertAi(id); flash('AI edit reverted for everyone') }} onFocusRun={focusRun} />}
            {panel === 'history' && <HistoryPanel boardId={boardId} canEdit={canEdit} refreshKey={historyKey} />}
            {panel === 'share' && <SharePanel boardId={boardId} role={role} members={board.members} onChanged={() => api(`/boards/${boardId}`).then(setBoard)} />}
          </aside>
        )}
      </div>
    </div>
  )
}

/** Inline text editing over the canvas. Every keystroke is a CRDT edit, so others see typing live. */
function TextEditor ({ id, session, ctrl, onDone, readOnly }) {
  const ref = useRef()
  const o = session.cache.get(id)
  useEffect(() => { ref.current?.focus(); ref.current?.select() }, [])
  useEffect(() => { if (!session.cache.has(id)) onDone() })
  if (!o || !ctrl) return null
  const z = ctrl.cam.zoom
  let x, y, w, h
  if (o.type === 'connector') {
    const a = session.cache.get(o.from); const b = session.cache.get(o.to)
    const mx = a && b ? (a.x + a.w / 2 + b.x + b.w / 2) / 2 : o.x + o.w / 2
    const my = a && b ? (a.y + a.h / 2 + b.y + b.h / 2) / 2 : o.y + o.h / 2
    w = 200; h = 34; const p = ctrl.toScreen(mx, my); x = p.x - w / 2; y = p.y - h / 2
  } else if (o.type === 'frame') {
    const p = ctrl.toScreen(o.x, o.y); x = p.x; y = p.y - 34; w = Math.max(200, o.w * z); h = 30
  } else {
    const p = ctrl.toScreen(o.x, o.y); x = p.x; y = p.y; w = o.w * z; h = o.h * z
  }
  const fs = (o.type === 'connector' || o.type === 'frame') ? 15 : (o.fontSize || (o.type === 'sticky' ? 20 : o.type === 'text' ? 22 : 18)) * z
  const style = {
    left: x, top: y, width: w, height: h, fontSize: fs, fontFamily: FONT,
    textAlign: o.type === 'text' || o.type === 'frame' ? 'left' : 'center',
    background: o.type === 'sticky' ? o.color : '#ffffffee',
    padding: o.type === 'sticky' ? 14 * z : 8
  }
  return (
    <textarea ref={ref} className='text-editor' style={style} value={o.text || ''} readOnly={readOnly}
      onChange={e => session.set(id, { text: e.target.value })}
      onBlur={onDone}
      onKeyDown={e => { if (e.key === 'Escape' || (e.key === 'Enter' && (e.ctrlKey || e.metaKey || o.type === 'frame' || o.type === 'connector'))) { e.preventDefault(); onDone() } e.stopPropagation() }} />
  )
}
