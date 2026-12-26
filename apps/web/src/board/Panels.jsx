import React, { useEffect, useRef, useState } from 'react'
import { api } from '../api.js'

const ago = t => {
  const s = Math.round((Date.now() - t) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  if (s < 86400) return `${Math.round(s / 3600)}h ago`
  return new Date(t).toLocaleDateString()
}

// ------------------------------------------------------------------ comments
export function CommentsPanel ({ boardId, comments, members, objectId, objects, canComment, onFocus, onClearObject, me }) {
  const [text, setText] = useState('')
  const [replyTo, setReplyTo] = useState(null)
  const [error, setError] = useState('')
  const [showResolved, setShowResolved] = useState(false)
  const inputRef = useRef()
  const roots = comments.filter(c => !c.parent_id && (!objectId || c.object_id === objectId) && (showResolved || !c.resolved))
  const replies = id => comments.filter(c => c.parent_id === id)
  const mentionQuery = text.match(/@([\w.+-]*)$/)?.[1]
  const suggestions = mentionQuery !== undefined ? members.filter(m => m.name.toLowerCase().replace(/\s+/g, '').startsWith(mentionQuery.toLowerCase()) || m.email.startsWith(mentionQuery.toLowerCase())).slice(0, 5) : []
  const objLabel = id => { const o = objects.get(id); return o ? `${o.type}${o.text ? `: ${o.text.slice(0, 30)}` : ''}` : 'deleted object' }

  async function submit (e) {
    e.preventDefault()
    if (!text.trim()) return
    setError('')
    try {
      await api(`/boards/${boardId}/comments`, { method: 'POST', body: { body: text, objectId: replyTo ? undefined : objectId, parentId: replyTo || undefined } })
      setText(''); setReplyTo(null)
    } catch (err) { setError(err.message) }
  }
  const resolve = (c) => api(`/boards/${boardId}/comments/${c.id}`, { method: 'PATCH', body: { resolved: !c.resolved } })
  const remove = (c) => api(`/boards/${boardId}/comments/${c.id}`, { method: 'DELETE' })
  const renderBody = body => body.split(/(@[\w.+-]+(?:@[\w.-]+)?)/g).map((p, i) => p.startsWith('@') ? <b key={i} className='mention'>{p}</b> : p)

  return (
    <div className='panel-body'>
      <div className='row'>
        {objectId ? <span className='chip'>On {objLabel(objectId)} <button className='x' onClick={onClearObject}>×</button></span> : <span className='muted small'>All comments · select an object to comment on it</span>}
        <div className='spacer' />
        <label className='small'><input type='checkbox' checked={showResolved} onChange={e => setShowResolved(e.target.checked)} /> resolved</label>
      </div>
      <div className='threads'>
        {roots.map(c => (
          <div key={c.id} className={'thread' + (c.resolved ? ' resolved' : '')}>
            <Comment c={c} renderBody={renderBody} me={me} onRemove={remove} />
            {!objectId && c.object_id && <button className='link small' onClick={() => onFocus(c.object_id)}>↗ {objLabel(c.object_id)}</button>}
            {replies(c.id).map(r => <div key={r.id} className='reply'><Comment c={r} renderBody={renderBody} me={me} onRemove={remove} /></div>)}
            {canComment && <div className='thread-actions'>
              <button className='link small' onClick={() => { setReplyTo(c.id); inputRef.current?.focus() }}>Reply</button>
              <button className='link small' onClick={() => resolve(c)}>{c.resolved ? 'Reopen' : 'Resolve'}</button>
            </div>}
          </div>
        ))}
        {!roots.length && <p className='muted small'>No comments yet.</p>}
      </div>
      {canComment
        ? <form onSubmit={submit} className='comment-form'>
          {replyTo && <div className='small muted'>Replying… <button type='button' className='link' onClick={() => setReplyTo(null)}>cancel</button></div>}
          <textarea ref={inputRef} rows={3} value={text} placeholder={objectId || replyTo ? 'Write a comment — @mention people' : 'Comment on the board — @mention people'} onChange={e => setText(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) submit(e) }} />
          {suggestions.length > 0 && <div className='suggest'>{suggestions.map(m => (
            <div key={m.id} onMouseDown={e => { e.preventDefault(); setText(text.replace(/@[\w.+-]*$/, '@' + m.name.replace(/\s+/g, '') + ' ')) }}>{m.name} <span className='muted small'>{m.role}</span></div>
          ))}</div>}
          {error && <div className='error small'>{error}</div>}
          <button className='primary'>Comment</button>
        </form>
        : <p className='muted small'>Viewers can read comments but not write them.</p>}
    </div>
  )
}

function Comment ({ c, renderBody, me, onRemove }) {
  return (
    <div className='comment'>
      <div className='row small'><b>{c.author_name}</b><span className='muted'>{ago(c.created_at)}</span><div className='spacer' />
        {c.author_id === me && <button className='link small' onClick={() => onRemove(c)}>delete</button>}</div>
      <div className='comment-body'>{renderBody(c.body)}</div>
    </div>
  )
}

