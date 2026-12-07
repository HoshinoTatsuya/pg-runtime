#!/usr/bin/env bash
# Consumer matrix: the built package (npm pack) is installed into throwaway
# projects with different module settings, and in each one work WITHOUT a transaction
# annotation writes into a consumer table (`tx.insert(own table)`): the transaction
# type must be the consumer's drizzle, not a copy from the package declarations. Both tsc and ts-jest are checked: in real use a project on
# `module: commonjs` + TypeScript 6 + ts-jest 29 failed under ts-jest with TS2345
# ("Property 'config' is protected…": drizzle types from .d.ts and .d.cts of one
# installation), while tsc on the same tree was green.
#
# An ESM consumer (`"type": "module"`, nodenext/bundler) takes the package declarations
# by the `import` condition: without `.d.mts` it read the CJS package's `.d.ts`, drizzle from them
# resolved to `.d.cts`, while in the consumer it resolved to `.d.ts`, and `withTenant(tx)` gave
# TS2345 (two different `SQL` declarations of one installation).
#
# drizzle-orm 1.0 (`*-drizzle1`): ESM only, so a CommonJS consumer loads it through Node's `require` of
# an ES module, and its jest (CommonJS runtime) transforms drizzle's files as jest.drizzle-1.config.js
# does. `drizzle(pool)` does not use the pool on 1.0 (the argument is read as a config object and a
# default pool is created), so the consumer code says `drizzle({ client: pool })` there.
#
# Run: scripts/consumer-matrix.sh. Directories come from mkdtemp and are removed at the end.
# Tool versions are those of the consumer on which the defect showed up, plus
# cases on the latest drizzle-orm/pg/TypeScript (`*-latest`) and on drizzle-orm 1.0 (`*-drizzle1`).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/pg-runtime-consumers-XXXXXX")"
cleanup() {
  case "${WORK}" in
    "${TMPDIR:-/tmp}"/pg-runtime-consumers-*) rm -rf "${WORK}" ;;
  esac
}
trap cleanup EXIT

(cd "${ROOT}" && pnpm build >/dev/null && npm pack --silent --pack-destination "${WORK}" >/dev/null)
TARBALL="$(ls "${WORK}"/hoshinotatsuya-pg-runtime-*.tgz)"

CONSUMER_TS="import { drizzle } from 'drizzle-orm/node-postgres';
import { integer, pgTable } from 'drizzle-orm/pg-core';
import { Pool } from 'pg';
import { transactionKeepingFailure, withTenant, withAdvisoryLock, poolStats } from '@hoshinotatsuya/pg-runtime';

// skipLibCheck hides errors in the package declarations, and an unresolvable import in them
// silently becomes any: then the transaction is "accepted" by anything. The assertion
// below does not compile if even one export became any.
type IsAny<T> = 0 extends 1 & T ? true : false;
type NotAny<T> = IsAny<T> extends true ? never : true;
export const typed: [
  NotAny<typeof transactionKeepingFailure>, NotAny<typeof withTenant>, NotAny<typeof withAdvisoryLock>,
  NotAny<typeof poolStats>,
] = [true, true, true, true];

export const counters = pgTable('counters', { value: integer('value').notNull() });
export const tableName = 'counters';
export const bump = (pool: Pool) =>
  transactionKeepingFailure(drizzle(pool), async (tx) => {
    await tx.insert(counters).values({ value: 1 });
  });
// The consumer's OWN drizzle transaction is passed to a package function.
export const tenantScoped = (pool: Pool) =>
  drizzle(pool).transaction(async (tx) => {
    await withTenant(tx, 'tenant-a');
  });
"

SPEC_TS="import { tableName } from './consumer';

it('work without an annotation gets the consumer drizzle transaction', () => {
  expect(tableName).toBe('counters');
});
"

