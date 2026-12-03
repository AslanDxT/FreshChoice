# Test report

Date: 22 November 2026. Environment: Windows 11, Node.js 24.21, PostgreSQL 17.6 (embedded server
binaries, a real PostgreSQL server), Chromium-based in-app browser.

This report says what was tested, what passed, what was found and fixed, and what is **not**
verified. Passing tests do not prove the absence of bugs.

## Summary

| Suite | Tests | Result |
|---|---:|---|
| Scheduling engine (unit, no database) | 29 | 29 passed |
| Authentication and setup (integration) | 17 | 17 passed |
| Authorisation, privacy, injection, uploads (integration) | 16 | 16 passed |
| Availability, scheduling, publication, DST, policy (integration) | 16 | 16 passed |
| Sickness, cover, concurrency, maintenance (integration) | 10 | 10 passed |
| **Total automated** | **88** | **88 passed** |
| TypeScript strict type-check (server and web) | | No errors |
| Production build (web + server) and boot of the compiled server | | Built, migrated, healthy, served the app |
| `npm audit --omit=dev` (production dependencies) | | 0 vulnerabilities |

Run everything with `npm test` (integration tests start and delete their own PostgreSQL server;
every test file gets a fresh database). Fixtures are synthetic, exist only in that throwaway
database and are never presented as Fresh Choice data.

## Scheduling algorithm cases from the specification

| # | Case | Test(s) | Result |
|---|---|---|---|
| 1 | Fully staffed shift with suitable skills | unit "fully staffed shift" | Pass |
| 2 | Insufficient employees | unit "insufficient employees" (fills 5 of 10, explains: 2 unavailable, 1 not submitted) | Pass |
| 3 | Insufficient cashier coverage | unit "cashier and bakery coverage" | Pass |
| 4 | Insufficient bakery coverage | same test, including an expired bakery qualification that must not count | Pass |
| 5 | Employee marked unavailable | unit + integration "rejects unavailable and unsubmitted" | Pass |
| 6 | Availability not submitted | unit (never auto-scheduled) + integration (manual assignment refused) | Pass |
| 7 | Already assigned to an overlapping shift | unit (same branch and other branch) + integration | Pass |
| 8 | Approaching the 9-hour limit | unit (3 consecutive = 8 h allowed; 2+1 split = 8 h 30 allowed; 4th shift = 11 h refused; stricter profile) + integration | Pass |
| 9 | Two consecutive shifts | unit (30 min break at 11:45–12:15, 5 h 30 work) | Pass |
| 10 | Three consecutive shifts | unit (60 min, 8 h work) + integration (break stored) | Pass |
| 11 | Cover request | integration (only eligible colleagues see it, notified; original stays active) | Pass |
| 12 | Two employees claim the same request simultaneously | integration (parallel requests: exactly one "claimed", one "interested") | Pass |
| 13 | Two managers editing at the same time | integration (parallel cross-branch assignment of one employee: one succeeds, one refused; stale-revision publish refused) | Pass |
| 14 | Daylight-saving transition | unit (local→UTC both sides of the switch; rest is 11 real hours across spring-forward; every shift exactly 3 h) + integration (stored instants 08:00Z / 07:00Z) | Pass |
| 15 | Preferences conflicting with staffing | unit (staffing wins over "avoid"; preference never overrides unavailable; preference decides between equals) | Pass |

Additional engine tests: fairness (fewer recent hours preferred; hours spread), seventh consecutive
day refused, weekly maximum, sick day blocks all shifts that day, break staggering and break-coverage
detection, break-relief generation, and a **randomised property test** (5 seeds, 30 employees,
random availability, skills, preferences and history) that re-checks every generated assignment
against every hard rule: no violations.

## Functional workflows

| Workflow | Automated | Browser check |
|---|---|---|
| Initial administrator setup (token, one-time, no default accounts) | Yes | Yes (dark theme) |
| Branch creation with full staffing grid | Yes | Yes (setup) |
| Manager and employee account creation, temporary password shown once, hash only | Yes | Created 26 test employees via API |
| First-login password change; normal features blocked until then | Yes | No |
| Normal login; case-insensitive login ID | Yes | Yes |
| Password reset by email (single use, hashed token, generic responses) | Yes (captured outbox) | No (no SMTP) |
| Profile editing; address privacy; name-edit setting | Yes | Page renders |
| Profile photo upload (magic bytes, re-encode to 256×256 WebP) | Yes | No |
| Weekly and monthly availability submission; past dates refused | Yes | Weekly grid, modals |
| Confirmed shift cannot be set unavailable | Yes | Yes (green cells open Call Sick / Find Cover) |
| Schedule generation | Yes | Yes: 342 assignments in 1.26 s, 0 problems, break relief added |
| Manual scheduling (assign, move, replace, remove) with rule explanations | Yes | Candidate drawer |
| Validation report and publication; stale revision; validation errors block | Yes | Yes |
| Modification after publication; versioning; notify only affected | Yes | History drawer |
| Weekly, monthly and daily views | n/a | Yes |
| Sickness reporting → replacement request → manager notified → history kept | Yes | Yes (phone) |
| Cover request → claim → approval → schedule and both employees updated | Yes | Request (phone) and approval (desktop) |
| Notifications and announcements (branch-targeted) | Yes | Counts, list |
| Policy change creates an audited version; published schedules untouched | Yes | Page renders with legal hints |
| Maintenance job (expire / complete cover requests) | Yes | n/a |

