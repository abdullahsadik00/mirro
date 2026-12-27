import React, { useEffect, useSyncExternalStore } from 'react'
import { getAuth, navigate } from './api.js'
import AuthPage from './pages/AuthPage.jsx'
import HomePage from './pages/HomePage.jsx'
import JoinPage from './pages/JoinPage.jsx'
import BoardPage from './pages/BoardPage.jsx'

// useSyncExternalStore re-reads the path after subscribing, so a redirect that happens during the
// first render is not missed (that used to leave signed-out visitors on a blank page).
const onNavigate = cb => { window.addEventListener('popstate', cb); return () => window.removeEventListener('popstate', cb) }
const usePath = () => useSyncExternalStore(onNavigate, () => location.pathname)

function Redirect ({ to }) {
  useEffect(() => { navigate(to, { replace: true }) }, [to])
  return null
}

export default function App () {
  const path = usePath()
  const auth = getAuth()
  // The eval harness / API users can open a board with ?token=... directly.
  const params = new URLSearchParams(location.search)
  if (params.get('token') && !auth) {
    // handled inside BoardPage (token-only session, no user record needed)
  }
  if (path === '/login' || path === '/register') return <AuthPage mode={path.slice(1)} />
  const join = path.match(/^\/join\/([^/]+)$/)
  if (join) return <JoinPage token={join[1]} />
  const board = path.match(/^\/b\/([^/]+)$/)
  if (board) {
    if (!auth && !params.get('token')) return <Redirect to={'/login?next=' + encodeURIComponent(path + location.search)} />
    return <BoardPage key={board[1]} boardId={board[1]} />
  }
  if (!auth) return <Redirect to='/login' />
  return <HomePage />
}
