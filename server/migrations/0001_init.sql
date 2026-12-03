-- Fresh Choice: initial schema.
-- Conventions: text + CHECK instead of PG enums (easier to evolve), uuid keys for
-- user-facing entities, timestamptz for instants, DATE + shift slot for local calendar shifts.
-- Business dates are local dates in Europe/Amsterdam.

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ---------------------------------------------------------------------------
-- Business structure
-- ---------------------------------------------------------------------------

CREATE TABLE branches (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
  code                text CHECK (code ~ '^[A-Z0-9-]{1,12}$'),
  address             text CHECK (length(address) <= 300),
  default_min_staff   integer NOT NULL CHECK (default_min_staff BETWEEN 1 AND 200),
  expected_headcount  integer CHECK (expected_headcount BETWEEN 0 AND 100000),
  is_active           boolean NOT NULL DEFAULT true,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX branches_name_uq ON branches (lower(name));
CREATE UNIQUE INDEX branches_code_uq ON branches (code) WHERE code IS NOT NULL;

-- The four fixed daily shifts from the specification. Times are local wall-clock times.
CREATE TABLE shift_templates (
  slot        smallint PRIMARY KEY CHECK (slot BETWEEN 1 AND 4),
  label       text NOT NULL,
  start_time  time NOT NULL,
  end_time    time NOT NULL,
  CHECK (end_time > start_time)
);
INSERT INTO shift_templates (slot, label, start_time, end_time) VALUES
  (1, 'Shift 1', '09:00', '12:00'),
  (2, 'Shift 2', '12:00', '15:00'),
  (3, 'Shift 3', '15:00', '18:00'),
  (4, 'Shift 4', '18:00', '21:00');

CREATE TABLE working_time_profiles (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name                       text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  description                text CHECK (length(description) <= 500),
  max_daily_work_minutes     integer CHECK (max_daily_work_minutes BETWEEN 60 AND 720),
  max_weekly_work_minutes    integer CHECK (max_weekly_work_minutes BETWEEN 60 AND 4800),
  min_daily_rest_minutes     integer CHECK (min_daily_rest_minutes BETWEEN 0 AND 1440),
  max_consecutive_work_days  integer CHECK (max_consecutive_work_days BETWEEN 1 AND 14),
  latest_end_time            time,
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX working_time_profiles_name_uq ON working_time_profiles (lower(name));

CREATE TABLE skills (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name         text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  kind         text NOT NULL DEFAULT 'skill' CHECK (kind IN ('skill', 'qualification')),
  description  text CHECK (length(description) <= 300),
  color_index  smallint NOT NULL DEFAULT 0 CHECK (color_index BETWEEN 0 AND 7),
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX skills_name_uq ON skills (lower(name));

-- ---------------------------------------------------------------------------
-- Identity and access
-- ---------------------------------------------------------------------------

CREATE TABLE users (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_number           text NOT NULL CHECK (employee_number ~ '^[A-Za-z0-9._-]{1,32}$'),
  email                     text CHECK (email IS NULL OR (length(email) <= 254 AND email LIKE '%_@_%')),
  email_verified_at         timestamptz,
  first_name                text NOT NULL CHECK (length(first_name) BETWEEN 1 AND 80),
  last_name                 text NOT NULL CHECK (length(last_name) BETWEEN 1 AND 80),
  password_hash             text,
  must_change_password      boolean NOT NULL DEFAULT true,
  temp_password_expires_at  timestamptz,
  status                    text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deactivated')),
  is_anonymized             boolean NOT NULL DEFAULT false,
  failed_login_count        integer NOT NULL DEFAULT 0,
  locked_until              timestamptz,
  last_login_at             timestamptz,
  password_changed_at       timestamptz,
  created_by                uuid REFERENCES users (id),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_employee_number_uq ON users (lower(employee_number));
CREATE UNIQUE INDEX users_email_uq ON users (lower(email)) WHERE email IS NOT NULL;

CREATE TABLE roles (
  code         text PRIMARY KEY,
  description  text NOT NULL
);
INSERT INTO roles (code, description) VALUES
  ('system_admin',   'Full access to all branches, settings and audit logs'),
  ('branch_manager', 'Manages schedules and employees of assigned branches'),
  ('employee',       'Submits availability and works scheduled shifts');

CREATE TABLE user_roles (
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  role_code   text NOT NULL REFERENCES roles (code),
  granted_by  uuid REFERENCES users (id),
  granted_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, role_code)
);

CREATE TABLE employee_profiles (
  user_id                  uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  phone                    text CHECK (length(phone) <= 32),
  address_street           text CHECK (length(address_street) <= 160),
  address_postal_code      text CHECK (length(address_postal_code) <= 16),
  address_city             text CHECK (length(address_city) <= 80),
  home_branch_id           uuid REFERENCES branches (id),
  contract_weekly_minutes  integer CHECK (contract_weekly_minutes BETWEEN 0 AND 4800),
  working_time_profile_id  uuid REFERENCES working_time_profiles (id),
  updated_at               timestamptz NOT NULL DEFAULT now()
);

-- membership_role 'employee' = eligible to be scheduled at the branch.
-- membership_role 'manager'  = authorised to manage the branch.
CREATE TABLE branch_memberships (
  user_id                 uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  branch_id               uuid NOT NULL REFERENCES branches (id),
  membership_role         text NOT NULL CHECK (membership_role IN ('employee', 'manager')),
  is_active               boolean NOT NULL DEFAULT true,
  can_edit_requirements   boolean NOT NULL DEFAULT true,
  can_manage_employees    boolean NOT NULL DEFAULT true,
  created_by              uuid REFERENCES users (id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, branch_id, membership_role)
);
CREATE INDEX branch_memberships_branch_idx ON branch_memberships (branch_id, membership_role) WHERE is_active;

CREATE TABLE employee_skills (
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  skill_id     uuid NOT NULL REFERENCES skills (id),
  is_primary   boolean NOT NULL DEFAULT false,
  valid_until  date,
  revoked_at   timestamptz,
  assigned_by  uuid REFERENCES users (id),
  assigned_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, skill_id)
);
CREATE INDEX employee_skills_skill_idx ON employee_skills (skill_id) WHERE revoked_at IS NULL;

CREATE TABLE auth_sessions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash     bytea NOT NULL UNIQUE,
  csrf_token     text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  last_seen_at   timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  revoked_reason text,
  ip             inet,
  user_agent     text CHECK (length(user_agent) <= 400)
);
CREATE INDEX auth_sessions_user_idx ON auth_sessions (user_id) WHERE revoked_at IS NULL;

-- Single-use, time-limited tokens. Only a SHA-256 hash of the token is stored.
CREATE TABLE auth_tokens (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose       text NOT NULL CHECK (purpose IN ('password_reset', 'email_verification')),
  token_hash    bytea NOT NULL UNIQUE,
  email         text,
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  requested_ip  inet
);
CREATE INDEX auth_tokens_user_idx ON auth_tokens (user_id, purpose) WHERE used_at IS NULL;

-- Record that a temporary credential was issued (never the credential itself).
CREATE TABLE temporary_credentials (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  issued_by    uuid REFERENCES users (id),
  issued_at    timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz,
  invalidated_at timestamptz
);
CREATE INDEX temporary_credentials_user_idx ON temporary_credentials (user_id, issued_at DESC);

CREATE TABLE profile_photos (
  user_id     uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  content     bytea NOT NULL,
  mime_type   text NOT NULL CHECK (mime_type IN ('image/webp')),
  byte_size   integer NOT NULL CHECK (byte_size BETWEEN 1 AND 524288),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Policies and requirements
-- ---------------------------------------------------------------------------

-- Append-only: every change creates a new version so published schedules keep the
-- policy they were validated against.
CREATE TABLE scheduling_policy_versions (
  id                          serial PRIMARY KEY,
  version_no                  integer NOT NULL UNIQUE,
  max_daily_work_minutes      integer NOT NULL DEFAULT 540  CHECK (max_daily_work_minutes BETWEEN 60 AND 720),
  max_weekly_work_minutes     integer NOT NULL DEFAULT 3600 CHECK (max_weekly_work_minutes BETWEEN 60 AND 4800),
  min_daily_rest_minutes      integer NOT NULL DEFAULT 660  CHECK (min_daily_rest_minutes BETWEEN 0 AND 1440),
  max_consecutive_work_days   integer NOT NULL DEFAULT 6    CHECK (max_consecutive_work_days BETWEEN 1 AND 14),
  breaks_paid                 boolean NOT NULL DEFAULT false,
  staffing_counts_breaks      boolean NOT NULL DEFAULT true,
  single_branch_per_day       boolean NOT NULL DEFAULT true,
  break_granularity_minutes   integer NOT NULL DEFAULT 15 CHECK (break_granularity_minutes IN (5, 10, 15, 30)),
  fairness_lookback_weeks     integer NOT NULL DEFAULT 8 CHECK (fairness_lookback_weeks BETWEEN 0 AND 52),
  w_preferred_branch          numeric(4,1) NOT NULL DEFAULT 3 CHECK (w_preferred_branch BETWEEN 0 AND 10),
  w_preferred_time            numeric(4,1) NOT NULL DEFAULT 3 CHECK (w_preferred_time BETWEEN 0 AND 10),
  w_fair_hours                numeric(4,1) NOT NULL DEFAULT 5 CHECK (w_fair_hours BETWEEN 0 AND 10),
  w_fair_weekends             numeric(4,1) NOT NULL DEFAULT 3 CHECK (w_fair_weekends BETWEEN 0 AND 10),
  w_fair_late                 numeric(4,1) NOT NULL DEFAULT 2 CHECK (w_fair_late BETWEEN 0 AND 10),
  w_target_hours              numeric(4,1) NOT NULL DEFAULT 4 CHECK (w_target_hours BETWEEN 0 AND 10),
  w_fragmentation             numeric(4,1) NOT NULL DEFAULT 2 CHECK (w_fragmentation BETWEEN 0 AND 10),
  w_continuity                numeric(4,1) NOT NULL DEFAULT 1 CHECK (w_continuity BETWEEN 0 AND 10),
  note                        text CHECK (length(note) <= 500),
  created_by                  uuid REFERENCES users (id),
  created_at                  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE break_rules (
  policy_version_id              integer NOT NULL REFERENCES scheduling_policy_versions (id),
  consecutive_shifts             smallint NOT NULL CHECK (consecutive_shifts BETWEEN 2 AND 4),
  break_minutes                  integer NOT NULL CHECK (break_minutes BETWEEN 0 AND 180),
  earliest_start_offset_minutes  integer NOT NULL DEFAULT 120 CHECK (earliest_start_offset_minutes BETWEEN 0 AND 600),
  latest_end_offset_minutes      integer NOT NULL DEFAULT 60  CHECK (latest_end_offset_minutes BETWEEN 0 AND 600),
  PRIMARY KEY (policy_version_id, consecutive_shifts)
);

-- Company rules from the specification (configuration, not operational data).
INSERT INTO scheduling_policy_versions (version_no, note) VALUES (1, 'Initial company policy from specification');
INSERT INTO break_rules (policy_version_id, consecutive_shifts, break_minutes) VALUES
  (1, 2, 30),
  (1, 3, 60);

CREATE TABLE system_settings (
  id                              boolean PRIMARY KEY DEFAULT true CHECK (id),
  allow_employee_name_edit        boolean NOT NULL DEFAULT false,
  temp_password_ttl_hours         integer NOT NULL DEFAULT 72 CHECK (temp_password_ttl_hours BETWEEN 1 AND 720),
  session_idle_minutes            integer NOT NULL DEFAULT 720 CHECK (session_idle_minutes BETWEEN 15 AND 10080),
  session_absolute_days           integer NOT NULL DEFAULT 30 CHECK (session_absolute_days BETWEEN 1 AND 90),
  retention_security_events_days  integer NOT NULL DEFAULT 365 CHECK (retention_security_events_days BETWEEN 30 AND 3650),
  retention_notifications_days    integer NOT NULL DEFAULT 180 CHECK (retention_notifications_days BETWEEN 7 AND 3650),
  updated_by                      uuid REFERENCES users (id),
  updated_at                      timestamptz NOT NULL DEFAULT now()
);
INSERT INTO system_settings (id) VALUES (true);

CREATE TABLE staffing_requirements (
  branch_id   uuid NOT NULL REFERENCES branches (id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),  -- ISO: 1 = Monday
  shift_slot  smallint NOT NULL REFERENCES shift_templates (slot),
  min_staff   integer NOT NULL CHECK (min_staff BETWEEN 0 AND 200),
  updated_by  uuid REFERENCES users (id),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, weekday, shift_slot)
);

CREATE TABLE skill_requirements (
  branch_id   uuid NOT NULL REFERENCES branches (id) ON DELETE CASCADE,
  weekday     smallint NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  shift_slot  smallint NOT NULL REFERENCES shift_templates (slot),
  skill_id    uuid NOT NULL REFERENCES skills (id),
  min_count   integer NOT NULL CHECK (min_count BETWEEN 1 AND 200),
  updated_by  uuid REFERENCES users (id),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, weekday, shift_slot, skill_id)
);

-- ---------------------------------------------------------------------------
-- Availability and preferences
-- ---------------------------------------------------------------------------

CREATE TABLE availability_submissions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id       uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  period_type   text NOT NULL CHECK (period_type IN ('week', 'month')),
  start_date    date NOT NULL,
  end_date      date NOT NULL,
  entry_count   integer NOT NULL DEFAULT 0,
  submitted_at  timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date AND end_date - start_date <= 31)
);
CREATE INDEX availability_submissions_user_idx ON availability_submissions (user_id, start_date);

