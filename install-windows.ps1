# PolarnikTTS one-step installer / updater for Windows 10 and 11.
#
# Press Win+R, paste this line and press Enter (no administrator rights needed):
#
#   powershell -ExecutionPolicy Bypass -c "irm https://raw.githubusercontent.com/mrtipeq/PolarnikTTS/main/install-windows.ps1 | iex"
#
# or double-click Install-PolarnikTTS-Windows.cmd, which runs the same line.
#
# What it does:
#   1. downloads PolarnikTTS from GitHub into %USERPROFILE%\PolarnikTTS (an existing
#      C:\PolarnikTTS installation is updated in place instead),
#   2. finds Python 3.10-3.13 - or, when there is none, downloads a private Python 3.12 with
#      uv into the PolarnikTTS folder (nothing is installed system-wide, PATH is not touched),
#   3. installs the engine server (Microsoft Edge voices + offline Piper voices) and registers
#      the launcher that lets the Chrome extension start the server,
#   4. adds Start menu shortcuts, starts the server and opens PolarnikTTS in the Chrome Web Store.
# Running it again updates the installation and keeps config.yaml, voices, models and engines.
#
# Written for Windows PowerShell 5.1 and run through "iex", so: no param() block, no script path.

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"     # Invoke-WebRequest is many times faster without the progress bar
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$PolarnikRepo   = if ($env:POLARNIK_REPO) { $env:POLARNIK_REPO } else { "mrtipeq/PolarnikTTS" }
$PolarnikBranch = if ($env:POLARNIK_BRANCH) { $env:POLARNIK_BRANCH } else { "main" }
$PolarnikZip    = $env:POLARNIK_ZIP          # local archive instead of downloading (offline / testing)
$StoreUrl       = "https://chromewebstore.google.com/detail/gocceeipamkkjphdecegbhbghhogeidb"

function Write-Step([string]$n, [string]$text) {
  Write-Host ""
  Write-Host "[$n/6] $text" -ForegroundColor Cyan
}

function Wait-Exit([int]$code) {
  if (-not $env:POLARNIK_NO_PAUSE) {
    Write-Host ""
    Read-Host "Press Enter to close this window" | Out-Null
  }
  exit $code
}

function Get-InstallDir {
  if ($env:POLARNIK_DIR) { return $env:POLARNIK_DIR }
  if (Test-Path "C:\PolarnikTTS\server\polarnik_server") { return "C:\PolarnikTTS" }   # older installs
  return (Join-Path $env:USERPROFILE "PolarnikTTS")
}

# Python 3.10-3.13 from the py launcher (python.org installs). Newer releases (3.14+) are skipped:
# some engines (Piper/onnxruntime) have no ready-made packages for them yet.
function Find-SystemPython {
  if (-not (Get-Command py -ErrorAction SilentlyContinue)) { return $null }
  foreach ($v in @("3.12", "3.11", "3.13", "3.10")) {
    try {
      $exe = (& py "-$v" -c "import sys, venv; print(sys.executable)" 2>$null | Select-Object -First 1)
      if ($LASTEXITCODE -eq 0 -and $exe -and (Test-Path $exe.Trim())) { return $exe.Trim() }
    } catch {}
  }
  return $null
}

