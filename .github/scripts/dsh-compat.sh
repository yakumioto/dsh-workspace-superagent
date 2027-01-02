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

actual="$(dsh --version | tail -n 1 | tr -d '\r')"
echo "Installed DSH version: $actual (expected $expected)"
[ "$actual" = "$expected" ] || fail "installed DSH version $actual does not match $expected"

# The sources are TypeScript and `lib/` is not versioned, so the checkout has to
# be built before it is installed. A `file:` install may only be a symlink to
# this directory, in which case the host reads `$src/lib/` directly.
echo "Building the checkout..."
if [ ! -d "$src/node_modules" ]; then
  ( cd "$src" && npm ci --no-audit --no-fund ) || fail "npm ci failed in the checkout"
fi
( cd "$src" && npm run build ) || fail "npm run build failed in the checkout"
[ -f "$src/lib/index.js" ] || fail "the build did not produce $src/lib/index.js"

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

# The plugin keeps its configuration in its own settings file under the
# Harness home (ADR 0043), so a fresh home is an empty configuration. Seed one
# workspace row and turn the poller off (the readiness and reclaim timers stay
# armed but find no PR tickets or worktree to act on), so nothing on the runner
# reaches a platform; the describe RPC below has to read and answer that
# document.
compat_workspace="$DSH_HOME/compat-workspace"
mkdir -p "$compat_workspace"
settings_dir="$DSH_HOME/storages/workspace_superagent"
# The script needs a fresh home: a reused one keeps the previous run's
# database and its disabled binding, and the plugin would report more than one
# workspace. Refuse rather than delete, since DSH_HOME may be a real one.
if [ -e "$settings_dir/settings.json" ] || [ -e "$settings_dir/superagent.db" ]; then
  fail "DSH_HOME $DSH_HOME already holds the plugin's storage; pass a fresh DSH_HOME"
fi
mkdir -p "$settings_dir"
cat > "$settings_dir/settings.json" <<JSON
{
  "pollIntervalMs": 0,
  "workspaces": [
    { "workspacePath": "$compat_workspace", "repository": "compat/workspace", "forge": "github" }
  ]
}
JSON
chmod 700 "$settings_dir"
chmod 600 "$settings_dir/settings.json"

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
const config = value.config
if (typeof config !== 'object' || config === null || Array.isArray(config)) {
  console.error(`FAIL: describe did not return the plugin configuration: ${JSON.stringify(config).slice(0, 500)}`)
  process.exit(1)
}
const workspaces = config.workspaces
if (!Array.isArray(workspaces) || workspaces.length !== 1 || workspaces[0]?.repository !== 'compat/workspace') {
  console.error(`FAIL: describe did not return the seeded workspace: ${JSON.stringify(workspaces).slice(0, 500)}`)
  process.exit(1)
}
console.log(`config RPC: ready=${value.status.ready} workspaces=${workspaces.length} revision=${value.revision}`)
NODE

grep -q 'ready: 1 workspace' "$DSH_WORKSPACE_SUPERAGENT_DEBUG_LOG" 2>/dev/null \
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
