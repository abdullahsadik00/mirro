import test from 'node:test'
import assert from 'node:assert/strict'
import { backupConfig, newGeneration, rankGenerations, staleGenerations } from '../scripts/backup.js'

const full = { BACKUP_BUCKET: 'b', BACKUP_ENDPOINT: 's3.us-west-004.backblazeb2.com', BACKUP_KEY_ID: 'k', BACKUP_APP_KEY: 's' }

test('backup settings: off when unset, error when partial, region read from the endpoint', () => {
  assert.equal(backupConfig({}), null)
  assert.throws(() => backupConfig({ ...full, BACKUP_APP_KEY: ' ' }), /BACKUP_APP_KEY/)
  const c = backupConfig(full)
  assert.equal(c.endpoint, 'https://s3.us-west-004.backblazeb2.com')
  assert.equal(c.region, 'us-west-004')
  assert.equal(backupConfig({ ...full, BACKUP_ENDPOINT: 'http://s3:9000/' }).endpoint, 'http://s3:9000')
})

test('restore picks the most recently written generation, not the most recently created', () => {
  const at = m => new Date(Date.UTC(2026, 0, 1, 0, m))
  const ranked = rankGenerations([
    { Key: 'mirro/a/1', LastModified: at(1) },
    { Key: 'mirro/b/1', LastModified: at(5) }, // failed deploy, never written again
    { Key: 'mirro/a/2', LastModified: at(9) }, // old instance kept taking edits
    { Key: 'other/x', LastModified: at(50) }
  ])
  assert.deepEqual(ranked.map(g => g.path), ['mirro/a', 'mirro/b'])
  assert.equal(ranked[0].keys.length, 2)
})

test('cleanup keeps the live, newest and recently written generations', () => {
  const now = 10 * 3600_000
  const ranked = [9.9, 9.8, 5, 4, 3, 2].map((h, i) => ({ path: `mirro/${i}`, lastWrite: h * 3600_000, keys: [] }))
  assert.deepEqual(staleGenerations(ranked, { current: 'mirro/0', now }).map(g => g.path), ['mirro/4', 'mirro/5'])
  assert.deepEqual(staleGenerations(ranked, { current: 'mirro/5', now, keep: 0 }).map(g => g.path), ['mirro/2', 'mirro/3', 'mirro/4'])
  assert.notEqual(newGeneration(1), newGeneration(1))
})
