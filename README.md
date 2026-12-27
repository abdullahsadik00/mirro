# Mirro: a realtime collaborative whiteboard with an AI facilitator

**Live app: https://mirro-murc.onrender.com** (free hosting: if it has been idle, the first visit takes about a minute)

Mirro is an infinite canvas where many people edit at once without conflicts. Offline edits merge cleanly when you reconnect. An AI facilitator clusters sticky notes into themes, turns text into diagrams, summarises the board and reviews system designs. Every AI result lands as a normal, undoable CRDT edit.

```
 Browser (React + Canvas 2D)  ──ws /sync──►  API gateway :PORT ──proxy──►  Sync service ×N  ◄──Redis pub/sub──►  Sync service
   Y.Doc + IndexedDB (offline)               auth, roles, boards,          Yjs rooms, presence,
   UndoManager per user                      comments, versions,           snapshots + updates
                                             AI jobs, eval hooks           (SQLite, WAL)
                                                   │ ai_jobs table                 ▲
                                                   ▼                               │ internal HTTP (ops)
                                              AI worker  ── Claude (claude-opus-5-5) or the built-in engine
```

Architecture details and answers to the walkthrough questions are in [ARCHITECTURE.md](ARCHITECTURE.md).

## Test logins

Four accounts share a demo board called "Product feedback". Sign in at https://mirro-murc.onrender.com/login. They are public, so anyone may have changed the board, and they exist only while `EVAL_HOOKS=1`.

| Role | Email | Password |
|---|---|---|
| Owner | `owner@demo.mirro.test` | `mirro-demo` |
| Editor | `editor@demo.mirro.test` | `mirro-demo` |
| Commenter | `commenter@demo.mirro.test` | `mirro-demo` |
| Viewer | `viewer@demo.mirro.test` | `mirro-demo` |

## Quick start

Requires **Node 22.13+** (it uses the built-in `node:sqlite`; developed on Node 26).

```bash
npm install
npm run build                     # builds the web client into apps/web/dist
EVAL_HOOKS=1 npm start            # sync + API/gateway + AI worker on http://localhost:4000
```

* For development, run `npm run dev`. It starts the backend services plus Vite with hot reload on http://localhost:5173, and the eval hooks are on.
* For tests, run `npm test`. That runs 37 tests: the CRDT logic, the API and roles, realtime, offline merging, the multi-instance setup, persistence and performance, backups, and the AI features.
* For a harness-style load test against a running server, run `npm run eval:smoke -- http://localhost:4000`.

On PowerShell, set environment variables like this: `$env:EVAL_HOOKS=1; npm start`.

### AI configuration

| `MIRRO_AI` | Behaviour |
|---|---|
| `auto` (default) | Uses Claude when Anthropic credentials are present (`ANTHROPIC_API_KEY`, or a profile from `ant auth login`). Otherwise it uses the built-in engine. |
| `claude` | Always calls Claude. If a call fails, it falls back to the built-in engine. |
| `fallback` | Uses only the deterministic built-in engine: TF-IDF k-means clustering, templates and `A -> B` parsing for diagrams, and extractive summaries. Tests and CI use this mode. |

The model is `claude-opus-5-5` (set `MIRRO_AI_MODEL` to change it). Calls use structured outputs (Zod schemas) and the server-side refusal fallback (`fallbacks: "default"`).

### Test hooks (enable with `EVAL_HOOKS=1`)

* `POST /api/eval/session` returns `{board_id, owner_token, editor_token, commenter_token, viewer_token}`.
* `GET /api/boards/{id}/objects` returns `{objects:[{id,type,x,y,w,h,text,...}]}`.
* `POST /api/boards/{id}/objects` takes `{type,x,y,w,h,text}` and returns `{id}`.
* `PATCH /api/boards/{id}/objects/{oid}` updates fields.

All of these take `Authorization: Bearer <token>`. They apply edits to the **same Yjs document** the browsers sync, so changes appear live.

To open a board in a browser as a specific test user, go to `/b/{board_id}?token={token}`.

## Features

| Area | What's there |
|---|---|
| **M1 Workspaces and permissions** | Email and password auth (scrypt, JWT). Workspaces with members, and boards. Roles are owner, editor, commenter and viewer, at workspace or board level. Share links can be created with a role and revoked. Roles are enforced in the API **and** on the websocket: read-only sockets can't write. |
| **M2 Canvas** | Infinite pan and zoom: wheel or pinch to zoom, hold Space or drag with the hand tool to pan. Sticky notes, rectangles, ellipses, text, connectors (attached or free) and frames. Click, Shift-click or marquee to select; drag to move (frames carry their contents); resize from the corners; edit text inline. Also copy, paste, duplicate, layer order, colours and arrow-key nudging. Each user has their own undo and redo (Ctrl+Z / Ctrl+Shift+Z). |
| **M3 Realtime** | Yjs CRDT over websockets. Live cursors with names, remote selections and presence avatars. Offline edits are kept in IndexedDB and merged on reconnect, with automatic reconnect and backoff. |
| **M4 Persistence and history** | Every update is appended to the database, then compacted into a snapshot every 200 updates and when a board goes idle. Versions are saved automatically every 5 minutes and when a board goes idle, or manually. Restoring a version is a forward CRDT edit. A 2,000-object board cold-loads in about 120 ms on the server and about 160 ms for client sync (see tests). |
| **M5 Comments** | Threads on objects or on the board, with replies and resolve. @mentions autocomplete. Notifications are stored in the database, pushed live over the socket, and shown in the bell menu. Comment-count badges appear on objects. |
| **M6 AI** | Clustering, text to diagram, summary with action items, and design critique. Jobs run asynchronously with live progress. Each result is one AI-tagged CRDT transaction: it syncs to everyone, anyone online can undo it with Ctrl+Z, and anyone can revert it later from the AI panel. |
| **G1** | Export the board or the selection as PNG, SVG or PDF. Templates: retrospective, user journey and brainstorm. |
| **G2** | Canvas renderer with viewport culling, cached text layout, level-of-detail drawing and batched fills when zoomed out. With 2,000 objects, a frame takes about 2 ms at 10% zoom (1,600 objects visible) and under 1.5 ms at 100%. |
| **Bonus** | Voice to sticky notes (Web Speech API). AI "critique my system design" leaves comments. Realtime scales across two or more sync instances using Redis pub/sub (`REDIS_URL`), and a test covers the in-process equivalent. |

