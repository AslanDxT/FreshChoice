# Architecture

## Technology choices

| Layer | Choice | Why |
|---|---|---|
| Language | TypeScript everywhere | One language for API, scheduling engine and UI; types shared by convention; strict mode catches mistakes early. |
| API | Node.js 24 + Fastify 5 | Fast, small, mature plugin set for cookies, rate limiting, security headers, uploads and static files. |
| Database | PostgreSQL 17 via `pg` with hand-written SQL | The integrity rules (exclusion constraints, composite foreign keys, partial unique indexes, advisory locks, `NOTIFY`) are PostgreSQL features. Plain SQL keeps them visible instead of hidden behind an ORM. Every query is parameterised. |
| Validation | Zod | Every request body, query and parameter is parsed before use. |
| Passwords | Argon2id (`@node-rs/argon2`, m=19 MiB, t=2, p=1) | Current OWASP recommendation; prebuilt binaries, no compiler needed. |
| Images | sharp | Re-encodes profile photos (strips metadata, normalises size). |
| UI | React 19 + React Router 7 + TanStack Query | Mature, accessible component model; Query handles caching, refetching and invalidation from real-time events. |
| Build / PWA | Vite 7 + vite-plugin-pwa (Workbox) | Manifest, service worker, precaching of the app shell, update prompts. |
| Icons / font | Phosphor Icons (light weight), Plus Jakarta Sans (self-hosted) | As specified; self-hosting avoids third-party requests (privacy, offline start). |
| Tests | Vitest, real PostgreSQL | Integration tests exercise real constraints and real concurrency. |
| Deployment | Docker Compose + Cloudflare Tunnel | Nothing exposed on the server; HTTPS terminated by Cloudflare; outbound-only tunnel. |

No external SaaS is required. Email (SMTP) is optional and only used for password reset and email verification.

## Structure

```
Browser (PWA) ──HTTPS──> Cloudflare ──tunnel──> cloudflared ──> app (Fastify) ──> PostgreSQL
                                                                     │  ▲
                                                     SSE /api/events │  │ LISTEN fc_events
                                                                     ▼  │
                                                          other app instances (optional)
```

Server modules:

* `auth/principal.ts`: loads the session on every `/api` request, enforces CSRF and origin checks,
  blocks everything except password change while a temporary password is in use, and provides
  guards (`requireAdmin`, `requireBranchManager`, `assertCanManageEmployee`).
* `scheduling/`: a pure engine with no database access: rules, break placement, validation,
  candidate ranking and generation. Unit-tested in isolation.
* `services/schedule.ts`: loads engine input from the database, applies changes with locking, and
  handles publication and versions.
* `routes/*`: thin HTTP layer: parse input, check permission, call a service, return JSON.

## Request flow and authorisation

1. `onRequest`: the session cookie (`__Host-fc_session`, HttpOnly, Secure, SameSite=Lax) is
   hashed and looked up. Expired, idle, revoked or inactive-account sessions are rejected.
2. `preHandler`: for POST/PUT/PATCH/DELETE the `Origin` must equal `PUBLIC_ORIGIN`, and signed-in
   requests must carry the session's CSRF token in `X-CSRF-Token`.
3. The route checks permission from the database (roles and active branch memberships). Branch
   scope is applied inside SQL (`branch_id = ANY($managed)`), not by filtering in the browser.
   Records outside the caller's scope answer 404, the same as missing ones.
4. Changes run in a transaction. Events are sent with `pg_notify` in the same transaction, so
   they are only delivered if the change commits.

## Real-time synchronisation

* Each app instance holds one `LISTEN fc_events` connection.
* Changes emit small events: `{ t: 'schedule' | 'cover' | ..., b: branchId, u: [userIds] }`.
  No personal data is in the event.
* Browsers keep one Server-Sent Events connection (`/api/events`). The server forwards an event
  only to clients allowed to know about it (managers of that branch, admins, named users, or, for
  published changes, members of that branch).
* The browser reacts by refetching affected queries through the normal authorised API. After a
  lost connection the client refetches everything (`resync`).
* A green dot in the header shows the live connection; amber means reconnecting; red means offline.

## Concurrency

| Situation | Protection |
|---|---|
| Two managers edit the same week | Schedule row lock (`SELECT … FOR UPDATE`) per change; every change increments `revision`. |
| Two managers assign the same person at the same time in different branches | Per-employee advisory lock + the database exclusion constraint on overlapping assignments. Tested with simultaneous requests. |
| Publishing while someone else edits | Publish requires the revision the manager validated; otherwise 409 and a fresh review. |
| Two employees claim one cover request | Conditional `UPDATE … WHERE status = 'open'` + a partial unique index (one active claim per request). Tested with simultaneous requests. |
| Approving a replacement | Locks the request, the schedule and both employees, re-checks every rule, swaps and versions in one transaction. |
| Deadlocks | Locks are taken in a fixed order; PostgreSQL deadlock/serialisation errors map to "try again" (409). |

## Date and time

* Business dates are local calendar dates in `Europe/Amsterdam` (`DATE` columns, `YYYY-MM-DD`).
* Shift times are local wall-clock times (`09:00`); every shift instance also stores exact
  `timestamptz` start/end computed through the IANA time zone, so DST weeks are correct.
* The database session runs in UTC; conversions name `Europe/Amsterdam` explicitly.
* Working time, breaks and rest are computed on real instants. Example: across the spring-forward
  night, 21:00 → 09:00 is 11 hours, not 12 (covered by tests).
* Weeks are ISO weeks (Monday to Sunday).

## PWA

* Manifest with standalone display, theme colours, regular and maskable icons generated from the SVG logo.
* Service worker (Workbox) precaches only the app shell (HTML, JS, CSS, fonts, icons).
  **API responses are never cached**, so private data is not left on shared devices. Sign-out also
  clears the in-memory query cache.
* Updates: a banner offers "Reload now" when a new version is deployed; nothing reloads unexpectedly.
* Offline: a banner says changes cannot be saved; failed requests say "Nothing was saved". Edits are
  never queued and shown as if synchronised. Availability changes stay visibly "not submitted yet"
  until the server confirms.

## Front-end design system

* Tokens in `web/src/styles/tokens.css`. Light: warm off-white 60%, coral `#ED7F6E` 30%, deep
  teal 10%. Dark (designed separately, never pure black): blue-green surfaces 60%, teal `#1d6870`
  30%, soft coral 10%. Theme follows the device, or the user's choice in the account menu.
* Rounded language: 10–28 px radii, pill segmented controls, soft shadows.
* Status always has an icon and a label as well as a colour (availability, cover states, coverage).
* Square Morph loader (`.square-morph`) for loading; skeletons for page sections. Grow Morph
  (`.grow-morph`) opens Find Cover from the button that was tapped. Both respect
  `prefers-reduced-motion`.
* Navigation: managers get a top bar (bottom bar on phones); employees get an icon rail with
  expandable labels (bottom bar on phones).
* Accessibility: keyboard focus rings, focus trapping in dialogs, Escape to close, labels on every
  control, `aria-live` toasts, skip link, minimum 12.5 px text.
