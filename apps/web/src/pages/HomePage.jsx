import React, { useEffect, useState } from 'react'
import { api, getAuth, setAuth, navigate } from '../api.js'

export default function HomePage () {
  const auth = getAuth()
  const [workspaces, setWorkspaces] = useState([])
  const [shared, setShared] = useState([])
  const [active, setActive] = useState(null)
  const [boards, setBoards] = useState([])
  const [members, setMembers] = useState([])
  const [invite, setInvite] = useState({ email: '', role: 'editor' })
  const [msg, setMsg] = useState('')

  async function loadWorkspaces () {
    const r = await api('/workspaces')
    setWorkspaces(r.workspaces); setShared(r.shared)
    if (!active && r.workspaces[0]) setActive(r.workspaces[0])
  }
  useEffect(() => { loadWorkspaces() }, [])
  useEffect(() => {
    if (!active) return
    api(`/workspaces/${active.id}/boards`).then(r => setBoards(r.boards))
    api(`/workspaces/${active.id}/members`).then(r => setMembers(r.members))
  }, [active])

  async function newBoard () {
    const name = prompt('Board name', 'Untitled board')
    if (!name) return
    const r = await api(`/workspaces/${active.id}/boards`, { method: 'POST', body: { name } })
    navigate(`/b/${r.id}`)
  }
  async function newWorkspace () {
    const name = prompt('Workspace name')
    if (!name) return
    const r = await api('/workspaces', { method: 'POST', body: { name } })
    await loadWorkspaces(); setActive({ ...r })
  }
  async function addMember (e) {
    e.preventDefault(); setMsg('')
    try {
      await api(`/workspaces/${active.id}/members`, { method: 'POST', body: invite })
      setMembers((await api(`/workspaces/${active.id}/members`)).members); setInvite({ ...invite, email: '' })
    } catch (err) { setMsg(err.message) }
  }

  return (
    <div className='home'>
      <header className='topbar'>
        <div className='brand'><span className='logo' />Mirro</div>
        <div className='spacer' />
        <span className='muted'>{auth?.user?.name}</span>
        <button onClick={() => { setAuth(null); navigate('/login') }}>Sign out</button>
      </header>
      <div className='home-body'>
        <aside className='ws-list'>
          <h4>Workspaces</h4>
          {workspaces.map(w => (
            <div key={w.id} className={'ws-item' + (active?.id === w.id ? ' active' : '')} onClick={() => setActive(w)}>
              {w.name} <span className='badge'>{w.role}</span>
            </div>
          ))}
          <button className='link' onClick={newWorkspace}>+ New workspace</button>
          {shared.length > 0 && <>
            <h4>Shared with me</h4>
            {shared.map(b => <div key={b.id} className='ws-item' onClick={() => navigate(`/b/${b.id}`)}>{b.name} <span className='badge'>{b.role}</span></div>)}
          </>}
        </aside>
        <main className='boards'>
          {active && <>
            <div className='row'>
              <h2>{active.name}</h2>
              <div className='spacer' />
              {active.role !== 'viewer' && active.role !== 'commenter' && <button className='primary' onClick={newBoard}>+ New board</button>}
            </div>
            <div className='board-grid'>
              {boards.map(b => (
                <div key={b.id} className='board-card' onClick={() => navigate(`/b/${b.id}`)}>
                  <div className='thumb' />
                  <div className='title'>{b.name}</div>
                  <div className='muted small'>Updated {new Date(b.updated_at).toLocaleString()} · {b.role}</div>
                </div>
              ))}
              {!boards.length && <p className='muted'>No boards yet.</p>}
            </div>
            <h3>Members</h3>
            <table className='members'>
              <tbody>{members.map(m => <tr key={m.id}><td>{m.name}</td><td className='muted'>{m.email}</td><td><span className='badge'>{m.role}</span></td></tr>)}</tbody>
            </table>
            {active.role === 'owner' && (
              <form className='row invite' onSubmit={addMember}>
                <input placeholder='teammate@email.com' value={invite.email} onChange={e => setInvite({ ...invite, email: e.target.value })} />
                <select value={invite.role} onChange={e => setInvite({ ...invite, role: e.target.value })}>
                  {['viewer', 'commenter', 'editor', 'owner'].map(r => <option key={r}>{r}</option>)}
                </select>
                <button>Add to workspace</button>
                {msg && <span className='error'>{msg}</span>}
              </form>
            )}
          </>}
        </main>
      </div>
    </div>
  )
}