CREATE TABLE availability_entries (
  user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  work_date      date NOT NULL,
  shift_slot     smallint NOT NULL REFERENCES shift_templates (slot),
  status         text NOT NULL CHECK (status IN ('available', 'unavailable')),
  note           text CHECK (length(note) <= 200),
  submission_id  uuid REFERENCES availability_submissions (id),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, work_date, shift_slot)
);
CREATE INDEX availability_entries_date_idx ON availability_entries (work_date, shift_slot);

CREATE TABLE availability_history (
  id             bigserial PRIMARY KEY,
  user_id        uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  work_date      date NOT NULL,
  shift_slot     smallint NOT NULL,
  old_status     text,
  new_status     text NOT NULL,
  submission_id  uuid REFERENCES availability_submissions (id),
  changed_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX availability_history_user_idx ON availability_history (user_id, work_date);

CREATE TABLE employee_preferred_branches (
  user_id    uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  branch_id  uuid NOT NULL REFERENCES branches (id),
  rank       smallint NOT NULL CHECK (rank BETWEEN 1 AND 3),
  PRIMARY KEY (user_id, branch_id),
  UNIQUE (user_id, rank)
);

-- preference: 1 = prefer, 0 = neutral, -1 = avoid. Never overrides availability.
CREATE TABLE employee_shift_preferences (
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  shift_slot  smallint NOT NULL REFERENCES shift_templates (slot),
  preference  smallint NOT NULL CHECK (preference IN (-1, 0, 1)),
  PRIMARY KEY (user_id, shift_slot)
);

-- ---------------------------------------------------------------------------
-- Scheduling
-- ---------------------------------------------------------------------------

CREATE TABLE schedules (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id              uuid NOT NULL REFERENCES branches (id),
  week_start             date NOT NULL CHECK (extract(isodow FROM week_start) = 1),
  status                 text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  revision               integer NOT NULL DEFAULT 0,
  published_revision     integer,
  published_version_id   uuid,
  availability_deadline  date,
  created_by             uuid REFERENCES users (id),
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (branch_id, week_start)
);

-- Concrete shift instances (the "workday" is the shift's work_date). starts_at/ends_at
-- are real instants computed from the local times in Europe/Amsterdam (DST-correct).
CREATE TABLE shifts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id  uuid NOT NULL REFERENCES schedules (id) ON DELETE CASCADE,
  branch_id    uuid NOT NULL REFERENCES branches (id),
  work_date    date NOT NULL,
  shift_slot   smallint NOT NULL REFERENCES shift_templates (slot),
  starts_at    timestamptz NOT NULL,
  ends_at      timestamptz NOT NULL,
  CHECK (ends_at > starts_at),
  UNIQUE (branch_id, work_date, shift_slot),
  UNIQUE (id, schedule_id, branch_id, work_date, shift_slot, starts_at, ends_at)
);

CREATE TABLE shift_assignments (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id                uuid NOT NULL,
  schedule_id             uuid NOT NULL,
  branch_id               uuid NOT NULL,
  user_id                 uuid NOT NULL REFERENCES users (id),
  work_date               date NOT NULL,
  shift_slot              smallint NOT NULL,
  starts_at               timestamptz NOT NULL,
  ends_at                 timestamptz NOT NULL,
  role_skill_id           uuid,
  status                  text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'sick', 'replaced', 'removed')),
  source                  text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'generated', 'cover')),
  replaces_assignment_id  uuid REFERENCES shift_assignments (id),
  eligibility_role        text NOT NULL DEFAULT 'employee' CHECK (eligibility_role = 'employee'),
  created_by              uuid REFERENCES users (id),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  status_changed_by       uuid REFERENCES users (id),
  -- the denormalised times must match the shift instance exactly
  FOREIGN KEY (shift_id, schedule_id, branch_id, work_date, shift_slot, starts_at, ends_at)
    REFERENCES shifts (id, schedule_id, branch_id, work_date, shift_slot, starts_at, ends_at),
  -- the employee must be (or have been) eligible for this branch
  FOREIGN KEY (user_id, branch_id, eligibility_role)
    REFERENCES branch_memberships (user_id, branch_id, membership_role),
  -- the role worked must be one of the employee's skills
  FOREIGN KEY (user_id, role_skill_id) REFERENCES employee_skills (user_id, skill_id),
  -- no overlapping active assignments for the same employee, across all branches
  CONSTRAINT shift_assignments_no_overlap
    EXCLUDE USING gist (user_id WITH =, tstzrange(starts_at, ends_at, '[)') WITH &&)
    WHERE (status = 'active')
);
CREATE INDEX shift_assignments_branch_date_idx ON shift_assignments (branch_id, work_date) WHERE status <> 'removed';
CREATE INDEX shift_assignments_user_date_idx ON shift_assignments (user_id, work_date) WHERE status <> 'removed';
CREATE INDEX shift_assignments_schedule_idx ON shift_assignments (schedule_id);