failures=0
run_case() {
  local label="$1" module="$2" resolution="$3" type="$4" jest="$5"
  local drizzle="${6:-0.45.2}" pg="${7:-8.21.0}" typescript="${8:-6.0.3}"
  local dir="${WORK}/${label}"
  mkdir -p "${dir}/src"
  cat >"${dir}/package.json" <<JSON
{
  "name": "consumer-${label}",
  "private": true,
  "type": "${type}",
  "dependencies": {
    "@hoshinotatsuya/pg-runtime": "file:${TARBALL}",
    "drizzle-orm": "${drizzle}",
    "pg": "${pg}"
  },
  "devDependencies": {
    "@types/jest": "30.0.0",
    "@types/node": "24.0.15",
    "@types/pg": "8.23.1",
    "jest": "30.4.2",
    "ts-jest": "29.4.11",
    "typescript": "${typescript}"
  }
}
JSON
  local resolution_line=""
  if [[ -n "${resolution}" ]]; then
    resolution_line="\"moduleResolution\": \"${resolution}\","
  fi
  cat >"${dir}/tsconfig.json" <<JSON
{
  "compilerOptions": {
    "module": "${module}",
    ${resolution_line}
    "target": "ES2024",
    "strict": true,
    "esModuleInterop": true,
    "skipLibCheck": true,
    "types": ["jest", "node"],
    "noEmit": true
  },
  "include": ["src"]
}
JSON
  if [[ "${drizzle}" == 1.* ]]; then
    printf '%s' "${CONSUMER_TS}" | sed 's#drizzle(pool)#drizzle({ client: pool })#g' >"${dir}/src/consumer.ts"
    grep -q 'drizzle({ client: pool })' "${dir}/src/consumer.ts" || { echo "${label}: consumer code not rewritten"; exit 1; }
  else
    printf '%s' "${CONSUMER_TS}" >"${dir}/src/consumer.ts"
  fi
  # ESM with nodenext requires an extension in a relative import; the CJS jest runner does not.
  if [[ "${type}" == "module" && "${resolution}" == "nodenext" ]]; then
    printf '%s' "${SPEC_TS}" | sed "s#'./consumer'#'./consumer.js'#" >"${dir}/src/consumer.spec.ts"
  else
    printf '%s' "${SPEC_TS}" >"${dir}/src/consumer.spec.ts"
  fi
  if [[ "${drizzle}" == 1.* ]]; then
    # drizzle-orm 1.x files by their real path in the pnpm store (jest resolves symlinks): transpiled
    # to CommonJS without a type check; the rest of node_modules is not transformed.
    cat >"${dir}/jest.config.js" <<'JS'
const DRIZZLE_1_FILES = '/drizzle-orm@1\\.[^/]*/node_modules/drizzle-orm/';
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
    [`${DRIZZLE_1_FILES}.+\\.js$`]: [
      'ts-jest',
      { tsconfig: { allowJs: true, isolatedModules: true, module: 'commonjs', target: 'es2023', esModuleInterop: true } },
    ],
  },
  transformIgnorePatterns: [`^(?!.*${DRIZZLE_1_FILES}).*/node_modules/`],
  maxWorkers: 2,
};
JS
  else
    cat >"${dir}/jest.config.js" <<'JS'
