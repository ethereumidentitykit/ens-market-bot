#!/bin/sh
# A private socket keeps this development cluster separate from system PostgreSQL.
set -eu
cd "$(dirname "$0")/.."
cluster="$PWD/.bot-local/postgres"
socket="$PWD/.bot-local/socket"
port=55432
# Homebrew's libpq also ships initdb, without the postgres server binary.
if command -v postgres >/dev/null; then
  PATH="$(dirname "$(command -v postgres)"):$PATH"
elif command -v brew >/dev/null; then
  PATH="$(brew --prefix postgresql@16)/bin:$PATH"
fi
umask 077
mkdir -p "$socket"
if [ ! -f "$cluster/PG_VERSION" ]; then
  initdb -D "$cluster" -U postgres --encoding=UTF8 --no-locale --auth-local=trust --auth-host=scram-sha-256 > /dev/null
fi
if ! pg_ctl -D "$cluster" status > /dev/null; then
  # The socket path may contain spaces in other checkouts.
  pg_ctl -D "$cluster" -l "$cluster/server.log" -o "-c listen_addresses='' -k \"$socket\" -p $port" -w start
fi
if [ "$(psql -X -w -h "$socket" -p "$port" -U postgres -d postgres -At -v ON_ERROR_STOP=1 -c "SELECT 1 FROM pg_database WHERE datname = 'ens_market_bot'")" != "1" ]; then
  createdb -w -h "$socket" -p "$port" -U postgres ens_market_bot
fi
node -e 'console.log("POSTGRES_URL=postgresql://postgres@localhost:55432/ens_market_bot?host=" + encodeURIComponent(process.argv[1]))' "$socket"
