# Mirro architecture

```mermaid
flowchart LR
  subgraph Browser
    UI[React UI + Canvas 2D] <--> Doc[Y.Doc + per-user undo]
    Doc <--> IDB[(IndexedDB, offline)]
  end
  Doc <-->|"wss /sync"| API[API + gateway<br/>auth, roles, comments, versions, eval hooks]
  UI -->|"REST /api"| API
  API <-->|ws proxy + internal HTTP| Sync[Sync service x N<br/>rooms, role checks, compaction]
  Sync <-.->|"pub/sub when N > 1"| Redis[(Redis)]
  API -->|"ai_jobs row"| DB[(SQLite, WAL)]
  Worker[AI worker<br/>built-in engine or Claude] -->|claims job, reports progress| DB
  Worker -->|one tagged transaction| Sync
  Sync -->|snapshots + updates| DB
  DB -->|Litestream, about every second| B2[(Backblaze B2)]
```

## Services

| Service | Process | Responsibility |
|---|---|---|
| **Web client** | static files served by the API | React UI and a Canvas 2D engine. Keeps its own Y.Doc, saved to IndexedDB for offline use, and syncs it through `y-websocket`. |
| **API / gateway** | `apps/api` | Auth (JWT), workspaces, boards, roles, share links, comments, mentions, notifications, version history, AI job submission and the eval hooks. Serves the client and proxies `/sync/*` websockets to the sync instances (round-robin). |
| **Sync service** (×N) | `apps/sync` | Holds one in-memory Y.Doc per active board ("room"). Speaks the y-protocols sync and awareness protocol, checks roles on every incoming update, persists updates, compacts, saves versions, and fans out to other instances through Redis. Exposes an internal HTTP API (shared-secret header) that the API and worker use to apply edits to the same document. |
| **AI worker** | `apps/worker` | Takes queued jobs from the `ai_jobs` table, reports progress, calls Claude or the built-in engine, lays the result out on the canvas and applies it through the sync service as one transaction. |
| **Persistence** | SQLite (WAL) | Relational tables for users, roles, comments and jobs. Board content is stored as Yjs binary: a snapshot plus incremental updates, and versions. |

The REST object hooks never write to a separate store. `POST /objects` becomes an internal call to `ops`, which runs `applyOps()` on the room's Y.Doc. That produces a normal Yjs update, which is broadcast to the sockets and persisted, exactly like an edit made in a browser.

## Data model (Yjs)

```
Y.Doc
├─ objects : Y.Map<id, Y.Map<field, value>>   type,x,y,w,h,text,color,stroke,from,to,parent,z,aiRun,…
└─ aiRuns  : Y.Map<jobId, {kind,label,created[],before{id:{field:old}},reverted}>
```

Relational tables (SQLite, defined in `packages/shared/src/db.js`):

| Tables | Holds |
|---|---|
| `users`, `workspaces`, `workspace_members` | Accounts and workspace roles |
| `boards`, `board_members`, `share_links` | Boards, board-level roles, revocable links that carry a role |
| `board_snapshots`, `board_updates`, `board_versions` | Board content as Yjs binary (see below) |
| `comments`, `notifications` | Threads on a board or an object, mentions and replies |
| `ai_jobs` | Queue, progress and result of each AI job |

## How the CRDT resolves a conflict

* **Different fields of the same object.** Each object is its own nested `Y.Map`. If Alice moves a sticky (`x`, `y`) while Bob retypes it (`text`), the two changes touch different keys, so **both survive**.
* **The same field.** A `Y.Map` key is a last-writer-wins register. Every write is an item with an ID `(clientID, clock)`. Writes made concurrently are ordered deterministically: Yjs integrates them by their position, using the clock and then the clientID as the tie-break. Every replica applies the same rule, so all of them pick the **same winner** without any coordination. `crdt.test.js` checks that three replicas converge.
* **Delete against a concurrent edit.** Deleting the object's entry in the top-level map wins. The concurrent edit lands inside a map that is no longer reachable, so no ghost object appears. Deleting a shape also deletes connectors attached to it, in the same transaction.
* **Ordering.** Yjs updates are commutative and idempotent. Updates can therefore arrive in any order, more than once, or from two sync instances, and replicas still converge.

## Offline and reconnect

The browser saves its document to IndexedDB (`y-indexeddb`) and connects only after the local state has loaded. Edits made offline go into the local document. On reconnect, the y-protocols handshake runs: the client sends its state vector (step 1), the server replies with only the missing updates (step 2), and the reverse happens in the same way. Each side receives exactly the edits it lacks, and the CRDT merges them. `realtime.test.js` covers this with an "offline edits merge cleanly" case.

## How snapshots and updates are stored