module.exports = {
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }] },
  maxWorkers: 2,
};
JS
  fi
  (cd "${dir}" && pnpm install --prefer-offline --silent >"${dir}/install.log" 2>&1) || {
    echo "${label}: install failed"; tail -5 "${dir}/install.log"; failures=$((failures + 1)); return
  }
  if (cd "${dir}" && node_modules/.bin/tsc -p tsconfig.json >"${dir}/tsc.log" 2>&1); then
    echo "${label}: tsc green"
  else
    echo "${label}: tsc RED"; head -5 "${dir}/tsc.log"; failures=$((failures + 1))
  fi
  # Runtime of the same condition the declarations choose: import for an ESM project, require for CJS.
  # The pool check reads startup parameters with the CONSUMER's pg code (pg/lib/connection-parameters):
  # a string without a host with options is refused, a clean one passes.
  local runtime='const p = require("@hoshinotatsuya/pg-runtime"); const PG = require("pg"); if (typeof p.withTenant !== "function") process.exit(1); const { Pool } = PG; const bad = new Pool({ connectionString: "postgres://u@/db?host=/tmp&options=-c%20x%3D1" }); let refused = false; try { p.assertPoolerCompatible(bad); } catch (e) { refused = e.name === "PoolerIncompatibleError"; } p.assertPoolerCompatible(new Pool({ connectionString: "postgres://u@h/db" })); if (!refused) process.exit(2);'
  local input_type=commonjs
  if [[ "${type}" == "module" ]]; then
    runtime='const p = await import("@hoshinotatsuya/pg-runtime"); const PG = (await import("pg")).default; if (typeof p.withTenant !== "function") process.exit(1); const { Pool } = PG; const bad = new Pool({ connectionString: "postgres://u@/db?host=/tmp&options=-c%20x%3D1" }); let refused = false; try { p.assertPoolerCompatible(bad); } catch (e) { refused = e.name === "PoolerIncompatibleError"; } p.assertPoolerCompatible(new Pool({ connectionString: "postgres://u@h/db" })); if (!refused) process.exit(2);'
    input_type=module
  fi
  if (cd "${dir}" && node --input-type="${input_type}" -e "${runtime}" >"${dir}/runtime.log" 2>&1); then
    echo "${label}: entry runtime green"
  else
    echo "${label}: entry runtime RED"; head -5 "${dir}/runtime.log"; failures=$((failures + 1))
  fi
  if [[ "${jest}" == "jest" ]]; then
    if (cd "${dir}" && node_modules/.bin/jest --maxWorkers=2 >"${dir}/jest.log" 2>&1); then
      echo "${label}: ts-jest green ($(grep -E '^Tests:' "${dir}/jest.log"))"
    else
      echo "${label}: ts-jest RED"; grep -E 'TS[0-9]+|Tests:' "${dir}/jest.log" | head -5; failures=$((failures + 1))
    fi
  fi
}

run_case commonjs commonjs "" commonjs jest
run_case node16 node16 node16 commonjs jest
run_case nodenext nodenext nodenext commonjs jest
run_case bundler-esm esnext bundler module tsc-only
run_case nodenext-esm nodenext nodenext module tsc-only
# Latest dependency versions. ts-jest 29 does not support TypeScript 7, so only tsc runs under it.
run_case commonjs-latest commonjs "" commonjs jest 0.45.4 8.23.1
run_case nodenext-esm-latest nodenext nodenext module tsc-only 0.45.4 8.23.1
run_case nodenext-esm-ts7 nodenext nodenext module tsc-only 0.45.4 8.23.1 7.0.2
run_case commonjs-ts7 commonjs "" commonjs tsc-only 0.45.4 8.23.1 7.0.2
# drizzle-orm 1.0: CommonJS consumers (ts-jest included) and ESM consumers, TypeScript 6 and 7.
run_case commonjs-drizzle1 commonjs "" commonjs jest 1.0.0-rc.6 8.23.1
run_case nodenext-drizzle1 nodenext nodenext commonjs jest 1.0.0-rc.6 8.23.1
run_case bundler-esm-drizzle1 esnext bundler module tsc-only 1.0.0-rc.6 8.23.1
run_case nodenext-esm-drizzle1 nodenext nodenext module tsc-only 1.0.0-rc.6 8.23.1
run_case nodenext-esm-drizzle1-ts7 nodenext nodenext module tsc-only 1.0.0-rc.6 8.23.1 7.0.2

if [[ "${failures}" -gt 0 ]]; then
  echo "consumer matrix: ${failures} red"
  exit 1
fi
echo "consumer matrix: all green"