## Security tests (automated)

Unauthorised access (401/403 on manager routes for employees); cross-branch leakage (another
branch's schedule, dashboard, availability, requirements, employees all refused; other branch's
employee and a random id return the same 404); privilege escalation (manager cannot create managers,
grant branches, change admin status, change policy or read audit logs); IDOR on assignments of
another branch; SQL injection in search (treated as text, table intact); stored XSS payload returned
only as JSON with a strict CSP; malformed ids (400 without database details); CSRF token missing
(403) and foreign origin (403); brute force (account lock after 5 failures); per-IP login rate
limit (429); password-reset abuse (identical responses, verified-email only, single-use token);
temporary password never stored or exposed (database and API scanned for the plaintext); expired
temporary password refused; session revocation and suspension end sessions immediately; fake
image upload refused (415); concurrency races (claims, double booking).

Manual checks against the running server: encoded path-traversal URLs return the app shell and
never file contents; security headers (CSP, Referrer-Policy, nosniff, frame options,
Permissions-Policy) present; API responses `no-store`; hashed assets `immutable`; `index.html`,
`sw.js` and the manifest `no-cache`.

## Problems found during testing and fixed

| Found by | Problem | Fix |
|---|---|---|
| Browser | App stuck on the loader for signed-out visitors (auth error handler cleared the query cache during the first request) | Only clear the cache when an existing session ends |
| Browser | Schedule cards showed ambiguous short names; an extra "Add" seat widened every cell | Full names with truncation and tooltip; "+" moved to the shift header; column width from the busiest shift |
| Browser | Success banners looked like errors in dark mode | Positive banners use the green status colour |
| Browser | Employee bottom navigation overflowed on phones (desktop collapse button took 255 px) | Short labels on phones; collapse button hidden on phones |
| Browser | Cover requests reached nobody when every holder of the requester's role was busy, although the shift had a spare cashier | A replacement needs the role only if losing the requester drops the role below its minimum (test added) |
| Browser | A manager could directly assign a replacement who never submitted availability | Unknown availability is only waived for people who offer themselves (test added) |
| Tests | Candidate list suggested someone whose break would leave the floor empty | Candidates now carry a break-coverage warning and are ranked after clean options |
| Tests | Maintenance test could not fake a past shift (blocked by the composite foreign key, which is correct) | The job accepts an injectable clock |
| Audit | Known vulnerabilities in `@fastify/static`, `nodemailer`, `zod` (production) and `vitest` (dev) | Upgraded; full suite re-run and passing |

## Not verified (honest limitations)

* **Docker image, Compose stack, backups in containers and Cloudflare Tunnel**: Docker was not
  available in this environment. The compiled server was built and booted directly with Node.js
  instead. Run the first-install checks in DEPLOYMENT.md step 9.
* **Real email delivery** (SMTP): only the captured test outbox was used.
* **PWA installation** on real Android, iOS and Windows devices, and the update banner after a
  redeploy: the manifest and service worker build and register, but installation was not performed.
* **Offline and unstable network behaviour** in the browser (banner, "Nothing was saved" errors):
  implemented and reviewed, not exercised.
* **Tablet layouts** (only 375 px phone and 1440 px desktop were checked), **reduced-motion** in a
  browser, a **screen reader**, a full **keyboard-only** pass and an automated **contrast audit**
  (contrast was calculated for the main colour pairs and adjusted).
* **Automated end-to-end browser tests** (for example Playwright) are not part of the suite; UI
  checks were manual.
* **Performance** with a full 60-employee branch: generating a week for 26 employees with a
  10-per-shift minimum and role requirements took 1.26 s (342 assignments, from the audit log);
  60 employees was not measured. No load test.
* **Dev-only dependency findings** remain in the PWA build plugin (`vite-plugin-pwa` → `workbox-build`
  → `glob`/`minimatch`, moderate, build time only). The only offered fix is a downgrade.
* **48-hour average over 16 weeks** (Arbeidstijdenwet) is not checked automatically; see REQUIREMENTS-ANALYSIS.md.
* **Legal compliance**: the rules were compared with the Arbeidstijdenwet for adults from general
  knowledge; HR or a legal adviser must confirm them and any CAO rules.
* No independent penetration test.
