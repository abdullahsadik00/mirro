import React, { useEffect, useState } from 'react'
import { api, getAuth, navigate } from '../api.js'

export default function JoinPage ({ token }) {
  const [info, setInfo] = useState(null)
  const [error, setError] = useState('')
  useEffect(() => { api(`/share/${token}`, { token: '' }).then(setInfo).catch(e => setError(e.message)) }, [token])
  async function accept () {
    if (!getAuth()) return navigate(`/login?next=/join/${token}`)
    try {
      const res = await api(`/share/${token}/accept`, { method: 'POST' })
      navigate(`/b/${res.boardId}`)
    } catch (e) { setError(e.message) }
  }
  return (
    <div className='auth-page'>
      <div className='auth-card'>
        <div className='brand big'><span className='logo' />Mirro</div>
        {error && <div className='error'>{error}</div>}
        {info && <>
          <p>You've been invited to <b>{info.name}</b> as <b>{info.role}</b>.</p>
          <button className='primary' onClick={accept}>{getAuth() ? 'Open board' : 'Sign in to join'}</button>
        </>}
      </div>
    </div>
  )
}
