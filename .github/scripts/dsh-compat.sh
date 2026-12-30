#!/usr/bin/env bash
# Compatibility check run on the CI runner, where the matrix DSH version is
# installed globally from npm. Installs this checkout into a fresh web profile,
# starts DSH web, and verifies that the plugin loaded and its configuration RPC
# answers. DSH_COMPAT_SOURCE and DSH_COMPAT_LOGS select the checkout and the
# log directory.
set -euo pipefail

expected="${DSH_VERSION:?DSH_VERSION is required}"
src="${DSH_COMPAT_SOURCE:-$(cd "$(dirname "$0")/../.." && pwd)}"
logs="${DSH_COMPAT_LOGS:-${TMPDIR:-/tmp}/dsh-compat-logs}"
mkdir -p "$logs"

export DSH_HOME="${DSH_HOME:-/tmp/dsh-home}"
export DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG="$logs/workspace-superagent.log"
install_log="$logs/plugin-install.log"
schema_file="$logs/config-schema.json"
schema_err="$logs/config-schema.err"
web_log="$logs/dsh-web.log"

fail() {
  echo "FAIL: $*" >&2
  exit 1
}

# `lib/` is build output and is not committed (ADR 0031). The checkout has to
# be built before this script runs (the CI job runs `npm ci` and
# `npm run build` first), otherwise `dsh plugin add` fails to install the
# plugin. Keep the build outside this script so a build failure cannot be
# mistaken for a compatibility failure.

actual="$(dsh --version | tail -n 1 | tr -d '\r')"
echo "Installed DSH version: $actual (expected $expected)"
[ "$actual" = "$expected" ] || fail "installed DSH version $actual does not match $expected"

echo "Installing the plugin into a fresh web profile..."
if ! dsh plugin --profile web add "file:$src" >"$install_log" 2>&1; then
  cat "$install_log"
  fail "dsh plugin add failed"
fi
tail -n 5 "$install_log"

echo "Checking the composed profile schema..."
dsh --profile web --dump-config-schema >"$schema_file" 2>"$schema_err" || true
SCHEMA_FILE="$schema_file" node - <<'NODE'
const fs = require('node:fs')
const dump = JSON.parse(fs.readFileSync(process.env.SCHEMA_FILE, 'utf8'))
const entries = dump['x-cordis']?.entries ?? []
const entry = entries.find((item) => item.id === 'workspace-superagent')
if (!entry) {
  console.error('FAIL: workspace-superagent is missing from the composed profile')
  process.exit(1)
}
if (entry.status !== 'schema') {
  console.error(`FAIL: workspace-superagent config schema status is ${JSON.stringify(entry.status)}`)
  process.exit(1)
}
const diagnostics = (dump['x-cordis']?.diagnostics ?? [])
  .filter((item) => /workspace-superagent|dsh-workspace-superagent/.test(item.message))
if (diagnostics.length > 0) {
  console.error(`FAIL: profile diagnostics mention the plugin: ${JSON.stringify(diagnostics)}`)
  process.exit(1)
}
console.log(`composed profile entry: ${entry.name} (${entry.status})`)
NODE

web_pid=""
cleanup() {
  if [ -n "$web_pid" ]; then
    kill "$web_pid" 2>/dev/null || true
    wait "$web_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT

echo "Starting DSH web..."
cd /tmp
dsh --profile web --no-open --port 3099 >"$web_log" 2>&1 &
web_pid=$!

for _ in $(seq 1 120); do
  if grep -q '^dsh web: ' "$web_log" 2>/dev/null; then break; fi
  if ! kill -0 "$web_pid" 2>/dev/null; then
    cat "$web_log"
    fail "dsh web exited before becoming ready"
  fi
  sleep 1
done
if ! grep -q '^dsh web: ' "$web_log"; then
  cat "$web_log"
  fail "dsh web did not become ready within 120s"
fi

url="$(grep '^dsh web: ' "$web_log" | tail -n 1 | sed 's/^dsh web: //')"
echo "Exchanging the launch token for a session cookie..."
cookie_jar="$logs/cookies.txt"
status="$(curl -sS -o /dev/null -w '%{http_code}' -c "$cookie_jar" "$url")"
[ "$status" = "303" ] || { cat "$web_log"; fail "launch-token exchange returned HTTP $status"; }

echo "Checking the plugin configuration RPC..."
response_file="$logs/admin-describe.json"
status="$(curl -sS -b "$cookie_jar" -H 'content-type: application/json' -X POST \
  http://127.0.0.1:3099/workspace-superagent-admin/describe \
  -d '{"type":"client-request","rpcId":"compat-describe","method":"describe","payload":{}}' \
  -o "$response_file" -w '%{http_code}')"
if [ "$status" != "200" ]; then
  cat "$web_log"
  cat "$response_file" 2>/dev/null || true
  fail "admin RPC returned HTTP $status"
fi
RESPONSE_FILE="$response_file" node - <<'NODE'
const fs = require('node:fs')
const envelope = JSON.parse(fs.readFileSync(process.env.RESPONSE_FILE, 'utf8'))
if (envelope.type !== 'server-response' || envelope.result?.ok !== true) {
  console.error(`FAIL: unexpected RPC response: ${JSON.stringify(envelope).slice(0, 500)}`)
  process.exit(1)
}
const value = envelope.result.value
if (value?.status?.ready !== true) {
  console.error(`FAIL: plugin service is not ready: ${JSON.stringify(value?.status)}`)
  process.exit(1)
}
if (typeof value.config !== 'object' || value.config === null || !Array.isArray(value.config.workspaces)) {
  console.error('FAIL: describe did not return the plugin configuration')
  process.exit(1)
}
console.log(`config RPC: ready=${value.status.ready} workspaces=${value.config.workspaces.length} revision=${value.revision}`)
NODE

grep -q 'ready: 0 workspace' "$DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG" 2>/dev/null \
  || { cat "$DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG" 2>/dev/null || true; fail "plugin never reported ready"; }
if grep -q 'startup failed' "$DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG"; then
  cat "$DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG"
  fail "plugin startup failed"
fi
if grep -qE 'workspace-superagent.*(failed|did not activate)' "$web_log"; then
  cat "$web_log"
  fail "DSH reported a workspace-superagent activation failure"
fi

echo "PASS: DSH $expected loaded the plugin and the configuration RPC is ready"
