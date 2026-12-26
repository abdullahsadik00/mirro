import React, { useState } from 'react'
import { api, setAuth, navigate } from '../api.js'

export default function AuthPage ({ mode }) {
  const [form, setForm] = useState({ email: '', name: '', password: '' })
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const next = new URLSearchParams(location.search).get('next') || '/'
  const isRegister = mode === 'register'

  async function submit (e) {
    e.preventDefault()
    setBusy(true); setError('')
    try {
      const res = await api(`/auth/${isRegister ? 'register' : 'login'}`, { method: 'POST', body: form, token: '' })
      setAuth(res)
      navigate(next)
    } catch (err) { setError(err.message) } finally { setBusy(false) }
  }
  const set = k => e => setForm({ ...form, [k]: e.target.value })
  return (
    <div className='auth-page'>
      <form className='auth-card' onSubmit={submit}>
        <div className='brand big'><span className='logo' />Mirro</div>
        <p className='muted'>Realtime whiteboard with an AI facilitator</p>
        {isRegister && <input placeholder='Your name' value={form.name} onChange={set('name')} autoComplete='name' />}
        <input placeholder='Email' type='email' value={form.email} onChange={set('email')} autoComplete='email' required />
        <input placeholder='Password (6+ characters)' type='password' value={form.password} onChange={set('password')} autoComplete={isRegister ? 'new-password' : 'current-password'} required />
        {error && <div className='error'>{error}</div>}
        <button className='primary' disabled={busy}>{isRegister ? 'Create account' : 'Sign in'}</button>
        <a href='#' onClick={e => { e.preventDefault(); navigate((isRegister ? '/login' : '/register') + location.search) }}>
          {isRegister ? 'Have an account? Sign in' : 'New here? Create an account'}
        </a>
      </form>
    </div>
  )
}