### Feature status

| Item | Status | Checked by |
|---|---|---|
| M1 Workspaces and permissions | Done | Automated tests, live load test with all four roles |
| M2 Canvas | Done | Browser |
| M3 Realtime | Done | Automated tests, live test with two clients including an offline merge |
| M4 Persistence and history | Done | Automated tests, live redeploy. A 2,000-object board opened in 1.5 to 1.8 s in four of five live browser runs from India (3.4 s in the other); the server is in the US. |
| M5 Comments | Done | Automated tests, browser |
| M6 AI facilitator | Done with the built-in engine | Automated tests, live. The Claude engine has not been tested with a real key. |
| G1 Export and templates | Done | Browser |
| G2 Smooth at 2,000 objects | Done | Draw times measured in a browser |
| Bonus: voice to sticky | Done | By hand, with a microphone |
| Bonus: design critique | Done | Automated tests, live |
| Bonus: two sync instances | Done, not enabled on the live app | Automated test using an in-process bus, not a real Redis server |

Known limits: text typed into the same note by two people at once is last-writer-wins, and a role change reaches an open socket only when it reconnects.

## Deploy

The `Dockerfile` builds one image that runs every service as its own process. Its entrypoint, `scripts/start-cloud.js`, works with or without a persistent disk.

**Free (Render + Backblaze B2).** `render.yaml` uses Render's free plan, which wipes local files on every restart. [Litestream](https://litestream.io) streams each database change to a B2 bucket about once a second, and the entrypoint restores it on start.

1. In Backblaze B2, create a **private** bucket and an application key with read and write access to only that bucket.
2. In Render, choose **New > Blueprint**, pick this repo, and fill in `BACKUP_BUCKET`, `BACKUP_ENDPOINT` (such as `s3.us-west-004.backblazeb2.com`), `BACKUP_KEY_ID` and `BACKUP_APP_KEY`.
3. Point a free uptime monitor at `/api/health` every 5 minutes, because free services sleep after 15 idle minutes.

Each start writes to its own backup folder, so the old and new instances can overlap during a deploy without corrupting each other. Edits made on the old instance after the new one has restored are not in the new database. Open browsers send theirs again when they reconnect; edits made only through the REST API in that window are lost.

**With a disk (Fly.io, Railway, a VM).** Mount a volume at `/data`, leave `BACKUP_*` unset, and set `EVAL_HOOKS=1`, `JWT_SECRET` and `INTERNAL_SECRET`.

CI builds the image and runs `scripts/docker-e2e.js`, which kills, stops and overlaps containers and checks that the boards survive.

Environment variables are listed in `.env.example`.

## Repo layout

```
packages/shared   board model (Yjs schema, ops, AI-run revert, restore), roles, protocol, db, jwt, sync client
apps/sync         realtime sync service: rooms, ws protocol + permission checks, persistence/compaction, pub/sub
apps/api          REST API + gateway (static client, ws proxy, eval hooks)
apps/worker       AI worker: job queue, Claude client, offline engine, canvas layout
apps/web          React UI + canvas engine (controller.js, render.js), offline session (session.js)
tests             node:test suites that boot the real services in-process
scripts           start-all (process supervisor), dev, eval-smoke
```

## AI usage log

Mirro was built with **Claude Code** (Claude Opus models), and every commit it made is marked `Co-Authored-By: Claude`.

| Step | What the AI did | What the author did |
|---|---|---|
| Design and build | Proposed the architecture and wrote the code, tests and docs from the problem statement | Supplied the brief and directed the work |
| Repository | Committed and pushed | Created the repository |
| Free hosting | Added Litestream backups, `render.yaml` and the CI container test | Required everything to be free; set up Backblaze, Render and uptime monitoring |
| First live deploy | Diagnosed `database is locked` from the deploy log, reproduced it in a test and fixed it | Ran the deploy and supplied the logs |
| Live checks | Load, sync, AI and restore tests; sped up opening large boards | Tested voice notes with a microphone |

AI mistakes caught along the way: a startup race that crashed the first deploy, AI diagrams landing on top of existing notes, and an overlapping template title.

**AI inside the product:** the live app uses the built-in rule-based engine and makes no model calls. See [AI configuration](#ai-configuration).