// ------------------------------------------------------------------ AI facilitator
export function AIPanel ({ boardId, jobs, runs, selection, objects, canEdit, onRun, onRevert, onFocusRun }) {
  const [prompt, setPrompt] = useState('Draw the architecture of a URL shortener')
  const [error, setError] = useState('')
  const stickies = [...selection].map(id => objects.get(id)).filter(o => o && (o.type === 'sticky' || o.type === 'text') && o.text?.trim())
  async function run (kind, body = {}) {
    setError('')
    try { await onRun(kind, body) } catch (e) { setError(e.message) }
  }
  return (
    <div className='panel-body'>
      {!canEdit && <p className='muted small'>Only editors and owners can run the AI facilitator.</p>}
      <section>
        <h4>Cluster sticky notes</h4>
        <p className='muted small'>Select notes on the canvas, then group them into labelled themes.</p>
        <button className='primary' disabled={!canEdit || stickies.length < 2} onClick={() => run('cluster', { objectIds: stickies.map(o => o.id) })}>
          Cluster {stickies.length >= 2 ? `${stickies.length} notes` : '(select 2+)'}
        </button>
      </section>
      <section>
        <h4>Text → diagram</h4>
        <textarea rows={3} value={prompt} onChange={e => setPrompt(e.target.value)} placeholder='e.g. draw the architecture of a URL shortener, or: Client -> API -> DB' />
        <button className='primary' disabled={!canEdit || !prompt.trim()} onClick={() => run('diagram', { prompt })}>Generate diagram</button>
      </section>
      <section>
        <h4>Summarise board</h4>
        <button className='primary' disabled={!canEdit} onClick={() => run('summarize')}>Summary + action items</button>
      </section>
      <section>
        <h4>Critique my system design</h4>
        <p className='muted small'>Leaves review comments on the shapes.</p>
        <button disabled={!canEdit} onClick={() => run('critique')}>Review design</button>
      </section>
      {error && <div className='error small'>{error}</div>}
      <h4>Jobs</h4>
      <div className='jobs'>
        {jobs.slice(0, 8).map(j => (
          <div key={j.id} className={'job ' + j.status}>
            <div className='row small'><b>{j.kind}</b><span className='muted'>{j.message}</span><div className='spacer' />{j.result?.engine && <span className='badge'>{j.result.engine}</span>}</div>
            {(j.status === 'running' || j.status === 'queued') && <div className='progress'><div style={{ width: `${Math.round((j.progress || 0) * 100)}%` }} /></div>}
            {j.status === 'failed' && <div className='error small'>{j.error}</div>}
          </div>
        ))}
        {!jobs.length && <p className='muted small'>No jobs yet.</p>}
      </div>
      <h4>AI edits on this board</h4>
      <p className='muted small'>Each AI result is one CRDT edit: Ctrl+Z undoes it for anyone who was online; Revert works for everyone, any time.</p>
      {runs.map(r => (
        <div key={r.id} className={'job' + (r.reverted ? ' reverted' : '')}>
          <div className='row small'>
            <span>{r.label}</span><div className='spacer' />
            {r.reverted ? <span className='muted'>reverted</span> : <>
              <button className='link small' onClick={() => onFocusRun(r)}>show</button>
              {canEdit && <button className='link small' onClick={() => onRevert(r.id)}>revert</button>}
            </>}
          </div>
        </div>
      ))}
    </div>
  )
}

// ------------------------------------------------------------------ version history
export function HistoryPanel ({ boardId, canEdit, refreshKey }) {
  const [versions, setVersions] = useState([])
  const [msg, setMsg] = useState('')
  const load = () => api(`/boards/${boardId}/versions`).then(r => setVersions(r.versions))
  useEffect(() => { load() }, [boardId, refreshKey])
  async function save () {
    const label = prompt('Version name', `Checkpoint ${new Date().toLocaleTimeString()}`)
    if (!label) return
    await api(`/boards/${boardId}/versions`, { method: 'POST', body: { label } }); load()
  }
  async function restore (v) {
    if (!confirm(`Restore "${v.label || 'auto-save'}"? The current state is saved first, so this can be undone from history.`)) return
    const r = await api(`/boards/${boardId}/versions/${v.id}/restore`, { method: 'POST' })
    setMsg(`Restored (${r.changed} changes)`); load()
  }
  return (
    <div className='panel-body'>
      {canEdit && <button className='primary' onClick={save}>Save version now</button>}
      {msg && <div className='ok small'>{msg}</div>}
      <p className='muted small'>Auto-saved every few minutes while people edit, and when a board goes idle.</p>
      <div className='versions'>
        {versions.map(v => (
          <div key={v.id} className='version'>
            <div><b>{v.label || 'Auto-save'}</b> <span className='badge'>{v.kind}</span></div>
            <div className='muted small'>{new Date(v.created_at).toLocaleString()} · {v.object_count} objects{v.created_by_name ? ` · ${v.created_by_name}` : ''}</div>
            {canEdit && <button className='link small' onClick={() => restore(v)}>Restore</button>}
          </div>
        ))}
        {!versions.length && <p className='muted small'>No versions yet.</p>}
      </div>
    </div>
  )
}