# A private Python 3.12 inside <install>\tools, provisioned with uv (https://github.com/astral-sh/uv).
function Get-PrivatePython([string]$dest) {
  $tools = Join-Path $dest "tools"
  $uvDir = Join-Path $tools "uv"
  $uv = Join-Path $uvDir "uv.exe"
  if (-not (Test-Path $uv)) {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "aarch64" } else { "x86_64" }
    $url = "https://github.com/astral-sh/uv/releases/latest/download/uv-$arch-pc-windows-msvc.zip"
    Write-Host "No suitable Python found - downloading uv to get a private Python 3.12"
    Write-Host "  $url"
    New-Item -ItemType Directory -Force -Path $uvDir | Out-Null
    $zip = Join-Path $env:TEMP ("uv-" + [guid]::NewGuid().ToString("N").Substring(0, 8) + ".zip")
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    Expand-Archive -Path $zip -DestinationPath $uvDir -Force
    Remove-Item $zip -Force -ErrorAction SilentlyContinue
    $found = Get-ChildItem $uvDir -Recurse -Filter "uv.exe" | Select-Object -First 1
    if (-not $found) { throw "uv.exe not found in the downloaded archive" }
    if ($found.FullName -ne $uv) { Copy-Item $found.FullName $uv -Force }
  }
  $env:UV_PYTHON_INSTALL_DIR = Join-Path $tools "python"
  $env:UV_CACHE_DIR = Join-Path $tools "uv-cache"
  Write-Host "Installing Python 3.12 into $($env:UV_PYTHON_INSTALL_DIR) (about 30 MB)"
  & $uv python install 3.12
  if ($LASTEXITCODE -ne 0) { throw "uv could not install Python 3.12 (exit code $LASTEXITCODE)" }
  $exe = (& $uv python find 3.12 | Select-Object -First 1)
  if (-not $exe -or -not (Test-Path $exe.Trim())) { throw "uv installed Python 3.12 but it cannot be found" }
  return $exe.Trim()
}

function Test-ServerUp {
  try {
    $r = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "http://127.0.0.1:8765/health"
    return ($r.StatusCode -eq 200 -and $r.Content -match "PolarnikTTS")
  } catch { return $false }
}

function New-Shortcut([string]$path, [string]$target, [string]$arguments, [string]$workdir, [string]$description) {
  $shell = New-Object -ComObject WScript.Shell
  $sc = $shell.CreateShortcut($path)
  $sc.TargetPath = $target
  $sc.Arguments = $arguments
  $sc.WorkingDirectory = $workdir
  $sc.Description = $description
  $sc.Save()
}

function Open-InChrome([string]$url) {
  $candidates = @(
    (Join-Path $env:ProgramFiles "Google\Chrome\Application\chrome.exe"),
    (Join-Path ${env:ProgramFiles(x86)} "Google\Chrome\Application\chrome.exe"),
    (Join-Path $env:LOCALAPPDATA "Google\Chrome\Application\chrome.exe")
  )
  foreach ($c in $candidates) {
    if ($c -and (Test-Path $c)) { Start-Process -FilePath $c -ArgumentList $url; return $true }
  }
  Start-Process $url
  return $false
}

