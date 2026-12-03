# Database

PostgreSQL 17. Schema in [server/migrations/0001_init.sql](../server/migrations/0001_init.sql).
The only rows created by the migration are configuration from the specification: the four shift
templates, the three role names, the initial scheduling policy (9 h/day, 30/60-minute breaks) and
the default system settings. No people, branches, schedules or messages are seeded.

## Entity relationship diagram

```mermaid
erDiagram
  users ||--|| employee_profiles : has
  users ||--o{ user_roles : has
  roles ||--o{ user_roles : grants
  users ||--o{ branch_memberships : "works at / manages"
  branches ||--o{ branch_memberships : has
  users ||--o{ employee_skills : holds
  skills ||--o{ employee_skills : "held by"
  working_time_profiles ||--o{ employee_profiles : limits
  users ||--o{ auth_sessions : has
  users ||--o{ auth_tokens : has
  users ||--o{ temporary_credentials : "issued"
  users ||--o| profile_photos : has

  branches ||--o{ staffing_requirements : needs
  branches ||--o{ skill_requirements : needs
  skills ||--o{ skill_requirements : "required in"
  scheduling_policy_versions ||--o{ break_rules : defines

  users ||--o{ availability_submissions : submits
  users ||--o{ availability_entries : "is available"
  availability_submissions ||--o{ availability_entries : contains
  users ||--o{ availability_history : changes
  users ||--o{ employee_preferred_branches : prefers
  users ||--o{ employee_shift_preferences : prefers

  branches ||--o{ schedules : "plans week"
  schedules ||--o{ shifts : contains
  shifts ||--o{ shift_assignments : staffed_by
  users ||--o{ shift_assignments : works
  schedules ||--o{ break_assignments : has
  schedules ||--o{ schedule_versions : "published as"
  schedule_versions ||--o{ schedule_version_assignments : snapshot
  schedule_versions ||--o{ schedule_version_breaks : snapshot
  scheduling_policy_versions ||--o{ schedule_versions : "validated under"
  schedules ||--o{ scheduling_runs : "generated/validated"
  scheduling_runs ||--o{ scheduling_run_issues : reports

  users ||--o{ sickness_reports : reports
  sickness_reports ||--o{ sickness_report_assignments : covers
  shift_assignments ||--o| sickness_report_assignments : "marked sick"
  shift_assignments ||--o{ cover_requests : "needs cover"
  cover_requests ||--o{ cover_claims : receives
  cover_requests ||--o{ replacement_history : "approved as"

  announcements ||--o{ announcement_targets : "shown at"
  branches ||--o{ announcement_targets : receives
  users ||--o{ notifications : receives
  users ||--o{ audit_logs : performs
  users ||--o{ security_events : "subject of"
  users ||--o{ account_status_history : has
```

## Tables by area

| Area | Tables |
|---|---|
| Identity and access | `users`, `employee_profiles`, `roles`, `user_roles`, `branch_memberships`, `auth_sessions`, `auth_tokens` (password reset + email verification), `temporary_credentials`, `profile_photos` |
| Business structure | `branches`, `shift_templates`, `skills` (with `kind` skill/qualification), `employee_skills` (with expiry), `staffing_requirements`, `skill_requirements`, `scheduling_policy_versions`, `break_rules`, `working_time_profiles`, `system_settings` |
| Availability | `availability_submissions` (periods), `availability_entries`, `availability_history`, `employee_preferred_branches`, `employee_shift_preferences` |
| Scheduling | `schedules` (branch + ISO week), `shifts` (concrete instances; the "workday" is `work_date`), `shift_assignments`, `break_assignments`, `schedule_versions`, `schedule_version_assignments`, `schedule_version_breaks`, `scheduling_runs`, `scheduling_run_issues` |
| Absence and cover | `sickness_reports`, `sickness_report_assignments`, `cover_requests`, `cover_claims`, `replacement_history` (approval record) |
| Communication | `announcements`, `announcement_targets`, `notifications` (per recipient, read/resolved state) |
| Security and audit | `audit_logs`, `security_events`, `account_status_history` |

JSON (`jsonb`) is used only for free-form audit/security event details, never for scheduling relationships.

## Integrity guarantees enforced by the database

| Rule | Mechanism |
|---|---|
| Unique employee numbers and emails (case-insensitive) | Unique indexes on `lower(...)` |
| No overlapping active shifts for one person, across all branches | `EXCLUDE USING gist (user_id WITH =, tstzrange(starts_at, ends_at) WITH &&) WHERE status = 'active'` |
| An assignment's times equal its shift's times | Composite foreign key to `shifts (id, schedule_id, branch_id, work_date, shift_slot, starts_at, ends_at)` |
| Only people eligible for the branch can be assigned | Composite foreign key `(user_id, branch_id, 'employee')` to `branch_memberships` |
| The role worked is one of the person's skills | Composite foreign key `(user_id, role_skill_id)` to `employee_skills` |
| A schedule week starts on Monday; one schedule per branch and week | `CHECK (isodow = 1)`, `UNIQUE (branch_id, week_start)` |
| Shift end after start; valid ranges for every numeric setting | `CHECK` constraints |
| At most one live cover request per assignment | Partial unique index `WHERE status IN ('open','pending')` |
| At most one active claim per cover request | Partial unique index `WHERE status = 'claimed'` |
| Pending requests always have a claimant, open ones never | `CHECK` on `cover_requests` |
| History is kept | Assignments are never deleted (status `removed`, `sick`, `replaced`); published versions are immutable snapshots; policies are append-only versions |

Rules that span many rows (9-hour day, weekly maximum, rest, consecutive days, staffing levels) are
enforced by the scheduling engine inside the same transaction, with per-employee advisory locks so
two transactions cannot both pass the check.

## Indexes for common queries

Branch + date on assignments and breaks; user + date on assignments, availability and sickness;
`(work_date, shift_slot)` on availability; `(recipient_id, created_at)` and unread notifications;
branch + status + date on cover requests; branch memberships by branch and role; audit logs by
time, entity and branch.

## Migrations

* Files `server/migrations/NNNN_description.sql`, applied in order on server start (or with
  `npm run migrate -w server`), each in its own transaction.
* A `schema_migrations` table stores a checksum per file; editing an applied migration stops the
  server with a clear error. Changes always go in a new file.
* An advisory lock prevents two instances from migrating at the same time.

### Rollback strategy

Migrations are forward-only. Before every upgrade, take a backup (the update procedure in
[DEPLOYMENT.md](DEPLOYMENT.md) does this). If a migration or release must be undone, restore that
backup with `deploy/restore.sh` and run the previous image tag. For small mistakes, prefer a new
corrective migration over restoring, so no data entered since the upgrade is lost.

## Backups

See [DEPLOYMENT.md § Backups](DEPLOYMENT.md#backups-and-restore): nightly `pg_dump` in custom format
with an integrity check, kept 14 days by default, plus manual backups and a guarded restore script.