* **Write path.** Every update the room sees is appended as one row in `board_updates(id, board_id, data)`. With several instances, an instance persists only the updates it received itself. Updates that arrive from another instance through pub/sub are not written again.
* **Read path (loading a room).** The server reads `board_snapshots.data` plus every row in `board_updates` with an id greater than the snapshot's `upto_id`, merges them with `Y.mergeUpdates`, and applies the result. A cold load of 2,000 objects takes about 120 ms.
* **Compaction.** This runs every 200 updates (`COMPACT_EVERY`) and when a room unloads. Inside one SQL transaction it merges the snapshot and pending updates **read from the database** (not from memory, so it is safe while several instances are appending), re-encodes them through a Y.Doc so deleted content is garbage-collected, upserts the snapshot with the new `upto_id`, and deletes the folded rows.
* **Versions.** `board_versions` stores full encoded states. They are saved automatically every 5 minutes if the board changed, when a room unloads, and on demand. Each board keeps at most 200 auto versions.
* **Restore.** Restoring never rewinds CRDT history, because peers would fight it. The server first saves the current state as "Before restore", then compares the live document with the chosen version and emits the deletes, creates and field sets needed to make them equal, all as **one forward transaction**. Peers receive it as an ordinary update, and object ids are kept.

## How an AI edit stays undoable for everyone

1. Clicking *Cluster* sends `POST /api/boards/:id/ai/cluster` and inserts a job with status `queued`. The worker claims it with an atomic `UPDATE … RETURNING`, and progress events are pushed to every browser on the board.
2. The worker computes the result, using Claude with a structured-output schema or the built-in engine, and turns it into ops: create frames, then move notes into them. It sends them to the sync service with `ai: {id: jobId}`.
3. The sync service applies **all ops in one Yjs transaction** with origin `ORIGIN_AI`. In the same transaction it records `aiRuns[jobId] = {created:[…], before:{id:{x,y,parent,…}}}`.
4. That update goes out on a dedicated message type, `MSG_AI_UPDATE` (20), instead of the normal sync message. Every client applies it with its local `AI_ORIGIN`, and every client's `Y.UndoManager` tracks that origin. So **whoever is online can press Ctrl+Z**, and the undo is itself an ordinary forward CRDT edit that syncs to everyone. Capture boundaries are cut before and after, so the AI result is exactly one undo step.
5. People who were offline, or who reload later, no longer have the AI update on their undo stack. For them the AI panel has a **Revert** button (also `POST /ai/runs/:id/revert`). It uses `aiRuns` to delete what the run created and restore the field values it overwrote, again as one forward transaction. Because this reads data stored in the document rather than any user's local stack, it works for anyone, at any time, on any replica.

## Trade-offs

| Choice | Why | What it costs |
|---|---|---|
| One last-writer-wins value per field, including note text | Simple, predictable, and small to store | Two people typing in the **same** note at once: one version wins. `Y.Text` would merge by character. |
| SQLite instead of Postgres | No database server to run, and very fast on one machine | All services must share one machine's disk. Sync instances on separate machines would need Postgres. |
| Streaming the database to object storage | Makes free hosting without a disk safe across restarts | A crash can lose about the last second. During a deploy, REST-only edits sent to the old instance after the new one has restored are lost; open browsers resend theirs. |
| All services in one container, as separate processes | Free to host, and each service can still be split out | They share one small CPU, and scale together. |
| Rule-based AI on the live app | No API cost, always available, deterministic tests | Simpler output than a language model. The Claude engine is in the code but has not been tested with a real key. |
| Role changes checked on every request, but only at connect time for sockets | No database read per keystroke | A demoted user's open socket keeps its old role until it reconnects. |
| Board state fetched over HTTP before the websocket syncs | A 2,000-object board appears after fewer round trips | One extra request per board open. |

## Permissions

* **API.** The `boardAccess(level)` middleware resolves the effective role on every request. That is the higher of the board-level role and the workspace-level role. Viewers can only read. Commenters can also comment. Editors can also edit content, use the AI features and restore versions. Owners can also manage members, share links and deletion.
* **Websocket.** The token is verified during the HTTP upgrade, and users without a role get a 401 or 403. For each connection the sync service drops `SyncStep2` and `Update` messages from viewers and commenters, so a modified client still cannot write. Awareness (cursors) is still allowed for them.
* **Internal API.** It requires the `x-internal-secret` header. Only the API and the worker call it.

## Scaling realtime across instances

With `REDIS_URL` set, `start-all` runs two sync instances and the gateway spreads socket connections across them round-robin, so two people on the same board can be on different instances. Each room subscribes to `mirro:board:<id>` and publishes the updates, awareness changes and events that it originates. Peer instances apply them with a remote origin, which means they broadcast them but do not persist them again. Yjs idempotence makes the duplicate-on-subscribe race harmless. `realtime.test.js` covers this through the in-process bus (`pubsub: 'memory'`), which uses the same code path as Redis.

## Performance notes (G2)

* Rendering runs in a `requestAnimationFrame` loop that only redraws when something changed. React does not re-render on pointer moves.
* Objects outside the viewport, plus a margin, are culled.
* Wrapped text is cached by text, width and font size. Text too small to read is drawn as bars instead of glyphs.
* Below 30% zoom, every shape is batched into one `Path2D` per fill colour, which cuts thousands of draw calls to about five. Measured with 2,000 objects: about 2 ms per frame at 10% zoom with 1,600 objects visible, and about 1 ms at 100%.
* Drag writes are batched to one transaction per frame.
* Cursor awareness updates are throttled to 25 per second.
