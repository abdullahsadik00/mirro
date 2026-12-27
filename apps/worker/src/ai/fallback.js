// Deterministic, offline implementations of the AI features. Used when no Claude credentials are
// configured (local dev, CI, the automated tests) or if a Claude call fails, so the facilitator
// always produces a result.
const STOP = new Set(('a an the and or but if then else of to in on at for with from by is are was were be been being it its this that these those ' +
  'we our you your they them their i me my he she his her as not no do does did done so too very can could should would will just more most ' +
  'about into over under than also need needs get got make made have has had there here what when where which who why how all any some each').split(' '))

export function tokenize (text) {
  return String(text || '').toLowerCase().replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/)
    .map(w => w.replace(/^-+|-+$/g, '')).filter(w => w.length > 2 && !STOP.has(w))
    .map(w => w.length > 4 ? w.replace(/(ing|ed|es|s)$/, '') : w)
}

const title = s => s.replace(/\b\w/g, c => c.toUpperCase())

/** TF-IDF + k-means (cosine, farthest-point init) over the note texts. */
export function clusterFallback (notes) {
  const docs = notes.map(n => tokenize(n.text))
  const df = new Map()
  docs.forEach(d => new Set(d).forEach(t => df.set(t, (df.get(t) || 0) + 1)))
  const N = docs.length
  const vecs = docs.map(d => {
    const v = new Map()
    d.forEach(t => v.set(t, (v.get(t) || 0) + 1))
    for (const [t, c] of v) v.set(t, c * Math.log(1 + N / df.get(t)))
    const norm = Math.sqrt([...v.values()].reduce((a, b) => a + b * b, 0)) || 1
    for (const [t, c] of v) v.set(t, c / norm)
    return v
  })
  const cos = (a, b) => { let s = 0; for (const [t, x] of a) { const y = b.get(t); if (y) s += x * y } return s }
  const k = Math.max(2, Math.min(6, Math.round(Math.sqrt(N / 1.5))))
  if (N <= k) return { clusters: notes.map((n, i) => ({ label: labelFor([docs[i]]) || `Theme ${i + 1}`, noteIds: [n.id] })) }
  // farthest-point initialisation (deterministic)
  const centers = [vecs[0]]
  while (centers.length < k) {
    let best = -1; let bestScore = Infinity
    vecs.forEach((v, i) => { const s = Math.max(...centers.map(c => cos(v, c))); if (s < bestScore) { bestScore = s; best = i } })
    centers.push(vecs[best])
  }
  let assign = new Array(N).fill(0)
  for (let iter = 0; iter < 12; iter++) {
    const next = vecs.map(v => { let bi = 0; let bs = -1; centers.forEach((c, i) => { const s = cos(v, c); if (s > bs) { bs = s; bi = i } }); return bi })
    const same = next.every((a, i) => a === assign[i])
    assign = next
    for (let c = 0; c < k; c++) {
      const members = vecs.filter((_, i) => assign[i] === c)
      if (!members.length) continue
      const m = new Map()
      members.forEach(v => v.forEach((x, t) => m.set(t, (m.get(t) || 0) + x / members.length)))
      centers[c] = m
    }
    if (same) break
  }
  const clusters = []
  for (let c = 0; c < k; c++) {
    const idx = assign.map((a, i) => a === c ? i : -1).filter(i => i >= 0)
    if (!idx.length) continue
    clusters.push({ label: labelFor(idx.map(i => docs[i])) || `Theme ${clusters.length + 1}`, noteIds: idx.map(i => notes[i].id) })
  }
  return { clusters }
}

function labelFor (docs) {
  const counts = new Map()
  docs.forEach(d => new Set(d).forEach(t => counts.set(t, (counts.get(t) || 0) + 1)))
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 2).map(e => e[0])
  return top.length ? title(top.join(' & ')) : ''
}

