// Interaction + render loop for the infinite canvas. Plain JS (no React re-renders on pointer
// moves): React only hears about selection/tool changes through callbacks.
import { drawObject, connectorEnds, bbox, distToSegment, objectCenter, FONT } from './render.js'
import { newId, DEFAULT_COLORS } from '@mirro/shared/board.js'

const MIN_ZOOM = 0.05
const MAX_ZOOM = 6
const HANDLE = 9

export class CanvasController {
  constructor (canvas, session, cb) {
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
    this.s = session
    this.cb = cb // { onSelection, onTool, onEditText, onOpenComments, onCamera, onContext }
    this.cam = { x: -200, y: -150, zoom: 1 }
    this.tool = 'select'
    this.selection = new Set()
    this.state = { mode: 'idle' }
    this.commentCounts = new Map()
    this.dirty = true
    this.spaceDown = false
    this.clipboard = []
    this.lastCursorSent = 0
    this.remoteCursors = []
    this.stats = { fps: 0, drawn: 0 }

    this.unsub = session.subscribe(() => { this.pruneSelection(); this.dirty = true })
    this.onAwareness = () => { this.dirty = true }
    session.awareness.on('change', this.onAwareness)

    this.bind()
    this.resize()
    this.raf = requestAnimationFrame(this.loop)
    const saved = localStorage.getItem(`mirro.cam.${session.boardId}`)
    if (saved) try { this.cam = JSON.parse(saved) } catch {}
  }

  // ------------------------------------------------------------------ coordinates
  toWorld (sx, sy) { return { x: sx / this.cam.zoom + this.cam.x, y: sy / this.cam.zoom + this.cam.y } }
  toScreen (wx, wy) { return { x: (wx - this.cam.x) * this.cam.zoom, y: (wy - this.cam.y) * this.cam.zoom } }
  eventPoint (e) { const r = this.canvas.getBoundingClientRect(); return { sx: e.clientX - r.left, sy: e.clientY - r.top } }
  viewportCenter () { return this.toWorld(this.w / 2, this.h / 2) }

  setCam (cam) {
    this.cam = cam
    this.dirty = true
    clearTimeout(this.camSave)
    this.camSave = setTimeout(() => localStorage.setItem(`mirro.cam.${this.s.boardId}`, JSON.stringify(this.cam)), 300)
    this.cb.onCamera?.(this.cam)
  }