// ------------------------------------------------------------------ share
export function SharePanel ({ boardId, role, members, onChanged }) {
  const [links, setLinks] = useState([])
  const [linkRole, setLinkRole] = useState('editor')
  const [invite, setInvite] = useState({ email: '', role: 'editor' })
  const [msg, setMsg] = useState('')
  const isOwner = role === 'owner'
  const load = () => isOwner && api(`/boards/${boardId}/share-links`).then(r => setLinks(r.links))
  useEffect(() => { load() }, [boardId, role])
  async function createLink () { await api(`/boards/${boardId}/share-links`, { method: 'POST', body: { role: linkRole } }); load() }
  async function revoke (t) { await api(`/boards/${boardId}/share-links/${t}`, { method: 'DELETE' }); load() }
  async function add (e) {
    e.preventDefault(); setMsg('')
    try { await api(`/boards/${boardId}/members`, { method: 'POST', body: invite }); setInvite({ ...invite, email: '' }); onChanged() } catch (err) { setMsg(err.message) }
  }
  const url = t => `${location.origin}/join/${t}`
  return (
    <div className='panel-body'>
      <h4>People</h4>
      {members.map(m => <div key={m.id} className='row small'><span>{m.name}</span><span className='muted'>{m.email}</span><div className='spacer' /><span className='badge'>{m.role}</span></div>)}
      {isOwner
        ? <>
          <form className='col' onSubmit={add}>
            <input placeholder='email of a Mirro user' value={invite.email} onChange={e => setInvite({ ...invite, email: e.target.value })} />
            <div className='row'>
              <select value={invite.role} onChange={e => setInvite({ ...invite, role: e.target.value })}>{['viewer', 'commenter', 'editor', 'owner'].map(r => <option key={r}>{r}</option>)}</select>
              <button>Add to board</button>
            </div>
            {msg && <div className='error small'>{msg}</div>}
          </form>
          <h4>Share links</h4>
          <div className='row'>
            <select value={linkRole} onChange={e => setLinkRole(e.target.value)}>{['viewer', 'commenter', 'editor'].map(r => <option key={r}>{r}</option>)}</select>
            <button className='primary' onClick={createLink}>Create link</button>
          </div>
          {links.map(l => (
            <div key={l.token} className='link-row'>
              <span className='badge'>{l.role}</span>
              <input readOnly value={url(l.token)} onFocus={e => e.target.select()} />
              <button className='link small' onClick={() => navigator.clipboard?.writeText(url(l.token))}>copy</button>
              <button className='link small' onClick={() => revoke(l.token)}>revoke</button>
            </div>
          ))}
        </>
        : <p className='muted small'>Only the board owner can invite people or create share links.</p>}
    </div>
  )
}

// ------------------------------------------------------------------ notifications
export function NotificationsMenu ({ items, onOpen, onReadAll }) {
  const unread = items.filter(n => !n.read).length
  const [open, setOpen] = useState(false)
  return (
    <div className='menu-wrap'>
      <button className='icon-btn' title='Notifications' onClick={() => setOpen(!open)}>🔔{unread > 0 && <span className='dot'>{unread}</span>}</button>
      {open && <div className='menu notif-menu' onMouseLeave={() => setOpen(false)}>
        <div className='row'><b>Notifications</b><div className='spacer' /><button className='link small' onClick={onReadAll}>mark all read</button></div>
        {items.slice(0, 20).map(n => (
          <div key={n.id} className={'notif' + (n.read ? '' : ' unread')} onClick={() => { setOpen(false); onOpen(n) }}>
            <div className='small'><b>{n.payload.from}</b> {n.kind === 'mention' ? 'mentioned you' : n.kind === 'reply' ? 'replied' : 'reviewed your design'} in <b>{n.payload.boardName}</b></div>
            <div className='muted small'>{n.payload.excerpt}</div>
          </div>
        ))}
        {!items.length && <p className='muted small'>Nothing yet.</p>}
      </div>}
    </div>
  )
}

export function Menu ({ label, items, disabled }) {
  const [open, setOpen] = useState(false)
  return (
    <div className='menu-wrap'>
      <button disabled={disabled} onClick={() => setOpen(!open)}>{label} ▾</button>
      {open && <div className='menu' onMouseLeave={() => setOpen(false)}>
        {items.map(it => <div key={it.label} className='menu-item' onClick={() => { setOpen(false); it.onClick() }}>{it.label}</div>)}
      </div>}
    </div>
  )
}

export function usePresence (session) {
  const [users, setUsers] = useState([])
  useEffect(() => {
    let last = ''
    const update = () => {
      const seen = new Map()
      session.awareness.getStates().forEach((s, cid) => { if (s?.user && !seen.has(s.user.id)) seen.set(s.user.id, { ...s.user, me: cid === session.awareness.clientID }) })
      const list = [...seen.values()]
      const key = JSON.stringify(list)
      if (key !== last) { last = key; setUsers(list) } // cursor moves don't re-render React
    }
    update()
    session.awareness.on('change', update)
    return () => session.awareness.off('change', update)
  }, [session])
  return users
}
