// Cross-instance fan-out. With REDIS_URL set, every sync instance publishes the Yjs updates,
// awareness changes and side-channel events it originates, and applies what the others publish.
// Because Yjs updates are commutative and idempotent, ordering and duplicates don't matter.
import { EventEmitter } from 'node:events'

export class NoopPubSub {
  async subscribe () {}
  async unsubscribe () {}
  publish () {}
  async close () {}
}

// In-process bus: lets tests run two sync instances in one process with the same code path as Redis.
const sharedBus = new EventEmitter()
sharedBus.setMaxListeners(1000)
export class MemoryPubSub {
  constructor () { this.handlers = new Map() }
  async subscribe (channel, handler) {
    const h = msg => handler(JSON.parse(msg))
    this.handlers.set(channel, h)
    sharedBus.on(channel, h)
  }

  async unsubscribe (channel) {
    const h = this.handlers.get(channel)
    if (h) sharedBus.off(channel, h)
    this.handlers.delete(channel)
  }

  publish (channel, msg) { setImmediate(() => sharedBus.emit(channel, JSON.stringify(msg))) }
  async close () { for (const c of [...this.handlers.keys()]) await this.unsubscribe(c) }
}

export class RedisPubSub {
  constructor (url) { this.url = url; this.handlers = new Map() }
  async init () {
    const { default: Redis } = await import('ioredis')
    this.pub = new Redis(this.url, { maxRetriesPerRequest: null })
    this.sub = new Redis(this.url, { maxRetriesPerRequest: null })
    this.sub.on('message', (channel, raw) => {
      const h = this.handlers.get(channel)
      if (h) { try { h(JSON.parse(raw)) } catch (e) { console.error('[pubsub] bad message', e) } }
    })
    return this
  }

  async subscribe (channel, handler) { this.handlers.set(channel, handler); await this.sub.subscribe(channel) }
  async unsubscribe (channel) { this.handlers.delete(channel); await this.sub.unsubscribe(channel) }
  publish (channel, msg) { this.pub.publish(channel, JSON.stringify(msg)).catch(e => console.error('[pubsub] publish failed', e.message)) }
  async close () { this.pub?.disconnect(); this.sub?.disconnect() }
}

export async function createPubSub (config) {
  if (config.pubsub === 'memory') return new MemoryPubSub()
  if (config.redisUrl) return new RedisPubSub(config.redisUrl).init()
  return new NoopPubSub()
}