const TEMPLATES = [
  {
    match: /url\s*shorten|short\s*link|tinyurl|bit\.?ly/i,
    graph: {
      nodes: [
        { id: 'user', label: 'User / Browser', kind: 'client' }, { id: 'dns', label: 'DNS + CDN', kind: 'edge' },
        { id: 'lb', label: 'Load Balancer', kind: 'network' }, { id: 'api', label: 'Shortener API\n(POST /shorten)', kind: 'service' },
        { id: 'redirect', label: 'Redirect Service\n(GET /:code)', kind: 'service' }, { id: 'idgen', label: 'ID Generator\n(base62)', kind: 'service' },
        { id: 'cache', label: 'Redis Cache\n(code → URL)', kind: 'cache' }, { id: 'db', label: 'URL Database\n(code, url, owner)', kind: 'database' },
        { id: 'queue', label: 'Click Event Queue', kind: 'queue' }, { id: 'analytics', label: 'Analytics Worker', kind: 'service' }
      ],
      edges: [
        { from: 'user', to: 'dns' }, { from: 'dns', to: 'lb' }, { from: 'lb', to: 'api', label: 'create' }, { from: 'lb', to: 'redirect', label: 'resolve' },
        { from: 'api', to: 'idgen' }, { from: 'api', to: 'db', label: 'write' }, { from: 'redirect', to: 'cache', label: 'read' },
        { from: 'cache', to: 'db', label: 'miss' }, { from: 'redirect', to: 'queue', label: 'click' }, { from: 'queue', to: 'analytics' }
      ]
    }
  },
  {
    match: /chat|messag/i,
    graph: {
      nodes: [{ id: 'c', label: 'Client App', kind: 'client' }, { id: 'gw', label: 'WebSocket Gateway', kind: 'service' }, { id: 'msg', label: 'Message Service', kind: 'service' },
        { id: 'pres', label: 'Presence Service', kind: 'service' }, { id: 'bus', label: 'Pub/Sub Bus', kind: 'queue' }, { id: 'db', label: 'Message Store', kind: 'database' }, { id: 'push', label: 'Push Notifications', kind: 'service' }],
      edges: [{ from: 'c', to: 'gw' }, { from: 'gw', to: 'msg' }, { from: 'gw', to: 'pres' }, { from: 'msg', to: 'bus' }, { from: 'msg', to: 'db' }, { from: 'bus', to: 'push' }]
    }
  }
]