CREATE TABLE break_assignments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id       uuid NOT NULL REFERENCES schedules (id) ON DELETE CASCADE,
  branch_id         uuid NOT NULL REFERENCES branches (id),
  user_id           uuid NOT NULL REFERENCES users (id),
  work_date         date NOT NULL,
  starts_at         timestamptz NOT NULL,
  ends_at           timestamptz NOT NULL,
  minutes           integer NOT NULL CHECK (minutes > 0),
  block_start_slot  smallint NOT NULL,
  block_end_slot    smallint NOT NULL,
  placed_by         text NOT NULL DEFAULT 'auto' CHECK (placed_by IN ('auto', 'manual')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (ends_at > starts_at),
  UNIQUE (user_id, work_date, block_start_slot)
);
CREATE INDEX break_assignments_branch_date_idx ON break_assignments (branch_id, work_date);

CREATE TABLE schedule_versions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id        uuid NOT NULL REFERENCES schedules (id) ON DELETE CASCADE,
  version_no         integer NOT NULL,
  reason             text NOT NULL CHECK (reason IN ('publish', 'cover', 'sickness')),
  policy_version_id  integer NOT NULL REFERENCES scheduling_policy_versions (id),
  change_summary     text,
  created_by         uuid REFERENCES users (id),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (schedule_id, version_no)
);
ALTER TABLE schedules ADD CONSTRAINT schedules_published_version_fk
  FOREIGN KEY (published_version_id) REFERENCES schedule_versions (id);

