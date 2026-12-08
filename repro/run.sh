#!/bin/sh
# Runs every reproduction (repro/NN-*.mjs) against drizzle-orm 0.45.4 and 1.0.0-rc.6:
#   1. builds the package from this checkout and unpacks it into each line's node_modules,
#   2. installs repro/package-lock.json (pg, both drizzle-orm lines; never the library's own lockfile),
#   3. starts Postgres (17.11 pinned by digest; REPRO_PG_IMAGE=<image> runs another one) and PgBouncer
#      (repro/compose.yml) on ports Docker picks, and prints the server version the run got,
#   4. runs the scripts one after another and removes the containers.
# Exits non-zero if any script does: a script fails when an outcome differs from the documented one.
#
# Usage: sh repro/run.sh [name-filter]      e.g. sh repro/run.sh 03
# Needs Node.js >= 24, pnpm, Docker with compose, and `pnpm install` done in the repository root.
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPRO="${ROOT}/repro"
FILTER="${1:-}"
PROJECT="pg-runtime-repro-$$"

node -e 'if (Number(process.versions.node.split(".")[0]) < 24) { console.error("Node.js >= 24 is required, found " + process.version); process.exit(1); }'

echo "building the package from this checkout"
rm -rf "${REPRO}/.pack"
mkdir -p "${REPRO}/.pack"
(cd "${ROOT}" && pnpm run build >/dev/null && npm pack --silent --pack-destination "${REPRO}/.pack" >/dev/null)
TARBALL="$(ls "${REPRO}"/.pack/hoshinotatsuya-pg-runtime-*.tgz)"

echo "installing repro/package-lock.json"
(cd "${REPRO}" && npm ci --no-audit --no-fund --loglevel=error >/dev/null)
for line in drizzle-0.45 drizzle-1.0; do
  target="${REPRO}/lines/${line}/node_modules/@hoshinotatsuya/pg-runtime"
  rm -rf "${target}"
  mkdir -p "${target}"
  # What `npm install <tarball>` would do (the package has no dependencies of its own, only peers),
  # but into THIS line's folder, so the package resolves this line's drizzle-orm.
  tar -xzf "${TARBALL}" -C "${target}" --strip-components=1
done

cleanup() {
  docker compose -p "${PROJECT}" -f "${REPRO}/compose.yml" down -v --remove-orphans >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "starting Postgres and PgBouncer (docker compose project ${PROJECT})"
if ! docker compose -p "${PROJECT}" -f "${REPRO}/compose.yml" up -d --wait >"${REPRO}/.pack/compose.log" 2>&1; then
  cat "${REPRO}/.pack/compose.log" >&2
  docker compose -p "${PROJECT}" -f "${REPRO}/compose.yml" logs >&2
  exit 1
fi
port_of() {
  docker compose -p "${PROJECT}" -f "${REPRO}/compose.yml" port "$1" 5432 | sed 's/.*://'
}
REPRO_PG_URL="postgres://postgres@127.0.0.1:$(port_of postgres)/postgres"
REPRO_POOLER_URL="postgres://postgres@127.0.0.1:$(port_of pgbouncer)/postgres"
export REPRO_PG_URL REPRO_POOLER_URL

ready=0
for _ in $(seq 1 60); do
  if (cd "${REPRO}" && node -e '
    const { Client } = require("pg");
    const c = new Client({ connectionString: process.env.REPRO_POOLER_URL });
    c.connect().then(() => c.query("select 1")).then(() => c.end()).then(() => process.exit(0), () => process.exit(1));
  ') 2>/dev/null; then
    ready=1
    break
  fi
  sleep 0.5
done
if [ "${ready}" != 1 ]; then
  echo "PgBouncer did not start" >&2
  docker compose -p "${PROJECT}" -f "${REPRO}/compose.yml" logs >&2
  exit 1
fi
# The version the run actually got (REPRO_PG_IMAGE may name any image), asked from the server itself.
(cd "${REPRO}" && node -e '
  const { Client } = require("pg");
  const c = new Client({ connectionString: process.env.REPRO_PG_URL });
  c.connect()
    .then(() => c.query("SHOW server_version"))
    .then((r) => { console.log(`PostgreSQL ${r.rows[0].server_version}, PgBouncer in transaction mode in front`); return c.end(); })
    .catch((e) => { console.error(e); process.exit(1); });
')

failed=0
count=0
for script in "${REPRO}"/[0-9][0-9]-*.mjs; do
  case "$(basename "${script}")" in
    *"${FILTER}"*) ;;
    *) continue ;;
  esac
  count=$((count + 1))
  if ! node "${script}"; then
    failed=$((failed + 1))
  fi
done

echo
if [ "${count}" = 0 ]; then
  echo "no reproduction matches '${FILTER}'" >&2
  exit 1
fi
if [ "${failed}" -gt 0 ]; then
  echo "reproductions: ${failed} of ${count} FAILED"
  exit 1
fi
echo "reproductions: all ${count} behaved as documented"
