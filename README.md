# Fresh Choice: workforce scheduling PWA

Scheduling, availability, sickness and shift-cover management for the three Fresh Choice
supermarkets. One central app and PostgreSQL database; installable on phones and desktops.

| | |
|---|---|
| **Managers** | Weekly / monthly / daily schedules, automatic generation with explanations, validation before publishing, version history, availability review, cover and sickness handling, announcements, employee accounts |
| **Employees** | Submit weekly or monthly availability, see confirmed shifts, Call Sick, Find Cover, take colleagues' shifts, notifications, profile |
| **Administrators** | Branches, managers, skills, staffing requirements, scheduling policy (versioned), working-time profiles, system settings, audit and security logs |

There is no demo data. Everything is entered through the first-run setup and the app.

## Documentation

| Document | Contents |
|---|---|
| [docs/REQUIREMENTS-ANALYSIS.md](docs/REQUIREMENTS-ANALYSIS.md) | Conflicts and gaps found in the specification, Dutch working-time law check, every decision taken |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Technology choices and why, structure, request flow, real-time sync, time zones, PWA |
| [docs/DATABASE.md](docs/DATABASE.md) | ER diagram, tables, integrity constraints, migrations and rollback |
| [docs/SCHEDULING.md](docs/SCHEDULING.md) | Rules engine, breaks, generation algorithm, fairness, validation, publication, availability, sickness and cover workflows |
| [docs/SECURITY.md](docs/SECURITY.md) | Security model, GDPR measures, known remaining risks |
| [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) | Self-hosting with Docker, PostgreSQL, Cloudflare Tunnel, HTTPS, first admin, backups, updates |
| [docs/TEST-REPORT.md](docs/TEST-REPORT.md) | What was tested, results, what is not verified |

## Quick start (local development)

Requirements: Node.js 22 or newer. Docker is not needed for development.

```powershell
npm install
```

```powershell
npm run dev:db
```

That starts a local PostgreSQL (embedded binaries, data in `server/.dev-db`). In a second terminal,
create `server/.env.dev` from the example below, then start the server:

```
NODE_ENV=development
DATABASE_URL=postgres://freshchoice:dev-only-password@127.0.0.1:54329/freshchoice
PUBLIC_ORIGIN=http://localhost:5173
SETUP_TOKEN=<any random string of 24+ characters>
LOG_LEVEL=info
```

```powershell
npx tsx watch --env-file=server/.env.dev server/src/index.ts
```

```powershell
npm run dev:web
```

Open http://localhost:5173 and complete the setup with your `SETUP_TOKEN`.

To run the built app from the server instead (as in production), build with `npm run build`,
set `PUBLIC_ORIGIN=http://localhost:3000` and `STATIC_DIR=web/dist`, and open http://localhost:3000.

## Tests

```powershell
npm test
```

Runs 88 automated tests: 29 scheduling-engine unit tests and 59 integration tests against a real,
throwaway PostgreSQL server that the test runner starts and deletes. See the test report for details.

## Project layout

```
server/              Fastify API (TypeScript)
  migrations/        SQL migrations (applied automatically on start)
  src/scheduling/    Pure scheduling engine: rules, breaks, generation, validation
  src/services/      Database-backed services (schedule, policy, users)
  src/routes/        HTTP routes per area
  src/auth/          Sessions, CSRF, authorisation guards
  test/              Unit and integration tests
web/                 React PWA (Vite)
  src/pages/         manager/, employee/, auth/
  src/styles/        Design tokens and component styles (light and dark)
deploy/              Backup, restore and secret scripts
docs/                Documentation
Dockerfile, docker-compose.yml, .env.example
```