CREATE TABLE schedule_version_assignments (
  version_id     uuid NOT NULL REFERENCES schedule_versions (id) ON DELETE CASCADE,
  assignment_id  uuid NOT NULL REFERENCES shift_assignments (id),
  user_id        uuid NOT NULL REFERENCES users (id),
  work_date      date NOT NULL,
  shift_slot     smallint NOT NULL,
  starts_at      timestamptz NOT NULL,
  ends_at        timestamptz NOT NULL,
  role_skill_id  uuid REFERENCES skills (id),
  status         text NOT NULL CHECK (status IN ('active', 'sick', 'replaced')),
  PRIMARY KEY (version_id, assignment_id)
);
CREATE INDEX schedule_version_assignments_user_idx ON schedule_version_assignments (user_id, work_date);

CREATE TABLE schedule_version_breaks (
  version_id  uuid NOT NULL REFERENCES schedule_versions (id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES users (id),
  work_date   date NOT NULL,
  starts_at   timestamptz NOT NULL,
  ends_at     timestamptz NOT NULL,
  minutes     integer NOT NULL,
  PRIMARY KEY (version_id, user_id, starts_at)
);

CREATE TABLE scheduling_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id        uuid NOT NULL REFERENCES schedules (id) ON DELETE CASCADE,
  kind               text NOT NULL CHECK (kind IN ('generate', 'validate', 'publish')),
  mode               text,
  policy_version_id  integer NOT NULL REFERENCES scheduling_policy_versions (id),
  schedule_revision  integer NOT NULL,
  assignments_added  integer NOT NULL DEFAULT 0,
  error_count        integer NOT NULL DEFAULT 0,
  warning_count      integer NOT NULL DEFAULT 0,
  started_by         uuid REFERENCES users (id),
  started_at         timestamptz NOT NULL DEFAULT now(),
  finished_at        timestamptz
);
CREATE INDEX scheduling_runs_schedule_idx ON scheduling_runs (schedule_id, started_at DESC);