  zoomAt (factor, sx, sy) {
    const z = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, this.cam.zoom * factor))
    const before = this.toWorld(sx, sy)
    this.setCam({ zoom: z, x: before.x - sx / z, y: before.y - sy / z })
  }

  zoomBy (factor) { this.zoomAt(factor, this.w / 2, this.h / 2) }

  fit (objects = this.s.sorted) {
    if (!objects.length) return this.setCam({ x: -this.w / 2, y: -this.h / 2, zoom: 1 })
    let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity
    for (const o of objects) { const b = bbox(o, this.s.cache); x1 = Math.min(x1, b.x); y1 = Math.min(y1, b.y); x2 = Math.max(x2, b.x + b.w); y2 = Math.max(y2, b.y + b.h) }
    const pad = 80
    const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.min((this.w - pad * 2) / (x2 - x1 || 1), (this.h - pad * 2) / (y2 - y1 || 1), 1.5)))
    this.setCam({ zoom, x: (x1 + x2) / 2 - this.w / 2 / zoom, y: (y1 + y2) / 2 - this.h / 2 / zoom })
  }

  focusObject (id) { const o = this.s.cache.get(id); if (o) { this.fit([o]); this.select([id]) } }

  // ------------------------------------------------------------------ selection
  select (ids) {
    this.selection = new Set(ids)
    this.dirty = true
    this.cb.onSelection?.(this.selection)
    this.s.awareness.setLocalStateField('selection', [...this.selection])
  }

  pruneSelection () {
    let changed = false
    for (const id of this.selection) if (!this.s.cache.has(id)) { this.selection.delete(id); changed = true }
    if (changed) this.select(this.selection)
  }

  setTool (t) { this.tool = t; this.canvas.style.cursor = t === 'hand' ? 'grab' : t === 'select' ? 'default' : 'crosshair'; this.cb.onTool?.(t) }

  // ------------------------------------------------------------------ hit testing
  hit (p, { ignoreFrames = false } = {}) {
    const z = this.cam.zoom
    const list = this.s.sorted
    // comment badges first
    for (const [id] of this.commentCounts) {
      const o = this.s.cache.get(id)
      if (!o || o.type === 'connector') continue
      const bx = o.x + o.w; const by = o.y
      if (Math.hypot(p.x - bx, p.y - by) < 13 / z) return { id, part: 'comments' }
    }
    // non-frame objects, topmost first
    for (let i = list.length - 1; i >= 0; i--) {
      const o = list[i]
      if (o.type === 'frame') continue
      if (o.type === 'connector') {
        const { a, b } = connectorEnds(o, this.s.cache)
        if (distToSegment(p, a, b) < 8 / z) return { id: o.id }
        continue
      }
      if (p.x >= o.x && p.x <= o.x + o.w && p.y >= o.y && p.y <= o.y + o.h) {
        if (o.type === 'ellipse') {
          const c = objectCenter(o)
          const nx = (p.x - c.x) / (o.w / 2); const ny = (p.y - c.y) / (o.h / 2)
          if (nx * nx + ny * ny > 1.05) continue
        }
        return { id: o.id }
      }
    }
    if (ignoreFrames) return null
    // frames: hit on title label or border (body is empty space for marquee selection)
    for (let i = list.length - 1; i >= 0; i--) {
      const o = list[i]
      if (o.type !== 'frame') continue
      const labelH = 26 / z
      const onLabel = p.x >= o.x && p.x <= o.x + Math.max(o.w * 0.6, 120 / z) && p.y >= o.y - labelH && p.y <= o.y
      const tol = 6 / z
      const inside = p.x >= o.x - tol && p.x <= o.x + o.w + tol && p.y >= o.y - tol && p.y <= o.y + o.h + tol
      const nearEdge = inside && (p.x - o.x < tol || o.x + o.w - p.x < tol || p.y - o.y < tol || o.y + o.h - p.y < tol)
      if (onLabel || nearEdge || (this.selection.has(o.id) && inside)) return { id: o.id }
    }
    return null
  }

  handleAt (p) {
    if (this.selection.size !== 1) return null
    const o = this.s.cache.get([...this.selection][0])
    if (!o || o.type === 'connector') return null
    const r = HANDLE / this.cam.zoom
    const corners = { nw: [o.x, o.y], ne: [o.x + o.w, o.y], sw: [o.x, o.y + o.h], se: [o.x + o.w, o.y + o.h] }
    for (const [k, [x, y]] of Object.entries(corners)) if (Math.abs(p.x - x) < r && Math.abs(p.y - y) < r) return { id: o.id, handle: k }
    return null
  }

  // ------------------------------------------------------------------ events
  bind () {
    const c = this.canvas
    this.handlers = {
      pointerdown: e => this.onDown(e),
      pointermove: e => this.onMove(e),
      pointerup: e => this.onUp(e),
      pointercancel: e => this.onUp(e),
      wheel: e => this.onWheel(e),
      dblclick: e => this.onDblClick(e),
      contextmenu: e => e.preventDefault()
    }
    for (const [k, h] of Object.entries(this.handlers)) c.addEventListener(k, h, { passive: k !== 'wheel' })
    this.keydown = e => this.onKey(e, true)
    this.keyup = e => this.onKey(e, false)
    window.addEventListener('keydown', this.keydown)
    window.addEventListener('keyup', this.keyup)
    this.ro = new ResizeObserver(() => this.resize())
    this.ro.observe(c.parentElement)
  }

  resize () {
    const parent = this.canvas.parentElement
    this.w = parent.clientWidth; this.h = parent.clientHeight
    this.dpr = window.devicePixelRatio || 1
    this.canvas.width = Math.round(this.w * this.dpr); this.canvas.height = Math.round(this.h * this.dpr)
    this.canvas.style.width = this.w + 'px'; this.canvas.style.height = this.h + 'px'
    if (this.s) this.draw() // resizing clears the canvas: repaint now, not next frame
    this.dirty = false
  }

  onWheel (e) {
    e.preventDefault()
    const { sx, sy } = this.eventPoint(e)
    if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) >= 50 && !e.shiftKey && e.deltaX === 0 && Number.isInteger(e.deltaY)) {
      // mouse wheel or pinch => zoom towards the cursor
      this.zoomAt(Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)), sx, sy)
    } else {
      // trackpad two-finger scroll => pan
      const dx = e.shiftKey && !e.deltaX ? e.deltaY : e.deltaX
      const dy = e.shiftKey && !e.deltaX ? 0 : e.deltaY
      this.setCam({ ...this.cam, x: this.cam.x + dx / this.cam.zoom, y: this.cam.y + dy / this.cam.zoom })
    }
  }

  onDown (e) {
    this.canvas.setPointerCapture(e.pointerId)
    this.cb.onContext?.(null)
    const { sx, sy } = this.eventPoint(e)
    const p = this.toWorld(sx, sy)
    this.s.undo.stopCapturing() // each gesture is its own undo step
    if (e.button === 1 || e.button === 2 || this.tool === 'hand' || this.spaceDown) {
      this.state = { mode: 'pan', sx, sy, cam: { ...this.cam } }
      this.canvas.style.cursor = 'grabbing'
      return
    }
    const editable = this.s.canEdit
    if (this.tool !== 'select' && editable) {
      if (this.tool === 'connector') {
        const h = this.hit(p, { ignoreFrames: true })
        this.state = { mode: 'connect', from: h?.id || null, a: p, b: p }
      } else {
        this.state = { mode: 'create', type: this.tool, a: p, b: p }
      }
      return
    }
    const handle = editable && this.handleAt(p)
    if (handle) {
      const o = this.s.cache.get(handle.id)
      this.state = { mode: 'resize', id: handle.id, handle: handle.handle, orig: { ...o }, start: p }
      return
    }
    const h = this.hit(p)
    if (h?.part === 'comments') { this.cb.onOpenComments?.(h.id); return }
    if (h) {
      if (e.shiftKey) {
        const next = new Set(this.selection)
        next.has(h.id) ? next.delete(h.id) : next.add(h.id)
        this.select(next)
      } else if (!this.selection.has(h.id)) this.select([h.id])
      if (!editable) return
      // Moving a frame drags what's inside it.
      const ids = new Set(this.selection)
      for (const id of this.selection) {
        const f = this.s.cache.get(id)
        if (f?.type !== 'frame') continue
        for (const o of this.s.sorted) {
          if (o.id === id || o.type === 'connector') continue
          if (o.parent === id || (o.x >= f.x && o.y >= f.y && o.x + o.w <= f.x + f.w && o.y + o.h <= f.y + f.h)) ids.add(o.id)
        }
      }
      const orig = new Map()
      for (const id of ids) { const o = this.s.cache.get(id); if (o) orig.set(id, { x: o.x, y: o.y }) }
      this.state = { mode: 'move', start: p, orig, moved: false }
    } else {
      if (!e.shiftKey) this.select([])
      this.state = { mode: 'marquee', a: p, b: p, base: e.shiftKey ? new Set(this.selection) : new Set() }
    }
  }

  onMove (e) {
    const { sx, sy } = this.eventPoint(e)
    const p = this.toWorld(sx, sy)
    // presence: throttled cursor position in world coordinates
    const now = performance.now()
    if (now - this.lastCursorSent > 40) { this.lastCursorSent = now; this.s.awareness.setLocalStateField('cursor', { x: p.x, y: p.y }) }
    const st = this.state
    if (st.mode === 'idle') {
      if (this.tool === 'select') {
        const h = this.handleAt(p)
        this.canvas.style.cursor = h ? (h.handle === 'nw' || h.handle === 'se' ? 'nwse-resize' : 'nesw-resize') : (this.hit(p) ? 'move' : 'default')
      }
      return
    }
    if (st.mode === 'pan') {
      this.setCam({ ...st.cam, x: st.cam.x - (sx - st.sx) / st.cam.zoom, y: st.cam.y - (sy - st.sy) / st.cam.zoom })
    } else if (st.mode === 'move') {
      st.dx = p.x - st.start.x; st.dy = p.y - st.start.y
      if (!st.moved && Math.hypot(st.dx, st.dy) * this.cam.zoom < 3) return
      st.moved = true
      this.scheduleWrite(() => {
        this.s.transact(() => {
          for (const [id, o] of st.orig) {
            const m = this.s.objects.get(id)
            if (!m) continue
            m.set('x', Math.round(o.x + st.dx)); m.set('y', Math.round(o.y + st.dy))
          }
        })
      })
    } else if (st.mode === 'resize') {
      const o = st.orig
      let x1 = o.x; let y1 = o.y; let x2 = o.x + o.w; let y2 = o.y + o.h
      if (st.handle.includes('w')) x1 = Math.min(p.x, x2 - 20)
      if (st.handle.includes('e')) x2 = Math.max(p.x, x1 + 20)
      if (st.handle.includes('n')) y1 = Math.min(p.y, y2 - 20)
      if (st.handle.includes('s')) y2 = Math.max(p.y, y1 + 20)
      if (e.shiftKey) { const s = Math.max((x2 - x1) / o.w, (y2 - y1) / o.h); if (st.handle.includes('w')) x1 = x2 - o.w * s; else x2 = x1 + o.w * s; if (st.handle.includes('n')) y1 = y2 - o.h * s; else y2 = y1 + o.h * s }
      this.scheduleWrite(() => this.s.set(st.id, { x: Math.round(x1), y: Math.round(y1), w: Math.round(x2 - x1), h: Math.round(y2 - y1) }))
    } else if (st.mode === 'marquee' || st.mode === 'create' || st.mode === 'connect') {
      st.b = p
      if (st.mode === 'marquee') {
        const r = rectOf(st.a, st.b)
        const ids = new Set(st.base)
        for (const o of this.s.sorted) {
          const b = bbox(o, this.s.cache)
          if (b.x >= r.x && b.y >= r.y && b.x + b.w <= r.x + r.w && b.y + b.h <= r.y + r.h) ids.add(o.id)
        }
        this.select(ids)
      }
      this.dirty = true
    }
  }

  scheduleWrite (fn) {
    this.pendingWrite = fn
    if (this.writeScheduled) return
    this.writeScheduled = true
    requestAnimationFrame(() => { this.writeScheduled = false; const f = this.pendingWrite; this.pendingWrite = null; f?.() })
  }

  onUp (e) {
    const st = this.state
    this.state = { mode: 'idle' }
    if (this.pendingWrite) { const f = this.pendingWrite; this.pendingWrite = null; f() }
    if (st.mode === 'pan') { this.canvas.style.cursor = this.tool === 'hand' ? 'grab' : 'default'; return }
    if (st.mode === 'move' && st.moved) this.reparent([...st.orig.keys()])
    if (st.mode === 'create') {
      const r = rectOf(st.a, st.b)
      const dragged = r.w * this.cam.zoom > 8 && r.h * this.cam.zoom > 8
      const type = st.type
      const defaults = { sticky: [180, 180], rect: [200, 120], ellipse: [160, 120], text: [240, 60], frame: [640, 440] }[type]
      const w = dragged ? r.w : defaults[0]; const h = dragged ? r.h : defaults[1]
      const x = dragged ? r.x : st.a.x - w / 2; const y = dragged ? r.y : st.a.y - h / 2
      const id = newId('o')
      const z = type === 'frame' ? Math.min(0, ...this.s.sorted.map(o => o.z ?? 0)) - 1 : this.s.maxZ() + 1
      this.s.ops([{ op: 'create', id, fields: { type, x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h), text: type === 'frame' ? 'Frame' : '', color: this.stickyColor && type === 'sticky' ? this.stickyColor : DEFAULT_COLORS[type], z } }])
      this.select([id])
      if (!e.shiftKey) this.setTool('select')
      if (type !== 'frame') setTimeout(() => this.cb.onEditText?.(id), 0)
      this.reparent([id])
    }
    if (st.mode === 'connect') {
      const to = this.hit(st.b, { ignoreFrames: true })?.id || null
      const len = Math.hypot(st.b.x - st.a.x, st.b.y - st.a.y)
      if (len * this.cam.zoom > 10 || (to && to !== st.from)) {
        const id = newId('o')
        this.s.ops([{ op: 'create', id, fields: { type: 'connector', from: st.from || undefined, to: to && to !== st.from ? to : undefined, x: st.a.x, y: st.a.y, w: st.b.x - st.a.x, h: st.b.y - st.a.y, arrow: 'end', color: '#475569', z: this.s.maxZ() + 1 } }])
        this.select([id])
      }
      if (!e.shiftKey) this.setTool('select')
    }
    this.dirty = true
  }

  /** Keep `parent` (frame membership) in sync after moves/creates. */
  reparent (ids) {
    const frames = this.s.sorted.filter(o => o.type === 'frame')
    this.s.transact(() => {
      for (const id of ids) {
        const o = this.s.cache.get(id)
        if (!o || o.type === 'frame' || o.type === 'connector') continue
        const c = objectCenter(o)
        const f = [...frames].reverse().find(f => c.x >= f.x && c.x <= f.x + f.w && c.y >= f.y && c.y <= f.y + f.h)
        const want = f ? f.id : undefined
        const m = this.s.objects.get(id)
        if ((m.get('parent') || undefined) !== want) want ? m.set('parent', want) : m.delete('parent')
      }
    })
  }

  onDblClick (e) {
    const { sx, sy } = this.eventPoint(e)
    const p = this.toWorld(sx, sy)
    const h = this.hit(p)
    if (h && h.part !== 'comments') { this.select([h.id]); this.cb.onEditText?.(h.id); return }
    if (this.s.canEdit && !h) {
      // double-click on empty canvas: new sticky
      const id = newId('o')
      this.s.ops([{ op: 'create', id, fields: { type: 'sticky', x: Math.round(p.x - 90), y: Math.round(p.y - 90), w: 180, h: 180, text: '', color: this.stickyColor || DEFAULT_COLORS.sticky, z: this.s.maxZ() + 1 } }])
      this.reparent([id])
      this.select([id])
      setTimeout(() => this.cb.onEditText?.(id), 0)
    }
  }

  onKey (e, down) {
    if (e.target.closest?.('input, textarea, [contenteditable]')) return
    if (e.code === 'Space') { this.spaceDown = down; if (down) e.preventDefault(); return }
    if (!down) return
    const mod = e.ctrlKey || e.metaKey
    const k = e.key.toLowerCase()
    if (mod && k === 'z') { e.preventDefault(); e.shiftKey ? this.s.undo.redo() : this.s.undo.undo(); return }
    if (mod && k === 'y') { e.preventDefault(); this.s.undo.redo(); return }
    if (mod && k === 'a') { e.preventDefault(); this.select(this.s.sorted.map(o => o.id)); return }
    if (mod && k === 'c') { this.copy(); return }
    if (mod && k === 'v') { this.paste(); return }
    if (mod && k === 'd') { e.preventDefault(); this.copy(); this.paste(); return }
    if (mod && (k === '=' || k === '+')) { e.preventDefault(); this.zoomBy(1.2); return }
    if (mod && k === '-') { e.preventDefault(); this.zoomBy(1 / 1.2); return }
    if (mod) return
    if ((k === 'delete' || k === 'backspace') && this.selection.size) { e.preventDefault(); this.deleteSelection(); return }
    if (k === 'escape') { this.select([]); this.setTool('select'); return }
    if (k.startsWith('arrow') && this.selection.size && this.s.canEdit) {
      e.preventDefault()
      const d = e.shiftKey ? 20 : 2
      const dx = k === 'arrowleft' ? -d : k === 'arrowright' ? d : 0
      const dy = k === 'arrowup' ? -d : k === 'arrowdown' ? d : 0
      this.s.transact(() => { for (const id of this.selection) { const m = this.s.objects.get(id); if (m && m.get('type') !== 'connector') { m.set('x', m.get('x') + dx); m.set('y', m.get('y') + dy) } } })
      return
    }
    if (k === 'enter' && this.selection.size === 1) { e.preventDefault(); this.cb.onEditText?.([...this.selection][0]); return }
    const tools = { v: 'select', h: 'hand', n: 'sticky', s: 'sticky', r: 'rect', o: 'ellipse', t: 'text', c: 'connector', l: 'connector', f: 'frame' }
    if (tools[k]) this.setTool(tools[k])
    if (k === '1' && e.shiftKey) this.fit()
  }

  deleteSelection () {
    if (!this.s.canEdit) return
    const ids = [...this.selection]
    this.s.ops(ids.map(id => ({ op: 'delete', id })))
    this.select([])
  }

  copy () {
    const ids = new Set(this.selection)
    this.clipboard = [...ids].map(id => this.s.cache.get(id)).filter(Boolean).map(o => ({ ...o, from: ids.has(o.from) ? o.from : undefined, to: ids.has(o.to) ? o.to : undefined }))
  }

  paste () {
    if (!this.clipboard.length || !this.s.canEdit) return
    const map = new Map(this.clipboard.map(o => [o.id, newId('o')]))
    let z = this.s.maxZ()
    const ops = this.clipboard.map(({ id, aiRun, createdBy, parent, ...o }) => ({
      op: 'create', id: map.get(id), fields: { ...o, x: o.x + 30, y: o.y + 30, z: ++z, from: o.from && map.get(o.from), to: o.to && map.get(o.to) }
    }))
    this.s.ops(ops)
    this.clipboard = this.clipboard.map(o => ({ ...o, id: map.get(o.id), x: o.x + 30, y: o.y + 30, from: o.from && map.get(o.from), to: o.to && map.get(o.to) }))
    this.select([...map.values()])
  }

  // ------------------------------------------------------------------ render
  loop = (t) => {
    this.raf = requestAnimationFrame(this.loop)
    if (!this.dirty) return
    this.dirty = false
    const t0 = performance.now()
    this.draw()
    const dt = performance.now() - t0
    this.stats.frameMs = this.stats.frameMs ? this.stats.frameMs * 0.9 + dt * 0.1 : dt
    this.stats.last = t
  }

  draw () {
    const { ctx, cam, dpr } = this
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.fillStyle = '#f8fafc'
    ctx.fillRect(0, 0, this.w, this.h)
    this.drawGrid()
    ctx.setTransform(dpr * cam.zoom, 0, 0, dpr * cam.zoom, -cam.x * cam.zoom * dpr, -cam.y * cam.zoom * dpr)
    const vx = cam.x; const vy = cam.y; const vw = this.w / cam.zoom; const vh = this.h / cam.zoom
    const margin = 40 / cam.zoom
    const cache = this.s.cache
    const visible = o => { const b = bbox(o, cache); return b.x + b.w >= vx - margin && b.y + b.h >= vy - margin && b.x <= vx + vw + margin && b.y <= vy + vh + margin }
    let drawn = 0
    const list = this.s.sorted
    // frames below everything, then connectors, then the rest
    for (const o of list) if (o.type === 'frame' && visible(o)) { drawObject(ctx, o, cache, cam.zoom); drawn++ }
    for (const o of list) if (o.type === 'connector' && visible(o)) { drawObject(ctx, o, cache, cam.zoom); drawn++ }
    if (cam.zoom < 0.3) {
      // Zoomed-out fast path: batch every shape into one path per fill colour, plus one path for
      // all text placeholders. ~5 draw calls instead of thousands.
      const byColor = new Map()
      const bars = new Path2D()
      for (const o of list) {
        if (o.type === 'frame' || o.type === 'connector' || !visible(o)) continue
        drawn++
        const col = o.type === 'text' ? (o.color && o.color !== 'transparent' ? o.color : null) : (o.color || '#e3f2fd')
        if (col) {
          let path = byColor.get(col)
          if (!path) { path = new Path2D(); byColor.set(col, path) }
          if (o.type === 'ellipse') { path.moveTo(o.x + o.w, o.y + o.h / 2); path.ellipse(o.x + o.w / 2, o.y + o.h / 2, o.w / 2, o.h / 2, 0, 0, Math.PI * 2) } else path.rect(o.x, o.y, o.w, o.h)
        }
        if (o.text && cam.zoom > 0.06) bars.rect(o.x + o.w * 0.15, o.y + o.h * 0.42, o.w * 0.7, o.h * 0.16)
      }
      for (const [col, path] of byColor) { ctx.fillStyle = col; ctx.fill(path) }
      ctx.fillStyle = 'rgba(0,0,0,0.15)'; ctx.fill(bars)
    } else {
      for (const o of list) if (o.type !== 'frame' && o.type !== 'connector' && visible(o)) { drawObject(ctx, o, cache, cam.zoom); drawn++ }
    }
    this.stats.drawn = drawn
    this.stats.total = list.length

    // remote selections
    const states = this.s.awareness.getStates()
    const me = this.s.awareness.clientID
    ctx.lineWidth = 2 / cam.zoom
    states.forEach((st, cid) => {
      if (cid === me || !st?.user || !st.selection) return
      ctx.strokeStyle = st.user.color
      for (const id of st.selection) { const o = cache.get(id); if (o) { const b = bbox(o, cache); ctx.strokeRect(b.x - 4 / cam.zoom, b.y - 4 / cam.zoom, b.w + 8 / cam.zoom, b.h + 8 / cam.zoom) } }
    })

    // my selection + handles
    ctx.strokeStyle = '#4f46e5'
    ctx.lineWidth = 2 / cam.zoom
    for (const id of this.selection) {
      const o = cache.get(id)
      if (!o) continue
      const b = bbox(o, cache)
      ctx.strokeRect(b.x - 2 / cam.zoom, b.y - 2 / cam.zoom, b.w + 4 / cam.zoom, b.h + 4 / cam.zoom)
    }
    if (this.selection.size === 1 && this.s.canEdit) {
      const o = cache.get([...this.selection][0])
      if (o && o.type !== 'connector') {
        const r = HANDLE / 2 / cam.zoom
        ctx.fillStyle = '#fff'
        for (const [x, y] of [[o.x, o.y], [o.x + o.w, o.y], [o.x, o.y + o.h], [o.x + o.w, o.y + o.h]]) { ctx.fillRect(x - r, y - r, r * 2, r * 2); ctx.strokeRect(x - r, y - r, r * 2, r * 2) }
      }
    }

    // comment badges
    for (const [id, n] of this.commentCounts) {
      const o = cache.get(id)
      if (!o || o.type === 'connector' || !visible(o)) continue
      const r = 11 / cam.zoom
      ctx.fillStyle = '#4f46e5'
      ctx.beginPath(); ctx.arc(o.x + o.w, o.y, r, 0, Math.PI * 2); ctx.fill()
      ctx.fillStyle = '#fff'; ctx.font = `600 ${12 / cam.zoom}px ${FONT}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
      ctx.fillText(String(n), o.x + o.w, o.y + 0.5 / cam.zoom)
    }

    // in-progress gestures
    const st = this.state
    if (st.mode === 'marquee' || st.mode === 'create') {
      const r = rectOf(st.a, st.b)
      ctx.fillStyle = 'rgba(79,70,229,0.08)'; ctx.fillRect(r.x, r.y, r.w, r.h)
      ctx.setLineDash([6 / cam.zoom, 4 / cam.zoom]); ctx.strokeRect(r.x, r.y, r.w, r.h); ctx.setLineDash([])
    }
    if (st.mode === 'connect') {
      const from = st.from && cache.get(st.from)
      const a = from ? objectCenter(from) : st.a
      ctx.strokeStyle = '#4f46e5'; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(st.b.x, st.b.y); ctx.stroke()
    }

    // remote cursors (screen space so they stay the same size)
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    states.forEach((s, cid) => {
      if (cid === me || !s?.user || !s.cursor) return
      const p = this.toScreen(s.cursor.x, s.cursor.y)
      if (p.x < -20 || p.y < -20 || p.x > this.w + 20 || p.y > this.h + 20) return
      ctx.fillStyle = s.user.color
      ctx.beginPath(); ctx.moveTo(p.x, p.y); ctx.lineTo(p.x + 4, p.y + 16); ctx.lineTo(p.x + 8, p.y + 10); ctx.lineTo(p.x + 15, p.y + 9); ctx.closePath(); ctx.fill()
      ctx.font = `600 12px ${FONT}`
      const w = ctx.measureText(s.user.name).width + 10
      ctx.fillRect(p.x + 12, p.y + 16, w, 18)
      ctx.fillStyle = '#fff'; ctx.textAlign = 'left'; ctx.textBaseline = 'middle'
      ctx.fillText(s.user.name, p.x + 17, p.y + 25)
    })
  }

  drawGrid () {
    const { ctx, cam } = this
    let step = 40
    while (step * cam.zoom < 18) step *= 4
    const s = step * cam.zoom
    const ox = -((cam.x * cam.zoom) % s); const oy = -((cam.y * cam.zoom) % s)
    ctx.fillStyle = '#dbe2ea'
    for (let x = ox; x < this.w; x += s) for (let y = oy; y < this.h; y += s) ctx.fillRect(x, y, 1.5, 1.5)
  }

  destroy () {
    cancelAnimationFrame(this.raf)
    for (const [k, h] of Object.entries(this.handlers)) this.canvas.removeEventListener(k, h)
    window.removeEventListener('keydown', this.keydown)
    window.removeEventListener('keyup', this.keyup)
    this.ro.disconnect()
    this.unsub()
    this.s.awareness.off('change', this.onAwareness)
  }
}

function rectOf (a, b) { return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) } }
