#!/bin/sh
# PostgreSQL backups for Fresh Choice.
#   backup.sh            one backup now
#   backup.sh --loop     one backup every night at 02:30 UTC, keeping BACKUP_KEEP_DAYS days
# Output: /backups/freshchoice-YYYYmmdd-HHMMSS.dump (pg_dump custom format, compressed)
set -eu

umask 077
printf '%s:5432:%s:%s:%s\n' "$PGHOST" "$PGDATABASE" "$PGUSER" "$(cat /run/secrets/postgres_password)" > /tmp/.pgpass
chmod 600 /tmp/.pgpass

run_backup() {
  ts=$(date -u +%Y%m%d-%H%M%S)
  out="/backups/freshchoice-$ts.dump"
  pg_dump --format=custom --compress=9 --no-owner --file="$out.partial"
  mv "$out.partial" "$out"
  # Quick integrity check: the archive's table of contents must be readable.
  pg_restore --list "$out" > /dev/null
  find /backups -name 'freshchoice-*.dump' -mtime +"${BACKUP_KEEP_DAYS:-14}" -delete
  echo "$(date -u +%FT%TZ) backup written: $out"
}

if [ "${1:-}" = "--loop" ]; then
  while true; do
    now=$(date -u +%s)
    next=$(date -u -d "$(date -u +%F) 02:30" +%s 2>/dev/null || echo $((now + 86400)))
    [ "$next" -le "$now" ] && next=$((next + 86400))
    sleep $((next - now))
    run_backup || echo "$(date -u +%FT%TZ) BACKUP FAILED" >&2
  done
else
  run_backup
fi
