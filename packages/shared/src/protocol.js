// WebSocket message types. 0..3 are the standard y-websocket ones.
export const MSG_SYNC = 0
export const MSG_AWARENESS = 1
export const MSG_AUTH = 2
export const MSG_QUERY_AWARENESS = 3
// Mirro extensions
export const MSG_AI_UPDATE = 20 // a Yjs update produced by the AI worker (clients apply it with the AI origin so it lands on their undo stack)
export const MSG_EVENT = 21 // JSON side-channel: comments changed, AI job progress, notifications, role info