CREATE TABLE scheduling_run_issues (
  id          bigserial PRIMARY KEY,
  run_id      uuid NOT NULL REFERENCES scheduling_runs (id) ON DELETE CASCADE,
  severity    text NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  code        text NOT NULL,
  work_date   date,
  shift_slot  smallint,
  user_id     uuid REFERENCES users (id),
  skill_id    uuid REFERENCES skills (id),
  message     text NOT NULL
);
CREATE INDEX scheduling_run_issues_run_idx ON scheduling_run_issues (run_id);

-- ---------------------------------------------------------------------------
-- Absence and cover
-- ---------------------------------------------------------------------------

CREATE TABLE sickness_reports (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users (id),
  branch_id    uuid NOT NULL REFERENCES branches (id),
  work_date    date NOT NULL,
  note         text CHECK (length(note) <= 300),
  status       text NOT NULL DEFAULT 'reported' CHECK (status IN ('reported', 'acknowledged')),
  reported_at  timestamptz NOT NULL DEFAULT now(),
  reviewed_by  uuid REFERENCES users (id),
  reviewed_at  timestamptz
);
CREATE INDEX sickness_reports_branch_idx ON sickness_reports (branch_id, work_date);
CREATE INDEX sickness_reports_user_idx ON sickness_reports (user_id, work_date);

