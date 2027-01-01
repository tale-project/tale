#!/bin/sh
# Install Playwright browsers for the MCP's BUNDLED playwright without its
# own downloader: the bundled playwright's out-of-process download/extract
# helper (oopDownloadBrowserMain) can deadlock mid-extraction under buildkit
# (zero-CPU hang holding a half-written file), and silently hangs the build.
# System curl + unzip do the same job reliably.
#
# Revision coupling stays automatic: install locations and URLs come from
# `playwright install --dry-run`, i.e. from the bundled registry itself —
# bumping PLAYWRIGHT_MCP_VERSION re-resolves everything. Honors
# PLAYWRIGHT_BROWSERS_PATH and PLAYWRIGHT_DOWNLOAD_HOST like the real
# installer. Only the official Chromium headless shell is needed: ordinary
# chromium.launch({ headless: true }) already selects it. The MCP's chromium
# channel selects full Chromium instead, so the launcher reads the executable
# recorded below and passes its supported --executable-path option.
# INSTALLATION_COMPLETE is the marker file the registry expects.
set -eu

PLAYWRIGHT_BIN="$1" # bundled playwright CLI
BROWSER_MANIFEST="$2" # root-owned metadata, outside the writable browser cache

plan=$("$PLAYWRIGHT_BIN" install --dry-run --only-shell chromium)
echo "$plan"

echo "$plan" | awk '
  /Install location:/ { dir = $3 }
  /Download url:/     { print dir, $3 }
' | sort -u | while read -r dir url; do
  echo "installing $dir"
  tmp=$(mktemp /tmp/pw-browser-XXXXXX.zip)
  curl -fsSL --retry 3 -o "$tmp" "$url"
  mkdir -p "$dir"
  unzip -q "$tmp" -d "$dir"
  rm -f "$tmp"
  touch "$dir/INSTALLATION_COMPLETE"
done

# The plan names the folder of the headless shell but not the program in it, and
# Playwright keeps its registry to itself. The archive's own folder differs per
# architecture, so look for the program by its name instead of guessing a path,
# and fail the build unless it is there exactly once and can be run.
shell_dir=$(echo "$plan" | awk '/Install location:/ && $3 ~ /\/chromium_headless_shell-[0-9]+$/ { print $3 }')
node - "$PLAYWRIGHT_BIN" "$BROWSER_MANIFEST" "$shell_dir" <<'NODEEOF'
const fs = require('node:fs');
const path = require('node:path');
const cli = fs.realpathSync(process.argv[2]);
const paths = [path.dirname(cli)];
const shellDir = process.argv[4];
if (!shellDir) throw new Error('the plan names no Chromium headless shell');
const programs = fs
  .readdirSync(shellDir, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && entry.name === 'chrome-headless-shell');
if (programs.length !== 1)
  throw new Error(`expected one chrome-headless-shell in ${shellDir}, found ${programs.length}`);
const executablePath = path.join(programs[0].parentPath, programs[0].name);
fs.accessSync(executablePath, fs.constants.X_OK);
const serverPackage = require.resolve('@playwright/mcp/package.json', { paths });
const server = fs.realpathSync(path.join(path.dirname(serverPackage), 'cli.js'));
const serverVersion = JSON.parse(fs.readFileSync(serverPackage, 'utf8')).version;
const manifest = process.argv[3];
fs.mkdirSync(path.dirname(manifest), { recursive: true });
fs.writeFileSync(manifest, JSON.stringify({ executablePath, server, serverVersion, browsersPath: path.dirname(shellDir) }));
NODEEOF
