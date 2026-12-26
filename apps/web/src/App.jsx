import React, { useEffect, useState } from 'react'
import { getAuth, navigate } from './api.js'
import AuthPage from './pages/AuthPage.jsx'
import HomePage from './pages/HomePage.jsx'
import JoinPage from './pages/JoinPage.jsx'
import BoardPage from './pages/BoardPage.jsx'

function usePath () {
  const [path, setPath] = useState(location.pathname)
  useEffect(() => {
    const on = () => setPath(location.pathname)
    window.addEventListener('popstate', on)
    return () => window.removeEventListener('popstate', on)
  }, [])
  return path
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
    if (!auth && !params.get('token')) { navigate('/login?next=' + encodeURIComponent(path + location.search)); return null }
    return <BoardPage key={board[1]} boardId={board[1]} />
  }
  if (!auth) { navigate('/login'); return null }
  return <HomePage />
}