CREATE TABLE sickness_report_assignments (
  sickness_report_id  uuid NOT NULL REFERENCES sickness_reports (id) ON DELETE CASCADE,
  assignment_id       uuid NOT NULL UNIQUE REFERENCES shift_assignments (id),
  PRIMARY KEY (sickness_report_id, assignment_id)
);

CREATE TABLE cover_requests (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  assignment_id              uuid NOT NULL REFERENCES shift_assignments (id),
  schedule_id                uuid NOT NULL REFERENCES schedules (id),
  branch_id                  uuid NOT NULL REFERENCES branches (id),
  requester_id               uuid NOT NULL REFERENCES users (id),
  work_date                  date NOT NULL,
  shift_slot                 smallint NOT NULL,
  role_skill_id              uuid REFERENCES skills (id),
  kind                       text NOT NULL CHECK (kind IN ('swap', 'sickness')),
  status                     text NOT NULL DEFAULT 'open'
                               CHECK (status IN ('open', 'pending', 'approved', 'rejected', 'cancelled', 'completed')),
  note                       text CHECK (length(note) <= 300),
  sickness_report_id         uuid REFERENCES sickness_reports (id),
  claimed_by                 uuid REFERENCES users (id),
  claimed_at                 timestamptz,
  decided_by                 uuid REFERENCES users (id),
  decided_at                 timestamptz,
  decision_note              text CHECK (length(decision_note) <= 300),
  replacement_assignment_id  uuid REFERENCES shift_assignments (id),
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'pending') = (claimed_by IS NOT NULL) OR status IN ('approved', 'completed', 'cancelled', 'rejected'))
);
-- at most one live request per assignment
CREATE UNIQUE INDEX cover_requests_live_uq ON cover_requests (assignment_id) WHERE status IN ('open', 'pending');
CREATE INDEX cover_requests_branch_idx ON cover_requests (branch_id, status, work_date);

