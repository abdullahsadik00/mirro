// Export the board (or the selection) to SVG, PNG and PDF, plus board templates.
import { drawObject, connectorEnds, bbox, wrapText, FONT } from './render.js'
import { newId } from '@mirro/shared/board.js'

function boundsOf (objects, cache) {
  let x1 = Infinity; let y1 = Infinity; let x2 = -Infinity; let y2 = -Infinity
  for (const o of objects) { const b = bbox(o, cache); x1 = Math.min(x1, b.x); y1 = Math.min(y1, b.y); x2 = Math.max(x2, b.x + b.w); y2 = Math.max(y2, b.y + b.h) }
  const pad = 40
  return { x: x1 - pad, y: y1 - pad - 30, w: x2 - x1 + pad * 2, h: y2 - y1 + pad * 2 + 30 }
}

function ordered (objects) {
  return [...objects.filter(o => o.type === 'frame'), ...objects.filter(o => o.type === 'connector'), ...objects.filter(o => o.type !== 'frame' && o.type !== 'connector')]
}

export function renderToCanvas (objects, cache, scale = 2) {
  const b = boundsOf(objects, cache)
  const maxSide = 8000
  scale = Math.min(scale, maxSide / b.w, maxSide / b.h)
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(1, Math.round(b.w * scale)); canvas.height = Math.max(1, Math.round(b.h * scale))
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.setTransform(scale, 0, 0, scale, -b.x * scale, -b.y * scale)
  for (const o of ordered(objects)) drawObject(ctx, o, cache, 1)
  return canvas
}

const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

export function toSVG (objects, cache) {
  const b = boundsOf(objects, cache)
  const measure = document.createElement('canvas').getContext('2d')
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${b.x} ${b.y} ${b.w} ${b.h}" width="${Math.round(b.w)}" height="${Math.round(b.h)}" font-family='${FONT.replace(/'/g, '')}'>`,
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="8" markerHeight="8" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#475569"/></marker></defs>`,
    `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" fill="#fff"/>`]
  const text = (o, { align = 'middle', top = false, pad = 12 } = {}) => {
    if (!o.text) return ''
    const fs = o.fontSize || (o.type === 'sticky' ? 20 : o.type === 'text' ? 22 : 18)
    const lines = wrapText(measure, o.text, Math.max(10, o.w - pad * 2), fs)
    const lh = fs * 1.3
    const y0 = top ? o.y + pad + fs : o.y + (o.h - lines.length * lh) / 2 + fs
    const x = align === 'middle' ? o.x + o.w / 2 : o.x + pad
    return `<text font-size="${fs}" fill="#1f2937" text-anchor="${align}">${lines.map((l, i) => `<tspan x="${x}" y="${y0 + i * lh}">${esc(l)}</tspan>`).join('')}</text>`
  }
  for (const o of ordered(objects)) {
    if (o.type === 'frame') parts.push(`<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" fill="${o.color || '#fff'}" stroke="${o.stroke || '#cbd5e1'}" stroke-width="2"/><text x="${o.x}" y="${o.y - 8}" font-size="16" font-weight="600" fill="#475569">${esc(o.text || 'Frame')}</text>`)
    else if (o.type === 'sticky') parts.push(`<rect x="${o.x + 3}" y="${o.y + 5}" width="${o.w}" height="${o.h}" fill="rgba(0,0,0,0.08)"/><rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" fill="${o.color}"/>${text(o, { pad: 14 })}`)
    else if (o.type === 'rect') parts.push(`<rect x="${o.x}" y="${o.y}" width="${o.w}" height="${o.h}" rx="10" fill="${o.color}" stroke="${o.stroke || '#334155'}" stroke-width="2"/>${text(o)}`)
    else if (o.type === 'ellipse') parts.push(`<ellipse cx="${o.x + o.w / 2}" cy="${o.y + o.h / 2}" rx="${o.w / 2}" ry="${o.h / 2}" fill="${o.color}" stroke="${o.stroke || '#334155'}" stroke-width="2"/>${text({ ...o, x: o.x + o.w * 0.1, w: o.w * 0.8 })}`)
    else if (o.type === 'text') parts.push(text(o, { align: 'start', top: true, pad: 4 }))
    else if (o.type === 'connector') {
      const { a, b: e } = connectorEnds(o, cache)
      parts.push(`<line x1="${a.x}" y1="${a.y}" x2="${e.x}" y2="${e.y}" stroke="${o.color || '#475569'}" stroke-width="2" ${o.arrow !== 'none' ? 'marker-end="url(#arrow)"' : ''}/>`)
      if (o.text) parts.push(`<text x="${(a.x + e.x) / 2}" y="${(a.y + e.y) / 2 + 5}" font-size="15" text-anchor="middle" fill="#334155" paint-order="stroke" stroke="#fff" stroke-width="6">${esc(o.text)}</text>`)
    }
  }
  parts.push('</svg>')
  return parts.join('\n')
}

