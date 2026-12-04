# Installs the AE Motion MCP panel (Windows) and builds the MCP server.
#   1. npm install; npm run build   (dist\ and panel\host\host.jsx)
#   2. install panel\ into the CEP extensions folder, signed, plus install.json (repo path, PATH) next to the bridge
#      file for the panel's Update button (scripts\install-panel.ts)
#   3. allow unsigned CEP panels (PlayerDebugMode): the fallback when signing fails, and for After Effects versions
#      that still honour it
#   4. check the built server starts (scripts\check.ts)
#   5. register the server with Claude Desktop and Claude Code (scripts\register.ts; AE_MCP_REGISTER=0 skips it)
$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $PSScriptRoot
$dest = Join-Path $env:APPDATA "Adobe\CEP\extensions\com.aemotion.mcp"

# Node 22.18+ runs the TypeScript build scripts directly (type stripping)
$nodeVersion = if (Get-Command node -ErrorAction SilentlyContinue) { (node --version) } else { "none" }
if ($nodeVersion -notmatch '^v(\d+)\.(\d+)' -or [int]$Matches[1] -lt 22 -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -lt 18)) {
  throw "Node.js 22.18 or later is needed (found: $nodeVersion). Install it from https://nodejs.org, then run this again."
}

# Build first: panel\host\host.jsx is generated from host\.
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

# Signed on this computer (After Effects can ignore PlayerDebugMode); unsigned if signing fails
node (Join-Path $here "scripts\install-panel.ts") $dest
if ($LASTEXITCODE -ne 0) { throw "installing the panel failed" }

# Allow unsigned CEP panels: the fallback when the panel could not be signed
foreach ($v in 9, 10, 11, 12) {
  reg add "HKCU\Software\Adobe\CSXS.$v" /v PlayerDebugMode /t REG_SZ /d 1 /f | Out-Null
}

Write-Host ""
node (Join-Path $here "scripts\register.ts")

Write-Host @"

Done. Panel installed to:
  $dest

1. In After Effects: Edit > Preferences > Scripting & Expressions > enable
   "Allow Scripts to Write Files and Access Network".
2. Restart After Effects, then open Window > Extensions > AE Motion MCP and keep it open (dock it).
   node "$here\scripts\check.ts" --ae then says what, if anything, is still missing.
3. Other MCP clients: run node "$here\dist\index.js" as a stdio server.
"@