CREATE TABLE cover_claims (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cover_request_id  uuid NOT NULL REFERENCES cover_requests (id) ON DELETE CASCADE,
  claimant_id       uuid NOT NULL REFERENCES users (id),
  status            text NOT NULL CHECK (status IN ('interested', 'claimed', 'approved', 'rejected', 'withdrawn', 'superseded')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cover_request_id, claimant_id)
);
-- concurrency guard: only one active claim per request
CREATE UNIQUE INDEX cover_claims_single_claim_uq ON cover_claims (cover_request_id) WHERE status = 'claimed';

-- Approval record and replacement history (one row per approved replacement).
CREATE TABLE replacement_history (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cover_request_id           uuid REFERENCES cover_requests (id),
  original_assignment_id     uuid NOT NULL REFERENCES shift_assignments (id),
  replacement_assignment_id  uuid NOT NULL REFERENCES shift_assignments (id),
  original_user_id           uuid NOT NULL REFERENCES users (id),
  replacement_user_id        uuid NOT NULL REFERENCES users (id),
  approved_by                uuid NOT NULL REFERENCES users (id),
  approved_at                timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
-- Communication
-- ---------------------------------------------------------------------------

CREATE TABLE announcements (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title         text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 150),
  body          text NOT NULL CHECK (length(body) BETWEEN 1 AND 5000),
  author_id     uuid NOT NULL REFERENCES users (id),
  published_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz,
  archived_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE announcement_targets (
  announcement_id  uuid NOT NULL REFERENCES announcements (id) ON DELETE CASCADE,
  branch_id        uuid NOT NULL REFERENCES branches (id),
  PRIMARY KEY (announcement_id, branch_id)
);
CREATE INDEX announcement_targets_branch_idx ON announcement_targets (branch_id);

-- One row per recipient; read/resolved state lives on the row.
CREATE TABLE notifications (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipient_id  uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  branch_id     uuid REFERENCES branches (id),
  type          text NOT NULL,
  title         text NOT NULL CHECK (length(title) <= 200),
  body          text CHECK (length(body) <= 1000),
  entity_type   text,
  entity_id     uuid,
  link          text CHECK (link IS NULL OR link ~ '^/[A-Za-z0-9/_?=&.-]*$'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  read_at       timestamptz,
  resolved_at   timestamptz
);
CREATE INDEX notifications_recipient_idx ON notifications (recipient_id, created_at DESC);
CREATE INDEX notifications_unread_idx ON notifications (recipient_id) WHERE read_at IS NULL;

-- ---------------------------------------------------------------------------
-- Security and auditing
-- ---------------------------------------------------------------------------

CREATE TABLE audit_logs (
  id           bigserial PRIMARY KEY,
  actor_id     uuid REFERENCES users (id),
  action       text NOT NULL,
  entity_type  text,
  entity_id    text,
  branch_id    uuid REFERENCES branches (id),
  ip           inet,
  details      jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_created_idx ON audit_logs (created_at DESC);
CREATE INDEX audit_logs_entity_idx ON audit_logs (entity_type, entity_id);
CREATE INDEX audit_logs_branch_idx ON audit_logs (branch_id, created_at DESC);

CREATE TABLE security_events (
  id          bigserial PRIMARY KEY,
  user_id     uuid REFERENCES users (id) ON DELETE SET NULL,
  event_type  text NOT NULL,
  ip          inet,
  user_agent  text,
  details     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX security_events_created_idx ON security_events (created_at DESC);
CREATE INDEX security_events_user_idx ON security_events (user_id, created_at DESC);

CREATE TABLE account_status_history (
  id          bigserial PRIMARY KEY,
  user_id     uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  old_status  text,
  new_status  text NOT NULL,
  reason      text CHECK (length(reason) <= 300),
  changed_by  uuid REFERENCES users (id),
  changed_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX account_status_history_user_idx ON account_status_history (user_id, changed_at DESC);
