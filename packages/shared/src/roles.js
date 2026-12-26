// Role model, enforced on the server (API + sync). The client only mirrors it for UX.
export const ROLES = ['viewer', 'commenter', 'editor', 'owner']
const RANK = { viewer: 1, commenter: 2, editor: 3, owner: 4 }
export function isRole (r) { return r in RANK }
export function atLeast (role, needed) { return (RANK[role] || 0) >= RANK[needed] }
export const can = {
  read: r => atLeast(r, 'viewer'),
  comment: r => atLeast(r, 'commenter'),
  edit: r => atLeast(r, 'editor'),
  manage: r => atLeast(r, 'owner')
}
export function maxRole (a, b) { return (RANK[a] || 0) >= (RANK[b] || 0) ? a : b }
