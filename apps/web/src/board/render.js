// Canvas 2D renderer. World coordinates are board units; the camera maps them to screen pixels.
// Performance at 2,000+ objects: viewport culling, cached text layout, no shadow blur, and a
// level-of-detail switch that draws text as bars when it would be unreadably small.

export const FONT = 'Inter, "Segoe UI", system-ui, -apple-system, sans-serif'
const textCache = new Map()

export function wrapText (ctx, text, maxWidth, fontSize) {
  const key = `${fontSize}|${Math.round(maxWidth)}|${text}`
  let lines = textCache.get(key)
  if (lines) return lines
  ctx.font = `${fontSize}px ${FONT}`
  lines = []
  for (const para of String(text).split('\n')) {
    const words = para.split(/(\s+)/)
    let line = ''
    for (const w of words) {
      const test = line + w
      if (ctx.measureText(test).width > maxWidth && line.trim()) {
        lines.push(line.trimEnd())
        line = w.trimStart()
        // hard-break very long words
        while (ctx.measureText(line).width > maxWidth && line.length > 1) {
          let i = line.length - 1
          while (i > 1 && ctx.measureText(line.slice(0, i)).width > maxWidth) i--
          lines.push(line.slice(0, i)); line = line.slice(i)
        }
      } else line = test
    }
    lines.push(line)
  }
  if (textCache.size > 8000) textCache.clear()
  textCache.set(key, lines)
  return lines
}

export function objectCenter (o) { return { x: o.x + o.w / 2, y: o.y + o.h / 2 } }

/** Point where the segment from the center of `o` towards (px,py) leaves its box/ellipse. */
export function edgePoint (o, px, py) {
  const c = objectCenter(o)
  const dx = px - c.x; const dy = py - c.y
  if (!dx && !dy) return c
  if (o.type === 'ellipse') {
    const a = o.w / 2; const b = o.h / 2
    const t = 1 / Math.sqrt((dx * dx) / (a * a) + (dy * dy) / (b * b))
    return { x: c.x + dx * t, y: c.y + dy * t }
  }
  const sx = dx ? (o.w / 2) / Math.abs(dx) : Infinity
  const sy = dy ? (o.h / 2) / Math.abs(dy) : Infinity
  const s = Math.min(sx, sy)
  return { x: c.x + dx * s, y: c.y + dy * s }
}

/** Endpoints of a connector: attached ends follow their objects, free ends use x,y / x+w,y+h. */
export function connectorEnds (o, cache) {
  const from = o.from && cache.get(o.from)
  const to = o.to && cache.get(o.to)
  let a = { x: o.x, y: o.y }
  let b = { x: o.x + o.w, y: o.y + o.h }
  const ca = from ? objectCenter(from) : a
  const cb = to ? objectCenter(to) : b
  if (from) a = edgePoint(from, cb.x, cb.y)
  if (to) b = edgePoint(to, ca.x, ca.y)
  return { a, b }
}

export function bbox (o, cache) {
  if (o.type === 'connector') {
    const { a, b } = connectorEnds(o, cache)
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) }
  }
  return { x: o.x, y: o.y, w: o.w, h: o.h }
}

function roundRect (ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + r, y)
  ctx.arcTo(x + w, y, x + w, y + h, r)
  ctx.arcTo(x + w, y + h, x, y + h, r)
  ctx.arcTo(x, y + h, x, y, r)
  ctx.arcTo(x, y, x + w, y, r)
  ctx.closePath()
}

function drawText (ctx, o, zoom, { align = 'center', valign = 'middle', pad = 12, color = '#1f2937' } = {}) {
  if (!o.text) return
  const fs = o.fontSize || (o.type === 'sticky' ? 20 : o.type === 'text' ? 22 : 18)
  const maxW = Math.max(10, o.w - pad * 2)
  if (fs * zoom < 7) {
    // level of detail: unreadable text is drawn as one cheap grey bar per (estimated) line
    if (fs * zoom < 2) return
    ctx.fillStyle = 'rgba(0,0,0,0.16)'
    const n = Math.min(3, Math.ceil(o.text.length * fs * 0.5 / maxW))
    for (let i = 0; i < n; i++) ctx.fillRect(o.x + pad, o.y + o.h / 2 - (n * fs * 0.7) + i * fs * 1.4, maxW * (i === n - 1 ? 0.6 : 1), fs * 0.7)
    return
  }
  const lh = fs * 1.3
  let lines = wrapText(ctx, o.text, maxW, fs)
  // no per-object clip(): cut lines that don't fit instead (much cheaper with 1000s of objects)
  const maxLines = Math.max(1, Math.floor((o.h - (valign === 'top' ? pad : 4)) / lh))
  if (lines.length > maxLines) lines = lines.slice(0, maxLines - 1).concat(lines[maxLines - 1] + '…')
  const total = lines.length * lh
  let y = valign === 'top' ? o.y + pad : o.y + (o.h - total) / 2
  ctx.font = `${fs}px ${FONT}`
  ctx.fillStyle = color
  ctx.textBaseline = 'top'
  ctx.textAlign = align
  const x = align === 'center' ? o.x + o.w / 2 : o.x + pad
  for (const line of lines) { ctx.fillText(line, x, y); y += lh }
}

