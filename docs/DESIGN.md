# tasker — Technical Design Document

## Table of Contents

1. [Goals and Principles](#goals-and-principles)
2. [System Overview](#system-overview)
3. [Workspace & Shared Core Architecture](#workspace--shared-core-architecture)
4. [Backend: Nextcloud](#backend-nextcloud)
   - [CalDAV Task Storage](#caldav-task-storage)
   - [WebDAV Recipe Storage](#webdav-recipe-storage)
   - [Authentication](#authentication)
   - [CORS Configuration](#cors-configuration)
5. [PWA Client](#pwa-client)
   - [Technology Stack](#pwa-technology-stack)
   - [Application Structure](#pwa-application-structure)
   - [CalDAV Data Flow](#caldav-data-flow)
   - [Offline Storage with IndexedDB](#offline-storage-with-indexeddb)
   - [Service Worker and Background Sync](#service-worker-and-background-sync)
   - [Conflict Resolution](#conflict-resolution)
6. [Fitbit Client](#fitbit-client)
   - [Watch App](#watch-app)
   - [Companion App](#companion-app)
   - [Bluetooth Communication Protocol](#bluetooth-communication-protocol)
   - [Watch-side Caching and Sync](#watch-side-caching-and-sync)
7. [Data Model](#data-model)
   - [Task (VTODO)](#task-vtodo)
   - [Category Order & Auto-Categorization](#category-order--auto-categorization)
   - [Recipe (Markdown over WebDAV)](#recipe-markdown-over-webdav)
8. [Sync Protocol](#sync-protocol)
9. [Security Considerations](#security-considerations)

---

## Goals and Principles

| Principle | Rationale |
|---|---|
| **Local-first** | The app must be usable without an internet connection. Changes made offline are queued and replayed when connectivity is restored. |
| **Bring-Your-Own-Backend** | No proprietary server. The user's Nextcloud instance is the single source of truth. |
| **Open standards** | Tasks are stored as iCalendar `VTODO` objects via CalDAV. Any CalDAV-aware tool can read and edit the data. |
| **Minimal dependencies** | The PWA is built with plain HTML/CSS/TypeScript and Vite. No heavyweight framework is introduced unless clearly justified. |
| **Privacy by default** | Credentials are stored only in the user's own browser using the Web Crypto API for encryption. They never leave the device. |

---

## System Overview

```
┌─────────────────────────────────────────────┐
│               Nextcloud Instance             │
│  ┌──────────────┐   ┌──────────────────────┐ │
│  │  CalDAV       │   │  WebDAV              │ │
│  │  (VTODO tasks)│   │  (Markdown recipe files) │ │
│  └──────────────┘   └──────────────────────┘ │
└───────────────────────────┬─────────────────┘
                            │ HTTPS + Basic Auth
               ┌────────────┴────────────┐
               │                         │
    ┌──────────▼──────────┐   ┌──────────▼──────────┐
    │  PWA (browser)      │   │  Fitbit Companion    │
    │  TypeScript / Vite  │   │  (smartphone JS)     │
    │  Service Worker     │   │  ┌──────────────┐   │
    │  IndexedDB          │   │  │ Bluetooth BLE│   │
    └─────────────────────┘   │  └──────┬───────┘   │
                              └─────────┼────────────┘
                                        │ Messaging API
                              ┌─────────▼───────────┐
                              │  Fitbit Watch App    │
                              │  (Versa 2 UI / JS)   │
                              │  File Storage API    │
                              └─────────────────────┘
```

---

## Workspace & Shared Core Architecture

Both the PWA and Fitbit clients live in a unified root npm workspace so domain models, CalDAV/iCalendar logic, grocery aisle sorting, and local-copy sync infrastructure are implemented once and shared across runtimes:

```text
tasker/
├── package.json              # Root npm workspaces & unified build/test commands
├── packages/
│   ├── core/                 # @tasker/core — runtime-agnostic domain, VTODO, CalDAV, sync
│   │   ├── src/watch/        # @tasker/core/watch — ES5-compiled watch-safe subset
│   │   └── src/              # @tasker/core — ES2015-compiled full core
│   └── mock-caldav/          # @tasker/mock-caldav — shared stateful mock CalDAV/WebDAV server
├── web/                      # @tasker/web — PWA client (Vite + IndexedDB + Service Worker)
└── fitbit/                   # @tasker/fitbit — Versa 2 Watch App, Companion, Settings
```

### Runtime Boundary Split

The Fitbit Versa 2 (`mira`) requires `@fitbit/sdk ~4.3.0`, whose bundler (`rollup` + `typescript 4.2` + `terser`) compiles device code to **ES5** (JerryScript sandbox, very tight memory budget, no `fetch`/DOM) and companion/settings code to **ES2015**. To support all three targets cleanly without duplicating code:

| Entry Point | Target | Consumers | Contents |
|---|---|---|---|
| `@tasker/core/watch` | ES5 ESM (`lib: ["ES5"]`) | Fitbit Watch App, Fitbit Companion, PWA | `CompactTask`, Watch↔Companion protocol types, `sortTasksByCategory`, watch-side merge/reconciliation helpers |
| `@tasker/core` | ES2015 ESM (no DOM/Node globals) | PWA, Fitbit Companion, Vitest | Canonical `Task` & config models, lossless `VTODO` parser/serializer, runtime-agnostic XML + CalDAV/WebDAV clients (injectable `fetch`), storage-agnostic `TaskStore` / `SyncQueueStore` / `SyncEngine` & conflict resolution |

Each platform provides a thin storage and UI adapter:
- **PWA (`web/`):** IndexedDB storage adapter + Service Worker Background Sync + responsive web UI.
- **Fitbit Companion (`fitbit/companion/`):** `@tasker/core` CalDAV client + `settingsStorage` credentials + Bluetooth messaging bridge (`fitbit-asap` / file-transfer).
- **Fitbit Watch (`fitbit/app/`):** `@tasker/core/watch` + Fitbit File Storage (`fs`) cache/offline queue + SVG widget UI (`resources/`).

---

## Backend: Nextcloud

### CalDAV Task Storage

Nextcloud ships a built-in CalDAV server (via the **Tasks** and **Calendar** apps). Tasks are stored as `VTODO` components inside iCalendar (`.ics`) objects.

**CalDAV base URL pattern:**
```
https://<nextcloud-domain>/remote.php/dav/calendars/<username>/
```

Each grocery list is a separate CalDAV **calendar** collection. Within a collection, each task is an individual resource identified by a `UID`.

**Key CalDAV operations used:**

| HTTP Method | Purpose |
|---|---|
| `PROPFIND` (depth 1) | List all calendars for a user |
| `MKCALENDAR` / `MKCOL` | Create a new `VTODO` task list calendar (`MKCALENDAR` with RFC 5689 extended `MKCOL` fallback for CORS proxies that allow `MKCOL` only) |
| `REPORT` (calendar-query) | Fetch all `VTODO` components from a calendar |
| `PUT` | Create or update a single task (`/dav/calendars/<user>/<cal>/<uid>.ics`) |
| `DELETE` | Remove a task |
| `PROPFIND` (CTag / ETag) | Detect whether the collection has changed since the last sync |

**Sync token / CTag strategy:**

1. On first load, fetch the collection `CTag` and store it in IndexedDB alongside all tasks.
2. On subsequent syncs, compare the stored `CTag` to the server value.
3. If changed, issue a `calendar-query` REPORT to fetch updated resources and reconcile with the local store.

### WebDAV Recipe Storage

Recipes (what to cook for the week) are stored as Markdown (`.md`) files under a user-configured WebDAV folder. The folder path is provided by the user during the initial authentication / settings step (stored as part of the tasker config JSON, see [Authentication](#authentication)). This allows the user to choose any location in their Nextcloud Files hierarchy.

Example path (user-configurable):
```
https://<nextcloud-domain>/remote.php/dav/files/<username>/<configured-path>/recipes/
```

Each recipe is a Markdown file named `<recipe-slug>.md`. Recipes are authored and edited directly in Nextcloud (e.g., using the Nextcloud Text app or any WebDAV client). The PWA only **reads** recipe files — it does not create or modify them. When the user wants to add a recipe's ingredients to the grocery list, the PWA fetches the Markdown file, parses the ingredient list, and converts each item into a VTODO task.

### Authentication

Authentication uses **HTTP Basic Auth** with a Nextcloud **App Password** (not the user's main password). App Passwords can be revoked individually and are scoped to a single application.

During the initial setup flow the user provides:
- Nextcloud URL
- Username
- App Password
- **Tasker config JSON path** — the WebDAV path to a `tasker-config.json` file in their Nextcloud Files, e.g. `Notes/tasker-config.json`. This file stores user preferences such as the recipes folder path, category order, and default calendar. Storing the config path at auth time means new devices (PWA, Fitbit Companion) can discover all other settings by reading a single known file on Nextcloud. If the configured file does not exist yet (`404 Not Found`), the PWA offers a one-click **Create config file** prompt that writes an initial JSON config (creating any missing parent folders via WebDAV `MKCOL`).

Credentials are stored client-side in IndexedDB and persist across sessions — the user does not need to re-enter them on every load. They are never transmitted to any server other than the user's own Nextcloud.

### CORS Configuration

The PWA and Nextcloud live on different origins. Browsers enforce the Same-Origin Policy, blocking cross-origin `PROPFIND` / `REPORT` / `PUT` requests by default.

**Solution:** The [WebAppPassword](https://apps.nextcloud.com/apps/webapppassword) Nextcloud app injects the necessary CORS response headers (`Access-Control-Allow-Origin`, `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers`) for the CalDAV and WebDAV endpoints.

Required headers added by WebAppPassword:
```
Access-Control-Allow-Origin: https://<pwa-origin>
Access-Control-Allow-Methods: GET, POST, PUT, DELETE, PROPFIND, REPORT, OPTIONS, MKCOL, MOVE, COPY
Access-Control-Allow-Headers: Authorization, Content-Type, Depth, Prefer, If-Match, If-None-Match
Access-Control-Expose-Headers: ETag, DAV
Access-Control-Allow-Credentials: true
```

---

## PWA Client

### PWA Technology Stack

| Layer | Technology |
|---|---|
| Language | TypeScript |
| Bundler | Vite |
| Markup / Styles | Plain HTML + CSS custom properties |
| Local DB | IndexedDB (via a thin typed wrapper) |
| Offline sync | Service Worker + Background Sync API |
| CalDAV parsing | Custom iCalendar parser (no external dependency) |
| Testing | Vitest + Playwright |

### PWA Application Structure

```
web/
├── index.html
├── src/
│   ├── main.ts              # Entry point; bootstraps app
│   ├── auth.ts              # Credential storage and Basic Auth helpers
│   ├── caldav/
│   │   ├── client.ts        # Raw CalDAV HTTP methods (PROPFIND, REPORT, PUT, DELETE)
│   │   ├── parser.ts        # iCalendar → internal task model
│   │   └── serializer.ts    # Internal task model → iCalendar string
│   ├── db/
│   │   ├── index.ts         # IndexedDB open/upgrade
│   │   ├── tasks.ts         # Task CRUD against IndexedDB
│   │   └── sync-queue.ts    # Pending-change queue for offline support
│   ├── sync/
│   │   ├── sync-engine.ts   # Orchestrates fetch → diff → persist → queue flush
│   │   └── conflict.ts      # Last-write-wins conflict resolution
│   ├── ui/
│   │   ├── app.ts           # Root component; routing
│   │   ├── list-view.ts     # Grocery list sorted by aisle
│   │   ├── task-editor.ts   # Add / edit task form
│   │   └── settings.ts      # Nextcloud connection settings
│   └── sw/
│       └── service-worker.ts  # Installs, caches assets, registers sync events
├── vite.config.ts
└── package.json
```

### CalDAV Data Flow

```
Browser tab
   │
   ├─ On load ──────────────────────────────────────────────────────────────────┐
   │   1. Read tasks from IndexedDB (renders instantly, offline-safe)           │
   │   2. If online: start background sync                                      │
   │                                                                            │
   ├─ Background sync ──────────────────────────────────────────────────────────┤
   │   1. PROPFIND collection → compare CTag to stored value                   │
   │   2. If changed: REPORT calendar-query → get all VTODO ETags + data       │
   │   3. Diff against local store (by UID + ETag)                              │
   │   4. Write new/changed tasks to IndexedDB                                 │
   │   5. Delete locally cached tasks that are gone from server                │
   │   6. Store new CTag                                                        │
   │                                                                            │
   └─ User creates/edits/deletes a task ───────────────────────────────────────┤
       1. Write change to IndexedDB immediately (optimistic update)             │
       2. Enqueue change in sync-queue (IndexedDB)                              │
       3. If online: flush queue immediately via PUT / DELETE                   │
       4. If offline: Service Worker registers a `sync` event; queue is        │
          flushed when connectivity is restored                                 │
```

### Offline Storage with IndexedDB

**Database name:** `tasker-db`

**Object stores:**

| Store | Key | Indexes | Description |
|---|---|---|---|
| `tasks` | `uid` (string) | `calendarId`, `categories`, `status` | Cached VTODO tasks |
| `calendars` | `id` (string) | — | Calendar collections + CTag |
| `sync-queue` | auto-increment | `status` | Pending create/update/delete operations |
| `credentials` | `"default"` | — | Encrypted Nextcloud credentials |
| `recipes` | `slug` (string) | — | Cached recipe Markdown content |

### Service Worker and Background Sync

The Service Worker (`sw/service-worker.ts`) is responsible for:

1. **Asset caching** — on `install`, pre-caches all Vite-built assets so the app shell loads instantly offline.
2. **Sync event handler** — listens for the `sync` event with the tag `caldav-flush`. When fired, it dequeues all pending operations from IndexedDB and replays them against Nextcloud CalDAV.
3. **Network-first for CalDAV** — CalDAV PROPFIND/REPORT requests bypass the cache and always go to the network; a failure falls back to the IndexedDB snapshot.

**Sync tag registration:**

```typescript
// Registered by the main thread whenever a change is queued while offline
navigator.serviceWorker.ready.then(reg => {
  reg.sync.register('caldav-flush');
});
```

### Conflict Resolution

tasker uses a **last-write-wins** strategy based on the CalDAV `ETag` and iCalendar `LAST-MODIFIED` property:

1. A `PUT` is sent with an `If-Match: <stored-etag>` header.
2. If the server returns `412 Precondition Failed`, a fresh copy is fetched from the server.
3. The server version is shown to the user with a diff indicator; the user can choose which version to keep (or the local version overwrites if in "auto" mode).

---

## Fitbit Client

### Watch App

The Watch App runs inside the Fitbit OS JavaScript sandbox on the Versa 2 device. It is responsible solely for rendering the UI and handling user input.

**Key responsibilities:**
- Display task lists sorted by aisle/category.
- Allow tapping an item to toggle its `completed` state.
- Show a "syncing" indicator while waiting for a Companion response.
- Persist the current task list to the Fitbit **File Storage API** for offline access.

**Technology:**
- Fitbit SDK (JavaScript + SVG-based UI)
- File Storage API for local persistence
- Messaging API for Companion communication

### Companion App

The Companion App runs on the paired smartphone (iOS or Android) inside the Fitbit mobile app. It has full network access.

**Key responsibilities:**
- Receive task-fetch and task-update requests from the watch via the Messaging API.
- Translate these into CalDAV HTTP requests against the user's Nextcloud.
- Parse the iCalendar response, extract the minimal task payload (uid, summary, categories, status), and send it back to the watch as a compact JSON message.

**Technology:**
- Fitbit Companion SDK (JavaScript)
- `fetch` API for HTTP requests
- iCalendar parser (shared module with PWA where possible)

### Bluetooth Communication Protocol

All messages between Watch App and Companion App use the Fitbit **Messaging API** (`peerSocket` / `fitbit-asap`). Messages are plain JSON objects kept within Fitbit's message byte budget (task lists exceeding ~900 bytes are chunked into `TASKS_CHUNK` messages and reassembled on the watch via `@tasker/core/watch`).

**Message types:**

```typescript
// Watch → Companion: request available VTODO task lists
{ type: "FETCH_LISTS" }

// Companion → Watch: deliver available lists + shared category order
{ type: "LISTS_PAYLOAD"; calendars: CompactCalendar[]; defaultCalendarHref?: string; categoryOrder?: string[] }

// Watch → Companion: request a specific task list
{ type: "FETCH_TASKS"; calendarHref?: string }

// Companion → Watch: deliver a task list (or chunked via TASKS_CHUNK)
{ type: "TASKS_PAYLOAD"; tasks: CompactTask[]; calendarHref?: string; categoryOrder?: string[] }

// Watch → Companion: toggle a task's completion (includes watch-side timestamp)
{ type: "UPDATE_TASK"; uid: string; completed: boolean; calendarHref?: string; updatedAt?: number }

// Companion → Watch: confirm persistence (or report winning server state if server was newer)
{ type: "UPDATE_ACK"; uid: string; calendarHref?: string; completed?: boolean; etag?: string; lastModified?: number }

// Companion → Watch: report an error
{ type: "ERROR"; message: string }

// Compact representations sent over Bluetooth
interface CompactCalendar {
  href: string;
  displayName: string;
}

interface CompactTask {
  uid: string;
  summary: string;
  categories: string[];   // aisle tags
  completed: boolean;
  etag?: string;
  lastModified?: number;  // UTC epoch ms from CalDAV LAST-MODIFIED
}
```

### Watch-side Multi-List Storage and Timestamp Reconciliation

The watch persists both the list catalog and each loaded list's tasks + unsynced local toggles using the **Fitbit File Storage API** (`fs.writeFileSync` / `fs.readFileSync` with native `"cbor"` encoding and direct named `fs` imports so `@fitbit/sdk` Rollup avoids `_interopNamespace` wrappers on JerryScript native modules):

- `t-lists.cbor` — stores `{ calendars, activeCalendarHref, categoryOrder }` (with read fallback for legacy `tasker-lists.json` / `tasker-cache.json`).
- `t-<hash>.cbor` — one short 15-character file per loaded calendar storing `{ calendarHref, tasks, pending, lastSyncedAt, categoryOrder }`, where `pending` records unsynced local toggles `{ uid, completed, updatedAt }`.

On startup:
1. Immediately read `t-lists.cbor` (and the remembered list's `t-<hash>.cbor`) and render the top-level task list right away before Bluetooth finishes connecting.
2. In the background once connected, send `FETCH_TASKS` for the remembered list (only sending `FETCH_LISTS` when the list catalog is empty or the user opens the Lists sub-view).
3. When `TASKS_PAYLOAD` / `TASKS_CHUNK` arrives, run `reconcileWatchTasks(serverTasks, pending)` from `@tasker/core/watch`:
   - If the server's `lastModified >= pending.updatedAt`, **the newer server change wins** — the watch updates its display to the server's state and discards the stale pending toggle.
   - If the local watch toggle is strictly newer (`pending.updatedAt > server.lastModified`, or server has no `lastModified`), the watch preserves its local toggle and pushes `UPDATE_TASK` (carrying `updatedAt`) to the Companion.
   - Tasks deleted on the server are pruned along with any pending toggles for them.
4. The selected task list is **Page 0** of a native Fitbit OS 4 `#panoramaview` (`panoramaview_widget.gui`): pressing the Versa 2 hardware Back button exits the watch app cleanly while preserving `activeCalendarHref` and `hideCompleted` in `t-lists.cbor`. Swiping from the right slides smoothly to **Page 1** (the **Lists** picker); swiping back, tapping a list, or pressing hardware Back returns to Page 0. Both lists use static `#tile-list` elements (avoiding Fitbit OS 4's `VirtualTileList` upward-scroll lockup bug): row `0` is a `52px` top spacer/list-name tile, row `1` is a split **Sync** + **Autohide / Show All** action bar (started scrolled past via `value = 2` on lists with `>= 8` rows), and rows `2+` toggle each pre-allocated `52px` slot between a bottom-aligned category header and a large `28px`-font single-line task tile.

---

## Data Model

### Task (VTODO)

```
BEGIN:VCALENDAR
VERSION:2.0
PRODID:-//tasker//EN
BEGIN:VTODO
UID:550e8400-e29b-41d4-a716-446655440000
DTSTAMP:20240101T120000Z
CREATED:20240101T120000Z
LAST-MODIFIED:20240101T120000Z
SUMMARY:Organic whole milk
CATEGORIES:Dairy,Aisle 3
STATUS:NEEDS-ACTION          ; or COMPLETED
PERCENT-COMPLETE:0           ; 100 when done
PRIORITY:5
DESCRIPTION:2% fat preferred
END:VTODO
END:VCALENDAR
```

**Internal TypeScript model:**

```typescript
interface Task {
  uid: string;
  calendarId: string;
  summary: string;
  description?: string;
  categories: string[];       // aisle tags
  status: "NEEDS-ACTION" | "COMPLETED" | "IN-PROCESS" | "CANCELLED";
  priority: number;           // 0–9 (0 = undefined)
  created: Date;
  lastModified: Date;
  etag?: string;              // from CalDAV ETag header
  dirty: boolean;             // true if local change not yet synced
}
```

### Category Order & Auto-Categorization

CalDAV `CATEGORIES` values are used to tag and organize tasks (for example, store sections for grocery lists, or project areas for general tasks). Each task list maintains its own ordered list of categories (stored locally in IndexedDB and optionally synced via `tasker-config.json`'s `categoriesByCalendar` map, with fallback to top-level `categories` or legacy `aisles`) that controls grouping and sort order in both the PWA and Fitbit watch. In the PWA, a compact single-line header displays the active list name and sync status (`Synced` / `Syncing…` / `Offline`), a slide-over side drawer provides quick access to all task lists, **Categories**, and **Settings**, and a floating `+` button opens the New Task modal.

When the user's browser supports the on-device [Web Prompt API](https://developer.mozilla.org/en-US/docs/Web/API/Prompt_API) (`LanguageModel`), the PWA offers an **Auto-Categorize** setting in Settings (plus an on-demand trigger on the task list). When enabled, the PWA steps one by one through uncategorized tasks (`categories.length === 0`) and prompts the local on-device model (constrained to the configured categories via JSON Schema `responseConstraint`, or `null` if none fit) without sending any task data to an external server.

### Recipe (Markdown over WebDAV)

Recipes are authored and maintained directly in Nextcloud as Markdown files. The PWA only reads them. A recipe file follows this convention:

```markdown
# Pasta Bolognese

Servings: 4

## Ingredients

- 500g Ground beef (Meat)
- 400g Pasta (Pasta & Rice)
- 1 can Crushed tomatoes (Canned Goods)

## Instructions

Brown the beef, add tomatoes, simmer for 20 minutes, serve over pasta.
```

The PWA parses the `## Ingredients` section to extract items and their aisle tags (parenthesised text). When a recipe is added to the weekly meal plan, its ingredients are automatically converted to tasks (VTODOs) in the grocery list calendar.

---

## Sync Protocol

### PWA Full Sync (online)

```
1. PROPFIND /dav/calendars/<user>/tasker/  (Depth: 0)
   → Read {getctag} property

2. If ctag == stored ctag: skip (nothing changed)

3. REPORT /dav/calendars/<user>/tasker/  (calendar-query, Depth: 1)
   → Filter VTODO
   → Request {getetag} + calendar-data

4. For each item in response:
   a. If UID not in local DB → INSERT
   b. If ETag differs → UPDATE
   c. Else → skip

5. For each UID in local DB not in response → soft-delete locally

6. Store new ctag

7. Flush sync-queue:
   For each pending operation:
     PUT /dav/calendars/.../uid.ics  (with If-Match header)
     on 412: fetch fresh, show conflict UI
     on 2xx: remove from queue, store new ETag
```

### PWA Offline → Online Transition

The Service Worker listens for the `sync` event tagged `caldav-flush`. When fired:

1. Re-run step 7 from the full sync above.
2. After all queued operations succeed, trigger a full sync (steps 1–6).

### Fitbit Sync

```
Watch startup
  → read File Storage cache → render

Companion socket open
  → Watch sends FETCH_TASKS
  → Companion: PROPFIND + REPORT → parse → send TASKS_PAYLOAD
  → Watch: merge cache + payload → render + save to File Storage

User checks off item
  → Watch updates single tile + status immediately (O(1), zero BLE traffic)
  → Records { uid, completed, updatedAt } locally (debounced fs write + flush on unload)
  → Pushed to CalDAV on the next sync (Sync tap, reconnect, or relaunch) after timestamp reconciliation
```

---

## Security Considerations

| Concern | Mitigation |
|---|---|
| Credential storage | App Passwords stored in IndexedDB and persisted across sessions; no PIN is required on load. Credentials are never sent to any server other than the user's own Nextcloud. |
| Transport security | All traffic to Nextcloud over HTTPS (TLS 1.2+). Self-signed certificates are rejected by default. |
| CORS | Only origins explicitly whitelisted in WebAppPassword can make credentialed requests. |
| App Password scope | Users should create a dedicated App Password for tasker so it can be revoked without affecting other integrations. |
| No data egress | No analytics, telemetry, or third-party services. The app never communicates with any server other than the user's own Nextcloud instance. |
| Content Security Policy | The PWA's `index.html` sets a strict `Content-Security-Policy` header restricting script, style, and connect sources. |
