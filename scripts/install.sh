#!/usr/bin/env bash
# Installs the AE Motion MCP plugin for After Effects (macOS) and builds the MCP server.
#   1. npm install && npm run build   (dist/ and uxp/plugin/host.js)
#   2. check the built server starts (scripts/check.ts)
#   3. package the UXP plugin and install it with Adobe's plugin installer (scripts/install-plugin.ts; it also removes
#      the CEP panel of ae-motion 2.x)
#   4. install.json next to the bridge file (repo path, PATH) for the plugin's Update button, which the server runs
#   5. register the server with Claude Desktop and Claude Code (scripts/register.ts; AE_MCP_REGISTER=0 skips it)
set -euo pipefail
HERE="$(cd "$(dirname "$0")/.." && pwd)"

if [ "$(uname)" != "Darwin" ]; then echo "On Windows run scripts/install.ps1"; exit 1; fi

# Node 22.18+ runs the TypeScript build scripts directly (type stripping)
if ! command -v node >/dev/null || ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)'; then
  echo "Node.js 22.18 or later is needed (found: $(node --version 2>/dev/null || echo none)). Install it from https://nodejs.org, then run this again."; exit 1
fi

# Build first: uxp/plugin/host.js is generated from host/.
(cd "$HERE" && npm install && npm run build)
# Fail here, not at the first tool call, if the build does not start
node "$HERE/scripts/check.ts"

# The plugin: packaged as build/ae-motion-mcp.ccx and installed through Adobe's plugin installer
PLUGIN_OK=1
node "$HERE/scripts/install-plugin.ts" --install || PLUGIN_OK=0

# For the plugin's Update button (the MCP server runs the update): where the repo is, and a PATH that finds git, node
# and npm (MCP clients start the server with a minimal PATH, so it would not find Homebrew or nvm installs).
node -e 'const fs=require("fs"),p=require("path"),f=process.env.AE_MCP_BRIDGE_FILE||p.join(require("os").homedir(),".ae-motion-mcp","bridge.json");fs.mkdirSync(p.dirname(f),{recursive:true});fs.writeFileSync(p.join(p.dirname(f),"install.json"),JSON.stringify({repo:process.argv[1],path:process.env.PATH}))' "$HERE"

echo
node "$HERE/scripts/register.ts"

cat <<EOF

Done.$([ "$PLUGIN_OK" = 1 ] || printf '\nThe plugin is NOT installed yet: double-click %s to install it.' "$HERE/build/ae-motion-mcp.ccx")

1. Restart After Effects (2027 / 27.0 or later), then open Window > UXP Plugins > AE Motion MCP and keep it open
   (dock it). It says "connected" once your AI client has started the MCP server.
   node "$HERE/scripts/check.ts" --ae then says what, if anything, is still missing.
2. Other MCP clients: run node "$HERE/dist/index.js" as a stdio server.
EOF
