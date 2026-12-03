# Security model

No system is perfectly secure. This document lists the controls in place, how they were checked
(see the [test report](TEST-REPORT.md)) and the risks that remain.

## Identity and sessions

| Control | Implementation |
|---|---|
| First administrator | Created once, either in the browser with the operator's `SETUP_TOKEN` (constant-time compare, only while no account exists, protected by an advisory lock) or with the command-line `create-admin` tool on the server. No default credentials exist. |
| Passwords | Argon2id (19 MiB, t=2). Minimum 10 characters, maximum 128; common passwords, the employee number and the email name are refused (NIST SP 800-63B approach: length over composition rules). |
| Temporary passwords | 16 random characters (~92 bits) from an unambiguous alphabet, shown once to the creating manager, stored only as a hash, expire after 72 h (configurable). Until changed, every API route except "change password", "me" and "sign out" answers `PASSWORD_CHANGE_REQUIRED`. Issuing a new one invalidates the old one and signs the user out everywhere. |
| Login abuse | Rate limit 10 attempts / 5 min per IP on login, plus progressive account lock (15 min after 5 failures, doubling, max 24 h). One generic message for unknown accounts, wrong passwords, locked and inactive accounts, with equal hashing work so timing does not reveal accounts. |
| Password reset | Only to verified email addresses; 256-bit single-use token, 30-minute expiry, only its SHA-256 hash stored, delivered in the URL fragment (not sent to servers or in Referer). Identical response whether or not the account exists. All sessions are revoked after a reset. Without SMTP, managers issue a new temporary password instead. |
| Email change | Requires the current password; the new address must be verified before it can receive reset links. |
| Sessions | 256-bit random token in a `__Host-` cookie (HttpOnly, Secure, SameSite=Lax, path /); only its hash is stored. Idle timeout 12 h, absolute 30 days (configurable). Users can see and end their sessions; changing a password, suspension and deactivation end all sessions. |
| CSRF | Synchroniser token per session in `X-CSRF-Token` for every state-changing request, plus an `Origin`/`Referer` check against `PUBLIC_ORIGIN`. |

## Authorisation

* Roles: system administrator, branch manager, employee. Branch scope comes from active
  memberships, separately for "works at" and "manages", with per-branch manager permissions
  (edit requirements, manage employees).
* Every route checks permission on the server from the database. Branch filters are part of the
  SQL. The frontend hides what the API would refuse anyway.
* Records outside the caller's scope answer 404, like missing ones (no ID probing).
* Managers cannot create or modify managers or administrators, grant branches or roles, change
  policy, or read audit logs. Nobody can change their own status or skills.
* Data minimisation: residential addresses are visible only to the employee and administrators;
  phone and email to managers of the employee's branches; employees only see their own shifts and
  cover opportunities they qualify for (with the requester's first name only).

## Input, output and transport

| Threat | Control |
|---|---|
| SQL injection | Parameterised queries only; `LIKE` wildcards escaped. |
| XSS | React escapes all output; no `dangerouslySetInnerHTML`; strict Content-Security-Policy (`script-src 'self'`, no inline scripts, `frame-ancestors 'none'`); API returns JSON only. |
| Clickjacking | `frame-ancestors 'none'` and `X-Frame-Options`. |
| Uploads | Max 5 MB, one file; type detected from magic bytes (JPEG/PNG/WebP); decoded and re-encoded to 256×256 WebP with metadata removed; stored in the database; served with `nosniff` and private caching, only to the owner and their managers. |
| Oversized input | 512 KB JSON body limit; length limits in Zod schemas and database `CHECK` constraints. |
| Error leakage | Unexpected errors return a generic message and request id; details only in server logs. Database constraint errors are mapped to friendly messages. |
| Logging | Cookies, authorisation and CSRF headers are redacted; request bodies are never logged; passwords, tokens and temporary passwords never appear in logs, audit records or analytics (verified by a test). |
| Transport | HTTPS via Cloudflare; HSTS when served over HTTPS; the app and database have no published ports. |
| Headers | CSP, HSTS, Referrer-Policy, X-Content-Type-Options, Permissions-Policy, no-store on API responses. |
| Dependencies | `npm audit --omit=dev` reports 0 known vulnerabilities in production dependencies at the time of writing. Re-run before every release (`npm run audit:deps`). |
| Secrets | Database password and connection string are Docker secret files (`secrets/`, git-ignored); other configuration in `.env` (git-ignored). Nothing is hard-coded. |

## Auditing

* `audit_logs`: who did what, when, from which IP, to which record and branch (schedule
  changes, publications, cover decisions, account changes, policy and settings changes).
* `security_events`: sign-ins, failures, locks, password changes and resets, session revocations.
* `account_status_history`: every activation, suspension and deactivation with the reason.
* Administrators can browse both logs in Rules & settings → Audit log.

## Privacy (GDPR)

* Only data needed for scheduling is collected. Sickness reports contain no medical information;
  the form asks for a practical note only and says not to include a diagnosis.
* No third-party scripts, fonts, analytics or trackers.
* Retention: expired sessions and tokens are removed; security events are deleted after 365 days
  and read notifications after 180 days (configurable).
* Erasure: an administrator can anonymise a deactivated employee (name, contact details, address,
  photo, preferences, notes and IP addresses removed); schedule history remains under an anonymous placeholder.
* The service worker never caches API responses; signing out clears the in-memory data.

## Remaining risks and limitations

* **Rate limiting is per app instance** (in memory). With several instances, use a shared store or
  Cloudflare rate-limiting rules.
* **Client IP comes from `X-Forwarded-For`**, trusted only from the private Docker network
  (`TRUST_PROXY=uniquelocal`). If the app is ever reachable without cloudflared in front, set
  `TRUST_PROXY=false`.
* **Account-lock denial of service**: someone who knows an employee number can lock that account
  temporarily by guessing passwords. The lock is time-limited, and a manager can issue a new
  temporary password.
* **Temporary passwords** are handed over by a manager; how they are delivered (in person is
  recommended) is outside the system's control.
* **No multi-factor authentication** yet. Recommended for administrators in a later version (for
  example TOTP or WebAuthn), or put the app behind Cloudflare Access for an extra layer.
* **Email delivery** depends on your SMTP provider; without it, password reset by email is off.
* **Legal rules** (Arbeidstijdenwet, CAO, young workers) must be confirmed by HR. The system
  enforces whatever is configured.
* **The Docker image and Cloudflare setup were not run in this build environment** (no Docker
  available). Follow the deployment checks in DEPLOYMENT.md on first install.
* No independent penetration test has been performed.
