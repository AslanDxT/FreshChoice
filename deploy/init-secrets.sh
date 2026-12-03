#!/bin/sh
# Creates the database password and connection-string secret files (once).
set -eu
cd "$(dirname "$0")/.."
mkdir -p secrets backups
chmod 700 secrets
if [ ! -f secrets/postgres_password.txt ]; then
  umask 077
  openssl rand -base64 36 | tr -d '\n/+=' > secrets/postgres_password.txt
  echo "Created secrets/postgres_password.txt"
fi
DB=${POSTGRES_DB:-freshchoice}
USER=${POSTGRES_USER:-freshchoice}
printf 'postgres://%s:%s@db:5432/%s' "$USER" "$(cat secrets/postgres_password.txt)" "$DB" > secrets/database_url.txt
# The containers run as their own unprivileged users, so the files must be readable by them.
# The secrets folder (700) still keeps other users on the host out.
chmod 644 secrets/*.txt
echo "Wrote secrets/database_url.txt"