/** Parse "A -> B: label" lines if present; else use a known template; else a generic 3-tier sketch. */
export function diagramFallback (prompt) {
  const lines = prompt.split(/\n|;/).map(s => s.trim()).filter(s => s.includes('->'))
  if (lines.length) {
    const nodes = new Map(); const edges = []
    const node = label => { const id = label.toLowerCase().replace(/\W+/g, '_'); if (!nodes.has(id)) nodes.set(id, { id, label, kind: 'service' }); return id }
    for (const line of lines) {
      const [chain, lbl] = line.split(':')
      const parts = chain.split('->').map(s => s.trim()).filter(Boolean)
      for (let i = 0; i < parts.length - 1; i++) edges.push({ from: node(parts[i]), to: node(parts[i + 1]), label: lbl?.trim() || '' })
    }
    return { title: 'Diagram', nodes: [...nodes.values()], edges }
  }
  const t = TEMPLATES.find(t => t.match.test(prompt))
  const subject = (prompt.match(/(?:of|for)\s+(?:an?\s+|the\s+)?(.+?)[."]?$/i)?.[1] || 'System').slice(0, 60)
  if (t) return { title: `Architecture: ${title(subject)}`, ...t.graph }
  const name = title(subject)
  return {
    title: `Architecture: ${name}`,
    nodes: [{ id: 'client', label: 'Client', kind: 'client' }, { id: 'lb', label: 'Load Balancer', kind: 'network' }, { id: 'app', label: `${name} Service`, kind: 'service' },
      { id: 'worker', label: 'Background Worker', kind: 'service' }, { id: 'queue', label: 'Job Queue', kind: 'queue' }, { id: 'cache', label: 'Cache', kind: 'cache' }, { id: 'db', label: 'Primary Database', kind: 'database' }],
    edges: [{ from: 'client', to: 'lb' }, { from: 'lb', to: 'app' }, { from: 'app', to: 'cache' }, { from: 'app', to: 'db' }, { from: 'app', to: 'queue' }, { from: 'queue', to: 'worker' }, { from: 'worker', to: 'db' }]
  }
}

const ACTION_RE = /\b(todo|action|should|need to|must|fix|add|improve|follow up|investigate|create|remove|reduce|automate|schedule|update|review|set up|define|document)\b/i

export function summaryFallback (objects) {
  const texts = objects.filter(o => o.text && o.type !== 'connector')
  const frames = objects.filter(o => o.type === 'frame' && o.text).map(o => o.text)
  const stickies = texts.filter(o => o.type === 'sticky')
  const counts = new Map()
  texts.forEach(o => new Set(tokenize(o.text)).forEach(t => counts.set(t, (counts.get(t) || 0) + 1)))
  const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([t]) => t)
  const byType = objects.reduce((m, o) => { m[o.type] = (m[o.type] || 0) + 1; return m }, {})
  const typeStr = Object.entries(byType).map(([t, n]) => `${n} ${n === 1 ? t : t === 'sticky' ? 'stickies' : t + 's'}`).join(', ')
  const summary = `The board has ${objects.length} objects (${typeStr || 'empty'}).` +
    (frames.length ? ` It is organised into ${frames.length} section${frames.length > 1 ? 's' : ''}: ${frames.slice(0, 6).join(', ')}.` : '') +
    (top.length ? ` Recurring topics: ${top.join(', ')}.` : '')
  let actions = stickies.filter(s => ACTION_RE.test(s.text)).map(s => ({ text: s.text.replace(/\s+/g, ' ').slice(0, 120) }))
  if (!actions.length) actions = top.slice(0, 3).map(t => ({ text: `Follow up on "${t}" with the team` }))
  return { summary, themes: frames.length ? frames.slice(0, 6) : top.map(title), actionItems: actions.slice(0, 9) }
}

/** Heuristic design review: attach comments to shapes that look risky. */
export function critiqueFallback (objects) {
  const shapes = objects.filter(o => ['rect', 'ellipse', 'sticky', 'text'].includes(o.type) && o.text)
  const conns = objects.filter(o => o.type === 'connector')
  const degree = new Map()
  conns.forEach(c => { degree.set(c.from, (degree.get(c.from) || 0) + 1); degree.set(c.to, (degree.get(c.to) || 0) + 1) })
  const has = re => shapes.some(s => re.test(s.text))
  const comments = []
  const dbs = shapes.filter(s => /\b(db|database|postgres|mysql|mongo|sql)\b/i.test(s.text))
  if (dbs.length === 1) comments.push({ objectId: dbs[0].id, comment: 'Single database is a single point of failure — consider a replica / failover and backups. What is the RPO/RTO?' })
  if (dbs.length && !has(/cache|redis|memcache|cdn/i)) comments.push({ objectId: dbs[0].id, comment: 'Read path hits the database directly. A cache (e.g. Redis) or CDN in front would cut latency and load for hot keys.' })
  const services = shapes.filter(s => /service|api|server|app/i.test(s.text))
  if (services.length && !has(/load balancer|\blb\b|gateway|ingress/i)) comments.push({ objectId: services[0].id, comment: 'No load balancer / gateway shown — how do you scale this horizontally and do health checks?' })
  if (services.length && !has(/queue|kafka|pub.?sub|stream|bus/i)) comments.push({ objectId: services[0].id, comment: 'Everything looks synchronous. Slow or bursty work (emails, analytics) could go through a queue.' })
  if (!has(/auth|login|token|oauth/i) && services.length) comments.push({ objectId: services[services.length - 1].id, comment: 'Where do authentication and rate limiting happen?' })
  if (!has(/monitor|metric|log|alert|observab/i) && shapes.length) comments.push({ objectId: shapes[0].id, comment: 'Add observability: metrics, logs, tracing and alerts, so failures are noticed before users report them.' })
  for (const s of shapes) if (conns.length && !degree.get(s.id) && comments.length < 8 && /service|db|database|cache|queue|api/i.test(s.text)) comments.push({ objectId: s.id, comment: `"${s.text.split('\n')[0]}" isn't connected to anything — is it used?` })
  return { comments: comments.slice(0, 8) }
}
