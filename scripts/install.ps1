# Installs the AE Motion MCP plugin for After Effects (Windows) and builds the MCP server.
#   1. npm install; npm run build   (dist\ and uxp\plugin\host.js)
#   2. check the built server starts (scripts\check.ts)
#   3. package the UXP plugin and install it with Adobe's plugin installer (scripts\install-plugin.ts; it also removes
#      the CEP panel of ae-motion 2.x)
#   4. install.json next to the bridge file (repo path, PATH) for the plugin's Update button, which the server runs
#   5. register the server with Claude Desktop and Claude Code (scripts\register.ts; AE_MCP_REGISTER=0 skips it)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $PSScriptRoot

# Node 22.18+ runs the TypeScript build scripts directly (type stripping)
$nodeVersion = if (Get-Command node -ErrorAction SilentlyContinue) { (node --version) } else { "none" }
if ($nodeVersion -notmatch '^v(\d+)\.(\d+)' -or [int]$Matches[1] -lt 22 -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -lt 18)) {
  throw "Node.js 22.18 or later is needed (found: $nodeVersion). Install it from https://nodejs.org, then run this again."
}

# Build first: uxp\plugin\host.js is generated from host\.
Push-Location $here
try {
  npm install
  if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
} finally {
  Pop-Location
}
# Fail here, not at the first tool call, if the build does not start
node (Join-Path $here "scripts\check.ts")
if ($LASTEXITCODE -ne 0) { throw "the built server does not start" }

# The plugin: packaged as build\ae-motion-mcp.ccx and installed through Adobe's plugin installer
node (Join-Path $here "scripts\install-plugin.ts") --install
$pluginOk = ($LASTEXITCODE -eq 0)

# For the plugin's Update button (the MCP server runs the update): where the repo is, and a PATH that finds git, node and npm.
$bridge = if ($env:AE_MCP_BRIDGE_FILE) { $env:AE_MCP_BRIDGE_FILE } else { Join-Path $env:USERPROFILE ".ae-motion-mcp\bridge.json" }
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $bridge) | Out-Null
@{ repo = $here; path = $env:PATH } | ConvertTo-Json -Compress | Set-Content -Encoding UTF8 (Join-Path (Split-Path -Parent $bridge) "install.json")

Write-Host ""
node (Join-Path $here "scripts\register.ts")

$notInstalled = if ($pluginOk) { "" } else { "`nThe plugin is NOT installed yet: double-click $here\build\ae-motion-mcp.ccx to install it." }
Write-Host @"

Done.$notInstalled

1. Restart After Effects (2027 / 27.0 or later), then open Window > UXP Plugins > AE Motion MCP and keep it open
   (dock it). It says "connected" once your AI client has started the MCP server.
   node "$here\scripts\check.ts" --ae then says what, if anything, is still missing.
2. Other MCP clients: run node "$here\dist\index.js" as a stdio server.
"@
