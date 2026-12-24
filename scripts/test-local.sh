#!/usr/bin/env bash
set -euo pipefail
for cmd in initdb pg_ctl; do command -v "$cmd" >/dev/null || { echo "Missing $cmd; install local PostgreSQL 16+"; exit 1; }; done
RUNDIR=$(mktemp -d /tmp/workspace-pass.XXXXXXXX)
chmod 700 "$RUNDIR"
cleanup(){ pg_ctl -D "$RUNDIR/db" -m fast -w stop >/dev/null 2>&1 || true; rm -rf "$RUNDIR"; }
trap cleanup EXIT
initdb -D "$RUNDIR/db" --auth-local=trust --auth-host=scram-sha-256 -U fixture >/dev/null
pg_ctl -D "$RUNDIR/db" -o "-h '' -k $RUNDIR" -l "$RUNDIR/postgres.log" -w start >/dev/null
export TEST_DB_URL="$(node -e 'process.stdout.write("postgresql://fixture@localhost/postgres?host="+encodeURIComponent(process.argv[1]))' "$RUNDIR")"
if [[ "${1:-}" == demo ]]; then
  node scripts/demo.mjs
else
  node --test test/*.test.mjs
fi
