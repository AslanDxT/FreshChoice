#!/bin/sh
# Restores a backup into the running database. DESTRUCTIVE: replaces current data.
#   deploy/restore.sh backups/freshchoice-YYYYmmdd-HHMMSS.dump
set -eu
cd "$(dirname "$0")/.."
FILE=${1:?Usage: deploy/restore.sh <backup file>}
[ -f "$FILE" ] || { echo "No such file: $FILE"; exit 1; }
printf 'This replaces ALL data in the Fresh Choice database with %s.\nType RESTORE to continue: ' "$FILE"
read -r answer
[ "$answer" = "RESTORE" ] || { echo "Cancelled."; exit 1; }
docker compose stop app cloudflared
docker compose exec -T db sh -c 'pg_restore --clean --if-exists --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$FILE"
docker compose start app cloudflared
echo "Restore finished. Check: docker compose logs -f app"
