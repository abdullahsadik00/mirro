// Mimics the graders' harness against a running deployment:
//   node scripts/eval-smoke.js [baseUrl] [usersPerRole] [opsPerUser]
// Creates an eval session, fires concurrent POST/PATCH from all four roles, then checks that
// every accepted write is present, rejected roles got 403, and prints a board link per role.
const base = (process.argv[2] || process.env.MIRRO_URL || 'http://localhost:4000').replace(/\/$/, '')
const per = Number(process.argv[3] || 3)
const ops = Number(process.argv[4] || 30)
const j = (method, path, token, body) => fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) })
  .then(async r => ({ status: r.status, body: await r.json().catch(() => ({})) }))

const s = (await j('POST', '/api/eval/session')).body
if (!s.board_id) { console.error('eval hooks are off? set EVAL_HOOKS=1'); process.exit(1) }
const roles = ['owner', 'editor', 'commenter', 'viewer']
const t0 = Date.now()
const results = await Promise.all(roles.flatMap(role => Array.from({ length: per }, (_, u) => (async () => {
  const out = []
  for (let i = 0; i < ops; i++) {
    const r = await j('POST', `/api/boards/${s.board_id}/objects`, s[`${role}_token`], { type: 'sticky', x: i * 20, y: u * 200, w: 160, h: 160, text: `${role}-${u}-${i}` })
    out.push({ role, status: r.status, id: r.body.id })
    if (r.body.id && i % 3 === 0) await j('PATCH', `/api/boards/${s.board_id}/objects/${r.body.id}`, s[`${role}_token`], { x: i * 20 + 5, text: `${role}-${u}-${i}*` })
  }
  return out
})())))
const flat = results.flat()
const created = flat.filter(r => r.status === 201)
const objs = (await j('GET', `/api/boards/${s.board_id}/objects`, s.viewer_token)).body.objects
const missing = created.filter(c => !objs.some(o => o.id === c.id))
const wrong = flat.filter(r => (['viewer', 'commenter'].includes(r.role) ? r.status !== 403 : r.status !== 201))
console.log(`${flat.length} writes in ${Date.now() - t0}ms · created ${created.length} · on board ${objs.length} · missing ${missing.length} · wrong status ${wrong.length}`)
for (const r of roles) console.log(`${r.padEnd(9)} ${base}/b/${s.board_id}?token=${s[`${r}_token`]}`)
process.exit(missing.length || wrong.length ? 1 : 0)