export function drawObject (ctx, o, cache, zoom) {
  const lw = 1.5 / zoom
  switch (o.type) {
    case 'frame': {
      ctx.fillStyle = o.color || '#fff'
      ctx.fillRect(o.x, o.y, o.w, o.h)
      ctx.strokeStyle = o.stroke || '#cbd5e1'
      ctx.lineWidth = Math.max(lw, 2)
      ctx.strokeRect(o.x, o.y, o.w, o.h)
      const fs = Math.max(14, 14 / zoom)
      if (fs * zoom >= 5) {
        ctx.font = `600 ${fs}px ${FONT}`
        ctx.fillStyle = '#475569'
        ctx.textBaseline = 'bottom'; ctx.textAlign = 'left'
        ctx.fillText(o.text || 'Frame', o.x, o.y - 6 / zoom)
      }
      break
    }
    case 'sticky': {
      if (zoom > 0.3) { ctx.fillStyle = 'rgba(0,0,0,0.08)'; ctx.fillRect(o.x + 3, o.y + 5, o.w, o.h) }
      ctx.fillStyle = o.color || '#fff176'
      ctx.fillRect(o.x, o.y, o.w, o.h)
      drawText(ctx, o, zoom, { pad: 14 })
      break
    }
    case 'rect': {
      if (zoom < 0.35) { ctx.beginPath(); ctx.rect(o.x, o.y, o.w, o.h) } else roundRect(ctx, o.x, o.y, o.w, o.h, 10)
      ctx.fillStyle = o.color || '#e3f2fd'; ctx.fill()
      ctx.strokeStyle = o.stroke || '#334155'; ctx.lineWidth = Math.max(lw, o.strokeWidth || 2); ctx.stroke()
      drawText(ctx, o, zoom)
      break
    }
    case 'ellipse': {
      ctx.beginPath(); ctx.ellipse(o.x + o.w / 2, o.y + o.h / 2, Math.abs(o.w / 2), Math.abs(o.h / 2), 0, 0, Math.PI * 2)
      ctx.fillStyle = o.color || '#e8f5e9'; ctx.fill()
      ctx.strokeStyle = o.stroke || '#334155'; ctx.lineWidth = Math.max(lw, o.strokeWidth || 2); ctx.stroke()
      drawText(ctx, { ...o, x: o.x + o.w * 0.1, w: o.w * 0.8 }, zoom)
      break
    }
    case 'text': {
      if (o.color && o.color !== 'transparent') { ctx.fillStyle = o.color; ctx.fillRect(o.x, o.y, o.w, o.h) }
      drawText(ctx, o, zoom, { align: 'left', valign: 'top', pad: 4 })
      break
    }
    case 'connector': {
      const { a, b } = connectorEnds(o, cache)
      ctx.strokeStyle = o.color || '#475569'
      ctx.lineWidth = Math.max(lw, o.strokeWidth || 2)
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke()
      if (o.arrow !== 'none') {
        const ang = Math.atan2(b.y - a.y, b.x - a.x)
        const s = Math.max(12, 8 / zoom)
        ctx.fillStyle = ctx.strokeStyle
        ctx.beginPath(); ctx.moveTo(b.x, b.y)
        ctx.lineTo(b.x - s * Math.cos(ang - 0.4), b.y - s * Math.sin(ang - 0.4))
        ctx.lineTo(b.x - s * Math.cos(ang + 0.4), b.y - s * Math.sin(ang + 0.4))
        ctx.closePath(); ctx.fill()
      }
      if (o.text) {
        const fs = 15
        if (fs * zoom >= 5) {
          ctx.font = `${fs}px ${FONT}`
          const mx = (a.x + b.x) / 2; const my = (a.y + b.y) / 2
          const w = ctx.measureText(o.text).width + 10
          ctx.fillStyle = '#fff'; ctx.fillRect(mx - w / 2, my - fs * 0.75, w, fs * 1.5)
          ctx.fillStyle = '#334155'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
          ctx.fillText(o.text, mx, my)
        }
      }
      break
    }
    default:
  }
}

export function distToSegment (p, a, b) {
  const dx = b.x - a.x; const dy = b.y - a.y
  const l2 = dx * dx + dy * dy
  let t = l2 ? ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2 : 0
  t = Math.max(0, Math.min(1, t))
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy))
}
