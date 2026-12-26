// Turn AI output (themes, graphs, summaries) into concrete canvas ops.
import { newId } from '@mirro/shared/board.js'

const GAP = 24
const FRAME_PAD = 32
const FRAME_HEADER = 56
const THEME_COLORS = ['#fff59d', '#ffcc80', '#a5d6a7', '#90caf9', '#ce93d8', '#f48fb1', '#80deea', '#e6ee9c']

/** Arrange notes into one labelled frame per theme. Returns ops (frames created, notes moved). */
export function clusterOps (notes, clusters, anchor) {
  const ops = []
  const byId = new Map(notes.map(n => [n.id, n]))
  const used = new Set()
  const groups = clusters
    .map(c => ({ label: c.label, ids: c.noteIds.filter(id => byId.has(id) && !used.has(id) && used.add(id)) }))
    .filter(g => g.ids.length)
  const leftovers = notes.filter(n => !used.has(n.id)).map(n => n.id)
  if (leftovers.length) groups.push({ label: 'Other', ids: leftovers })

  const cellW = Math.max(...notes.map(n => n.w || 180), 120)
  const cellH = Math.max(...notes.map(n => n.h || 180), 80)
  let x = anchor.x
  let y = anchor.y
  let rowH = 0
  const maxRowW = 4 * (3 * (cellW + GAP) + 2 * FRAME_PAD)
  groups.forEach((g, gi) => {
    const cols = Math.min(3, Math.ceil(Math.sqrt(g.ids.length)))
    const rows = Math.ceil(g.ids.length / cols)
    const fw = cols * cellW + (cols - 1) * GAP + 2 * FRAME_PAD
    const fh = rows * cellH + (rows - 1) * GAP + FRAME_PAD + FRAME_HEADER
    if (x > anchor.x && x + fw - anchor.x > maxRowW) { x = anchor.x; y += rowH + 60; rowH = 0 }
    const frameId = newId('f')
    ops.push({ op: 'create', id: frameId, fields: { type: 'frame', x, y, w: fw, h: fh, text: g.label, color: '#ffffff', stroke: THEME_COLORS[gi % THEME_COLORS.length], z: 1 + gi * 1e-3 } })
    g.ids.forEach((id, i) => {
      const n = byId.get(id)
      ops.push({ op: 'update', id, patch: { x: x + FRAME_PAD + (i % cols) * (cellW + GAP), y: y + FRAME_HEADER + Math.floor(i / cols) * (cellH + GAP), color: THEME_COLORS[gi % THEME_COLORS.length], parent: frameId, z: (n.z ?? Date.now()) } })
    })
    x += fw + 60
    rowH = Math.max(rowH, fh)
  })
  return ops
}

/** Layered left-to-right layout of a node/edge graph, wrapped in a frame. */
export function diagramOps (graph, origin, title) {
  const nodes = graph.nodes.slice(0, 40)
  const ids = new Set(nodes.map(n => n.id))
  const edges = graph.edges.filter(e => ids.has(e.from) && ids.has(e.to) && e.from !== e.to)
  // longest-path layering (cycles broken by visit order)
  const layer = new Map(nodes.map(n => [n.id, 0]))
  for (let pass = 0; pass < nodes.length; pass++) {
    let changed = false
    for (const e of edges) {
      if (layer.get(e.to) < layer.get(e.from) + 1 && layer.get(e.from) + 1 < nodes.length) { layer.set(e.to, layer.get(e.from) + 1); changed = true }
    }
    if (!changed) break
  }
  const layers = []
  for (const n of nodes) (layers[layer.get(n.id)] ||= []).push(n)
  const NW = 220; const NH = 96; const HG = 120; const VG = 48
  const maxRows = Math.max(...layers.filter(Boolean).map(l => l.length))
  const totalH = maxRows * NH + (maxRows - 1) * VG
  const ops = []
  const frameId = newId('f')
  const realId = new Map()
  const fx = origin.x; const fy = origin.y
  let maxX = fx
  layers.forEach((col, li) => {
    if (!col) return
    const colH = col.length * NH + (col.length - 1) * VG
    col.forEach((n, i) => {
      const id = newId('o')
      realId.set(n.id, id)
      const x = fx + FRAME_PAD + li * (NW + HG)
      const y = fy + FRAME_HEADER + (totalH - colH) / 2 + i * (NH + VG)
      maxX = Math.max(maxX, x + NW)
      const shape = /db|database|store|cache|queue|storage|bucket/i.test(`${n.kind} ${n.label}`) ? 'ellipse' : 'rect'
      const color = shape === 'ellipse' ? '#e8f5e9' : /user|client|browser|mobile/i.test(`${n.kind} ${n.label}`) ? '#fff3e0' : '#e3f2fd'
      ops.push({ op: 'create', id, fields: { type: shape, x, y, w: NW, h: NH, text: n.label, color, stroke: '#37474f', parent: frameId } })
    })
  })
  for (const e of edges) {
    ops.push({ op: 'create', fields: { type: 'connector', from: realId.get(e.from), to: realId.get(e.to), text: e.label || '', color: '#455a64', arrow: 'end', x: 0, y: 0, w: 0, h: 0 } })
  }
  ops.unshift({ op: 'create', id: frameId, fields: { type: 'frame', x: fx, y: fy, w: maxX - fx + FRAME_PAD, h: totalH + FRAME_HEADER + FRAME_PAD, text: title, color: '#fafafa', stroke: '#90a4ae', z: 0.5 } })
  return ops
}

/** A summary frame with the summary text and one sticky per action item. */
export function summaryOps (summary, origin) {
  const ops = []
  const frameId = newId('f')
  const W = 760
  const textH = Math.max(160, Math.ceil(summary.summary.length / 70) * 26 + (summary.themes?.length || 0) * 26 + 60)
  const themes = summary.themes?.length ? '\n\nThemes:\n' + summary.themes.map(t => `• ${t}`).join('\n') : ''
  const items = summary.actionItems.slice(0, 12)
  const rows = Math.ceil(items.length / 3)
  const h = FRAME_HEADER + textH + 40 + rows * 180 + FRAME_PAD
  ops.push({ op: 'create', id: frameId, fields: { type: 'frame', x: origin.x, y: origin.y, w: W, h, text: 'AI board summary', color: '#f3f6ff', stroke: '#5c6bc0', z: 0.5 } })
  ops.push({ op: 'create', fields: { type: 'text', x: origin.x + FRAME_PAD, y: origin.y + FRAME_HEADER, w: W - 2 * FRAME_PAD, h: textH, text: summary.summary + themes, fontSize: 18, parent: frameId } })
  items.forEach((it, i) => {
    ops.push({
      op: 'create',
      fields: {
        type: 'sticky', x: origin.x + FRAME_PAD + (i % 3) * (220 + GAP), y: origin.y + FRAME_HEADER + textH + 40 + Math.floor(i / 3) * 180,
        w: 220, h: 160, color: '#c5e1a5', text: `☐ ${it.text}${it.owner ? `\n— ${it.owner}` : ''}`, parent: frameId
      }
    })
  })
  return ops
}