function download (blob, name) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob); a.download = name
  document.body.appendChild(a); a.click(); a.remove()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}

export async function exportBoard (format, objects, cache, name = 'board') {
  if (!objects.length) throw new Error('Nothing to export')
  const safe = name.replace(/[^\w-]+/g, '_')
  if (format === 'svg') return download(new Blob([toSVG(objects, cache)], { type: 'image/svg+xml' }), `${safe}.svg`)
  const canvas = renderToCanvas(objects, cache, 2)
  if (format === 'png') return new Promise(resolve => canvas.toBlob(b => { download(b, `${safe}.png`); resolve() }, 'image/png'))
  if (format === 'pdf') {
    const { jsPDF: JsPDF } = await import('jspdf')
    const w = canvas.width / 2; const h = canvas.height / 2
    const pdf = new JsPDF({ orientation: w > h ? 'landscape' : 'portrait', unit: 'px', format: [w, h], hotfixes: ['px_scaling'] })
    pdf.addImage(canvas.toDataURL('image/jpeg', 0.92), 'JPEG', 0, 0, w, h)
    pdf.save(`${safe}.pdf`)
  }
}

// ---------------------------------------------------------------- templates
export function templateOps (kind, origin) {
  const ops = []
  const frame = (x, y, w, h, text, stroke, color = '#ffffff') => { const id = newId('f'); ops.push({ op: 'create', id, fields: { type: 'frame', x, y, w, h, text, stroke, color, z: -1 } }); return id }
  const sticky = (x, y, text, color, parent) => ops.push({ op: 'create', fields: { type: 'sticky', x, y, w: 180, h: 150, text, color, parent } })
  const label = (x, y, w, text, fontSize = 28, parent) => ops.push({ op: 'create', fields: { type: 'text', x, y, w, h: fontSize * 2, text, fontSize, parent } })
  const { x, y } = origin
  if (kind === 'retro') {
    label(x, y - 90, 900, 'Sprint retrospective', 36)
    const cols = [['😀 Went well', '#a5d6a7', 'Shipped on time'], ['🤔 To improve', '#ffcc80', 'Too many meetings'], ['💡 Ideas', '#90caf9', 'Try pairing on reviews'], ['✅ Action items', '#ce93d8', 'Owner + due date']]
    cols.forEach(([title, color, example], i) => {
      const fx = x + i * 460
      const f = frame(fx, y, 420, 720, title, color)
      sticky(fx + 30, y + 40, example, color, f)
    })
  } else if (kind === 'journey') {
    label(x, y - 90, 900, 'User journey map', 36)
    const stages = ['Discover', 'Sign up', 'Onboard', 'Use', 'Renew']
    const rows = [['Actions', '#e3f2fd'], ['Thoughts', '#fff59d'], ['Emotions', '#f8bbd0'], ['Opportunities', '#c8e6c9']]
    stages.forEach((s, i) => {
      const fx = x + 200 + i * 260
      const f = frame(fx, y, 240, rows.length * 190 + 40, s, '#64748b')
      rows.forEach(([, color], r) => sticky(fx + 30, y + 30 + r * 190, '', color, f))
    })
    rows.forEach(([name], r) => label(x, y + 70 + r * 190, 180, name, 22))
  } else if (kind === 'brainstorm') {
    label(x, y - 170, 900, 'Brainstorm: <topic>', 36)
    ops.push({ op: 'create', fields: { type: 'ellipse', x: x + 360, y: y + 200, w: 280, h: 160, text: 'Central question', color: '#ede9fe' } })
    const colors = ['#fff59d', '#ffcc80', '#a5d6a7', '#90caf9', '#f48fb1', '#80deea']
    for (let i = 0; i < 6; i++) {
      const ang = (i / 6) * Math.PI * 2
      sticky(Math.round(x + 410 + Math.cos(ang) * 420), Math.round(y + 205 + Math.sin(ang) * 300), 'Idea', colors[i])
    }
  }
  return ops
}