try {
  Write-Host "PolarnikTTS installer - voice-over for YouTube subtitles" -ForegroundColor Green
  $dest = Get-InstallDir
  if (Test-Path (Join-Path $dest ".git")) {
    throw "$dest is a git clone - update it with 'git pull' and run install.cmd there instead."
  }
  Write-Host "Install folder: $dest"

  # 1. Download and unpack ---------------------------------------------------------------
  Write-Step 1 "Downloading PolarnikTTS"
  $tmp = Join-Path $env:TEMP ("polarnik-install-" + [guid]::NewGuid().ToString("N").Substring(0, 8))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  if (-not $PolarnikZip) {
    $PolarnikZip = Join-Path $tmp "src.zip"
    $url = "https://github.com/$PolarnikRepo/archive/refs/heads/$PolarnikBranch.zip"
    Write-Host "  $url"
    Invoke-WebRequest -Uri $url -OutFile $PolarnikZip -UseBasicParsing
  }
  Expand-Archive -Path $PolarnikZip -DestinationPath (Join-Path $tmp "src") -Force
  $src = Get-ChildItem (Join-Path $tmp "src") -Directory | Select-Object -First 1
  if (-not $src -or -not (Test-Path (Join-Path $src.FullName "server\polarnik_server"))) {
    throw "The downloaded archive does not contain PolarnikTTS."
  }

  # 2. Stop a running server (its files are about to be replaced) -----------------------
  Write-Step 2 "Copying files"
  Get-CimInstance Win32_Process |
    Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match '-m polarnik_server' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  New-Item -ItemType Directory -Force -Path $dest | Out-Null
  $xd = @(".venv", "envs", "models", "voices", "logs", "cache", "tools", "__pycache__")
  $xf = @("config.yaml", "pl.polarnik.launcher.json", "polarnik_host.bat", "polarnik_host.sh")
  & robocopy $src.FullName $dest /E /NFL /NDL /NJH /NJS /NP /XD $xd /XF $xf | Out-Null
  if ($LASTEXITCODE -ge 8) { throw "copying the files failed (robocopy exit code $LASTEXITCODE)" }
  Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
  Write-Host "  files are in $dest"

  # 3. Python ------------------------------------------------------------------------------
  Write-Step 3 "Python"
  $py = $env:POLARNIK_PYTHON
  if (-not $py) { $py = Find-SystemPython }
  if ($py) { Write-Host "  using $py" } else { $py = Get-PrivatePython $dest; Write-Host "  using private $py" }
  $vpy = Join-Path $dest "server\.venv\Scripts\python.exe"
  if (Test-Path $vpy) {
    $ok = $false
    try { & $vpy -c "import sys" 2>$null; $ok = ($LASTEXITCODE -eq 0) } catch {}
    if (-not $ok) {
      # its Python was removed or moved - rebuild the environment
      Write-Host "  the existing server environment is broken - rebuilding it"
      Remove-Item -Recurse -Force (Join-Path $dest "server\.venv")
    }
  }

  # 4. Engine server + launcher --------------------------------------------------------------
  Write-Step 4 "Installing the engine server (Microsoft Edge + Piper voices, a few minutes)"
  & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $dest "install.ps1") -Python $py
  if ($LASTEXITCODE -ne 0) { throw "the server installation failed (see the messages above)" }

  # 5. Start menu shortcuts --------------------------------------------------------------------
  Write-Step 5 "Start menu shortcuts"
  $server = Join-Path $dest "server"
  $pyw = Join-Path $server ".venv\Scripts\pythonw.exe"
  $menu = Join-Path ([Environment]::GetFolderPath("Programs")) "PolarnikTTS"
  New-Item -ItemType Directory -Force -Path $menu | Out-Null
  $serverArgs = "-m polarnik_server --config `"$(Join-Path $server 'config.yaml')`""
  New-Shortcut (Join-Path $menu "PolarnikTTS server.lnk") $pyw $serverArgs $server "Starts the PolarnikTTS engine server in the background"
  New-Shortcut (Join-Path $menu "Update PolarnikTTS.lnk") "powershell.exe" `
    "-NoProfile -ExecutionPolicy Bypass -c `"irm https://raw.githubusercontent.com/$PolarnikRepo/$PolarnikBranch/install-windows.ps1 | iex`"" `
    $dest "Downloads and installs the newest PolarnikTTS"
  New-Shortcut (Join-Path $menu "PolarnikTTS folder.lnk") "explorer.exe" "`"$dest`"" $dest "PolarnikTTS installation folder"
  Write-Host "  Start menu -> PolarnikTTS"

  # 6. Start the server and open the extension in the Chrome Web Store ---------------------
  Write-Step 6 "Starting the server"
  if (-not (Test-ServerUp)) {
    Start-Process -FilePath $pyw -ArgumentList $serverArgs -WorkingDirectory $server -WindowStyle Hidden
    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline -and -not (Test-ServerUp)) { Start-Sleep -Milliseconds 700 }
  }
  if (Test-ServerUp) { Write-Host "  server running on http://127.0.0.1:8765" -ForegroundColor Green }
  else { Write-Host "  the server did not answer yet - the extension can start it later (logs: $server\logs\server.log)" -ForegroundColor Yellow }

  Write-Host ""
  Write-Host "PolarnikTTS is installed." -ForegroundColor Green
  Write-Host "Last step: add the extension to Chrome - its Chrome Web Store page opens now (click 'Add to Chrome')."
  Write-Host "If Chrome was already open, restart it once so it finds the launcher."
  if (-not $env:POLARNIK_NO_BROWSER) { Open-InChrome $StoreUrl | Out-Null }
  Wait-Exit 0
}
catch {
  Write-Host ""
  Write-Host "Installation failed: $($_.Exception.Message)" -ForegroundColor Red
  Write-Host "Help: https://github.com/$PolarnikRepo/issues (copy the messages above into the report)"
  Wait-Exit 1
}
