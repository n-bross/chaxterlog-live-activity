#!/usr/bin/env bash
set -euo pipefail

# Run on the Mac that should host the desktop-to-iPhone development service.
# This installs the official sync CLI and prepares a VS Code workspace; it never runs ChaxterLog.
if [[ "$(uname -s)" != Darwin ]]; then
  echo "Bitte dieses Setup auf deinem Mac ausführen." >&2
  exit 1
fi
for program in node npm git; do
  if ! command -v "$program" >/dev/null 2>&1; then
    echo "Fehlt: $program. Bitte zuerst installieren." >&2
    exit 1
  fi
done
if ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 20 ? 0 : 1)'; then
  echo "Node.js 20 oder neuer wird benötigt." >&2
  exit 1
fi

chaxter_workspace="${1:-$HOME/Developer/chaxterlog-scripting}"
mkdir -p "$chaxter_workspace/scripts" "$chaxter_workspace/.vscode"
cd "$chaxter_workspace"
# Absolute from here on, so a relative argument is not resolved a second time.
chaxter_workspace="$PWD"

# Only create missing configuration; preserve a previously configured workspace.
node <<'JS'
const fs = require('node:fs')
function create(path, value) {
  // 'wx' fails if the file appeared in the meantime, so an existing file is never truncated.
  try { fs.writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' }) }
  catch (error) { if (error.code !== 'EEXIST') throw error }
}
create('package.json', {
  name: 'chaxterlog-scripting-desktop', private: true,
  scripts: { remote: 'scripting-cli start --bonjour' },
  dependencies: { 'scripting-cli': '1.5.0' },
})
// An existing manifest keeps its scripts; only the missing "remote" script is added.
let manifest
try { manifest = JSON.parse(fs.readFileSync('package.json', 'utf8')) }
catch (error) { console.error(`package.json kann nicht gelesen werden: ${error.message}`); process.exit(1) }
if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) { console.error('package.json ist kein JSON-Objekt.'); process.exit(1) }
if (manifest.scripts !== undefined && (typeof manifest.scripts !== 'object' || manifest.scripts === null || Array.isArray(manifest.scripts))) {
  console.error('package.json: "scripts" ist kein Objekt. Bitte "remote": "scripting-cli start --bonjour" selbst ergänzen.'); process.exit(1)
}
if (!manifest.scripts?.remote) {
  manifest.scripts = { ...(manifest.scripts ?? {}), remote: 'scripting-cli start --bonjour' }
  fs.writeFileSync('package.json', JSON.stringify(manifest, null, 2) + '\n')
}
create('scripting.config.json', {
  editor: 'vscode', port: 4000, autoOpen: true, generateTsConfig: true,
  logLevel: 'info', ignore: ['tests', 'README.md', '*.log'],
})
create('.vscode/tasks.json', {
  version: '2.0.0', tasks: [{ label: 'Scripting: iPhone verbinden', type: 'shell',
    command: 'npm run remote', problemMatcher: [],
    presentation: { reveal: 'always', panel: 'dedicated' } }],
})
JS

npm install --no-audit --no-fund --save-exact scripting-cli@1.5.0

if [[ ! -e scripts/ChaxterLog ]]; then
  git clone https://github.com/n-bross/chaxterlog-live-activity.git scripts/ChaxterLog
else
  # Also accepts linked worktrees and --separate-git-dir checkouts (.git is a file there), but not
  # a plain folder inside some enclosing repository.
  project_root="$(cd scripts/ChaxterLog && pwd -P)"
  git_root="$(git -C scripts/ChaxterLog rev-parse --show-toplevel 2>/dev/null || true)"
  if [[ -z "$git_root" || "$(cd "$git_root" && pwd -P)" != "$project_root" ]]; then
    echo "scripts/ChaxterLog existiert bereits. Der vorhandene Ordner wird nicht überschrieben." >&2
    exit 1
  fi
fi

# The port actually configured, which may differ from the default in an existing workspace.
chaxter_port="$(node -e 'try { const p = require("./scripting.config.json").port; process.stdout.write(String(p ?? "")) } catch {}')"

if command -v code >/dev/null 2>&1; then
  code --new-window "$chaxter_workspace"
fi
printf 'Vorbereitet: %s\n' "$chaxter_workspace"
printf '%s\n' 'Zum Verbinden im VS-Code-Terminal: npm run remote'
if [[ -n "$chaxter_port" ]]; then
  printf 'Dann in Scripting auf dem iPhone Remote Coding öffnen und diesen Mac auf Port %s auswählen.\n' "$chaxter_port"
else
  printf '%s\n' 'Dann in Scripting auf dem iPhone Remote Coding öffnen und diesen Mac auf dem Port auswählen, den npm run remote anzeigt.'
fi
