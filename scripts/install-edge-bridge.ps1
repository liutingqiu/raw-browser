param(
  [ValidateSet("edge", "chrome", "both")]
  [string]$Browser = "both",
  [string]$Configuration = "Release",
  # Use an already-published raw-edge-bridge.exe instead of building/downloading.
  [string]$HostPath,
  # Download the release asset even when a .NET SDK is installed.
  [switch]$PreferPrebuilt,
  # Always build from the checkout, even when no .NET SDK is detected.
  [switch]$BuildFromSource,
  # Remove host-* directories left by installers before the stable-path layout.
  # Run this only after all affected browsers have been explicitly stopped.
  [switch]$CleanLegacyHosts,
  [string]$Version,
  [string]$ReleaseBase = "https://github.com/liutingqiu/raw-browser/releases/download",
  [string]$TestHome,
  [ValidateSet("", "host", "config", "manifests", "registration", "profile", "readiness")]
  [string]$FailureCheckpoint = ""
)

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$extension = Join-Path $repo "edge-bridge\extension"
$project = Join-Path $repo "edge-bridge\host\RawEdgeBridge.csproj"
$installHome = if ($TestHome) { [IO.Path]::GetFullPath($TestHome) } else { $env:USERPROFILE }
$installRoot = Join-Path $installHome ".raw\edge-bridge"
$staging = Join-Path $installRoot ("build-" + [Guid]::NewGuid().ToString("n"))
$current = Join-Path $installRoot "current"
$previous = Join-Path $installRoot "previous"
$configDir = Join-Path $installHome ".raw"
$expectedExtensionId = "gfpadofoapicldopjkghnfbnbkljihmk"
$hostName = "com.raw.edge_bridge"
$releaseRepo = $ReleaseBase.TrimEnd('/')
$architecture = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
$rid = if ($architecture -eq "ARM64") { "win-arm64" } else { "win-x64" }

# Raw already requires Node. Resolve an application from PATH before any
# persistent mutation; no alias, shell text, token or user path becomes code.
$nodeCommand = Get-Command -Name node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1
$nodePath = [IO.Path]::GetFullPath($nodeCommand.Source)
$readinessModule = Join-Path $PSScriptRoot "install-readiness.mjs"
if (-not (Test-Path -LiteralPath $readinessModule -PathType Leaf)) { throw "readiness policy module is missing" }
function Invoke-InstallReadiness([string]$Operation, $Options, $Profile = $null, $Profiles = $null, $Baseline = $null) {
  $start = [Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $nodePath
  $start.Arguments = '"' + $readinessModule + '"'
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.StandardInputEncoding = [Text.UTF8Encoding]::new($false)
  $start.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $start
  try {
    if (-not $process.Start()) { throw "readiness policy could not start" }
    $output = $process.StandardOutput.ReadToEndAsync()
    $errors = $process.StandardError.ReadToEndAsync()
    $payload = @{ operation = $Operation; options = $Options; profile = $Profile; profiles = $Profiles; baseline = $Baseline } | ConvertTo-Json -Depth 24 -Compress
    $process.StandardInput.WriteLine($payload)
    $process.StandardInput.Close()
    if (-not $process.WaitForExit(45000)) { $process.Kill(); throw "READINESS_TIMEOUT: shared readiness policy did not finish" }
    $result = $output.GetAwaiter().GetResult() | ConvertFrom-Json
    if ($process.ExitCode -ne 0 -or -not $result.ok) {
      $failure = [InvalidOperationException]::new(($result.code + ": " + $result.message))
      $failure.Data["Code"] = $result.code
      throw $failure
    }
    return $result.result
  } finally { $process.Dispose() }
}

if ($PreferPrebuilt -and $BuildFromSource) {
  throw "use either -PreferPrebuilt or -BuildFromSource, not both"
}
if ($HostPath -and ($PreferPrebuilt -or $BuildFromSource)) {
  throw "-HostPath cannot be combined with a build/download switch"
}
if ($FailureCheckpoint -and -not $TestHome) { throw "failure injection requires an isolated -TestHome" }
function Install-Checkpoint([string]$Stage) {
  if ($FailureCheckpoint -eq $Stage) { throw "injected installer failure at $Stage" }
}

function Write-JsonWithoutBom([string]$Path, $Value, [int]$Depth = 8) {
  $json = $Value | ConvertTo-Json -Depth $Depth
  $temporary = "$Path.new-$PID"
  try {
    [System.IO.File]::WriteAllText($temporary, $json, [System.Text.UTF8Encoding]::new($false))
    Move-Item -LiteralPath $temporary -Destination $Path -Force
  } finally { Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue }
}

function New-Token {
  $bytes = [byte[]]::new(32)
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function Ensure-BridgeConfig([string]$Path, [int]$Port) {
  if (Test-Path -LiteralPath $Path) {
    $existingJson = Get-Content -LiteralPath $Path -Raw
    $existing = $existingJson | ConvertFrom-Json
    # Windows PowerShell can unwrap a one-element JSON array on the pipeline.
    if (-not $existingJson.TrimStart().StartsWith('{') -or -not ($existing -is [pscustomobject]) -or
        -not ($existing.token -is [string]) -or -not $existing.token -or
        -not (($existing.port -is [int]) -or ($existing.port -is [long])) -or
        $existing.port -lt 1 -or $existing.port -gt 65535) {
      throw "invalid bridge config at $Path; repair it before installing"
    }
    return $existing
  }
  $config = [pscustomobject]@{ version = 1; token = (New-Token); port = $Port }
  Write-JsonWithoutBom $Path $config
  return $config
}

function Get-ExtensionId([string]$ManifestPath) {
  $manifest = Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json
  if (-not $manifest.key) { throw "extension manifest has no key; the extension id would change on every load" }
  $der = [Convert]::FromBase64String($manifest.key)
  $hash = [System.Security.Cryptography.SHA256]::Create().ComputeHash($der)
  $hex = (($hash[0..15] | ForEach-Object { $_.ToString("x2") }) -join "")
  return (-join ($hex.ToCharArray() | ForEach-Object { [char](97 + [Convert]::ToInt32([string]$_, 16)) }))
}

$extensionId = Get-ExtensionId (Join-Path $extension "manifest.json")
if ($extensionId -ne $expectedExtensionId) {
  throw "extension id changed: expected $expectedExtensionId, manifest yields $extensionId"
}

function Get-ManifestVersion([string]$ManifestPath) {
  return (Get-Content -LiteralPath $ManifestPath -Raw | ConvertFrom-Json).version
}

function Get-PrebuiltHost([string]$ReleaseVersion, [string]$Destination) {
  $asset = "raw-bridge-host-$rid.zip"
  $url = "$releaseRepo/v$ReleaseVersion/$asset"
  $sumsUrl = "$releaseRepo/v$ReleaseVersion/SHA256SUMS.txt"
  $temp = Join-Path ([System.IO.Path]::GetTempPath()) ("raw-bridge-" + [Guid]::NewGuid().ToString("n"))
  $zip = Join-Path $temp $asset
  New-Item -ItemType Directory -Path $temp -Force | Out-Null
  try {
    Write-Host "downloading pinned bridge host: $url"
    Invoke-WebRequest -Uri $url -OutFile $zip -UseBasicParsing
    $sums = (Invoke-WebRequest -Uri $sumsUrl -UseBasicParsing).Content
    $lines = @($sums -split "`n" | Where-Object { ($_ -split '\s+')[-1].TrimStart('*') -eq $asset })
    if ($lines.Count -ne 1) { throw "required unique SHA256SUMS.txt entry missing for $asset" }
    $expected = ($lines[0].Trim() -split '\s+')[0].ToLowerInvariant()
    if ($expected -notmatch '^[a-f0-9]{64}$') { throw "invalid SHA256SUMS.txt hash for $asset" }
    $actual = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($expected -ne $actual) { throw "checksum mismatch for $asset" }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
      if ($archive.Entries.Count -ne 1 -or $archive.Entries[0].FullName -cne "raw-edge-bridge.exe") {
        throw "release archive must contain only raw-edge-bridge.exe"
      }
      $entry = $archive.Entries[0]
      if ($entry.Length -lt 64 -or $entry.Length -gt 536870912 -or (($entry.ExternalAttributes -shr 16) -band 0xF000) -eq 0xA000) {
        throw "invalid release host member"
      }
      $archiveInput = $entry.Open()
      $archiveOutput = [IO.File]::Create($Destination)
      try { $archiveInput.CopyTo($archiveOutput) } finally { $archiveOutput.Dispose(); $archiveInput.Dispose() }
    } finally { $archive.Dispose() }
    $bytes = [IO.File]::ReadAllBytes($Destination)
    $pe = [BitConverter]::ToUInt32($bytes, 60)
    $machine = if ($rid -eq "win-arm64") { 0xAA64 } else { 0x8664 }
    if ($bytes[0] -ne 77 -or $bytes[1] -ne 90 -or $pe + 26 -gt $bytes.Length -or
        [BitConverter]::ToUInt32($bytes, $pe) -ne 0x4550 -or
        [BitConverter]::ToUInt16($bytes, $pe + 4) -ne $machine -or
        [BitConverter]::ToUInt16($bytes, $pe + 24) -ne 0x20B) {
      Remove-Item -LiteralPath $Destination -Force
      throw "release host architecture does not match $rid"
    }
  } finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
  }
}

if (-not $Version) { $Version = Get-ManifestVersion (Join-Path $extension "manifest.json") }
$Version = $Version.TrimStart('v')
if ($Version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$') { throw "invalid release version" }
$stagedEdge = Join-Path $staging "raw-edge-bridge.exe"
$stagedChrome = Join-Path $staging "raw-chrome-bridge.exe"
try {
New-Item -ItemType Directory -Path $staging -Force | Out-Null

if ($HostPath) {
  if (-not (Test-Path -LiteralPath $HostPath)) { throw "-HostPath does not exist: $HostPath" }
  Copy-Item -LiteralPath $HostPath -Destination $stagedEdge -Force
} else {
  $dotnet = Get-Command dotnet -ErrorAction SilentlyContinue
  $sourceVersion = Get-ManifestVersion (Join-Path $extension "manifest.json")
  if ($BuildFromSource -and $Version -ne $sourceVersion) { throw "source version differs from -Version; omit -BuildFromSource to download that release" }
  $build = $BuildFromSource -or ($dotnet -and -not $PreferPrebuilt -and $Version -eq $sourceVersion)
  if ($build) {
    if (-not $dotnet) { throw "-BuildFromSource needs the .NET 9 SDK on PATH" }
    Write-Host "building the bridge host from source"
    dotnet publish $project -c $Configuration -r $rid --self-contained true `
      -p:PublishSingleFile=true -p:IncludeNativeLibrariesForSelfExtract=true `
      -p:EnableCompressionInSingleFile=true -o $staging --nologo
    if ($LASTEXITCODE -ne 0) {
      if ($BuildFromSource) { throw "browser bridge host build failed" }
      Write-Warning "source build failed; falling back to the prebuilt host"
      Get-PrebuiltHost $Version $stagedEdge
    }
  } else {
    Get-PrebuiltHost $Version $stagedEdge
  }
}

if (-not (Test-Path -LiteralPath $stagedEdge)) { throw "the bridge host is missing: $stagedEdge" }
Copy-Item -LiteralPath $stagedEdge -Destination $stagedChrome -Force

$edgeHost = Join-Path $current "raw-edge-bridge.exe"
$chromeHost = Join-Path $current "raw-chrome-bridge.exe"
$stagedArtifact = (Get-FileHash -LiteralPath $stagedEdge -Algorithm SHA256).Hash.ToLowerInvariant()
$extensionVersion = Get-ManifestVersion (Join-Path $extension "manifest.json")
$edgeConfigPath = Join-Path $configDir "edge-bridge.json"
$chromeConfigPath = Join-Path $configDir "chrome-bridge.json"
$edgeManifestPath = Join-Path $installRoot "$hostName.edge.json"
$chromeManifestPath = Join-Path $installRoot "$hostName.chrome.json"
$profileConfigPath = Join-Path $configDir "browser-profiles/current.json"
$edgeKey = "HKCU:/Software/Microsoft/Edge/NativeMessagingHosts/$hostName"
$chromeKey = "HKCU:/Software/Google/Chrome/NativeMessagingHosts/$hostName"
if ($TestHome) {
  $hash = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($installHome))
  $testId = (($hash[0..7] | ForEach-Object { $_.ToString('x2') }) -join '')
  $edgeKey = "HKCU:/Software/RawBridgeInstallerTests/$testId/edge"
  $chromeKey = "HKCU:/Software/RawBridgeInstallerTests/$testId/chrome"
}
$keys = @()
if ($Browser -in @("edge", "both")) { $keys += $edgeKey }
if ($Browser -in @("chrome", "both")) { $keys += $chromeKey }
$backup = Join-Path $installRoot (".rollback-" + [Guid]::NewGuid().ToString("n"))
$lockPath = Join-Path $installRoot ".install.lock"
$lock = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
$keepBackup = $false
$baseline = $null
$retired = @()
$activationAttempted = $false
$mutated = $false
$installReady = $false
$installationStatus = "installed-pending"
$activationDeadline = [long]::MaxValue
function Assert-ActivationWindow {
  if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 2000 -ge $activationDeadline) {
    throw "ACTIVATION_WINDOW_EXPIRED: maintenance reconnect hold is expiring; restore the old installation"
  }
}
try {
  New-Item -ItemType Directory -Path $backup -Force | Out-Null
  $snapshots = @()
  $paths = @($edgeHost, $chromeHost, $previous, $edgeConfigPath, $chromeConfigPath,
    $edgeManifestPath, $chromeManifestPath, $profileConfigPath)
  foreach ($target in $paths) {
    $saved = Join-Path $backup ([string]$snapshots.Count)
    $exists = Test-Path -LiteralPath $target
    if ($exists) { Copy-Item -LiteralPath $target -Destination $saved -Recurse -Force }
    $snapshots += [pscustomobject]@{ Target = $target; Saved = $saved; Exists = $exists }
  }
  $registrySnapshots = @()
  foreach ($key in $keys) {
    $exists = Test-Path -LiteralPath $key
    $value = $null; $kind = $null; $hasDefault = $false
    if ($exists) {
      $item = Get-Item -LiteralPath $key
      $hasDefault = $item.GetValueNames() -contains ""
      if ($hasDefault) { $value = $item.GetValue(""); $kind = $item.GetValueKind("") }
    }
    $registrySnapshots += [pscustomobject]@{ Key = $key; Exists = $exists; HasDefault = $hasDefault; Value = $value; Kind = $kind }
  }
  Write-JsonWithoutBom (Join-Path $backup "journal.json") ([ordered]@{ Files = $snapshots; Registry = $registrySnapshots })
  try {
    $baseline = Invoke-InstallReadiness "baseline" @{ rawHome = $configDir }
    foreach ($profile in @($baseline.profiles)) {
      $activationAttempted = $true
      $receipt = Invoke-InstallReadiness "retire" @{} $profile
      $retired += $receipt
      $activationDeadline = [Math]::Min($activationDeadline, [long]$receipt.activationDeadline)
    }
    if ($retired.Count) { Invoke-InstallReadiness "retired" @{} $null $retired | Out-Null }
    Invoke-InstallReadiness "quiescent" @{} $null $null $baseline | Out-Null
    Assert-ActivationWindow
    $mutated = $true
    New-Item -ItemType Directory -Path $current -Force | Out-Null
    if (Test-Path -LiteralPath $previous) { Remove-Item -LiteralPath $previous -Recurse -Force }
    New-Item -ItemType Directory -Path $previous -Force | Out-Null
    if (Test-Path -LiteralPath $edgeHost) { Move-Item -LiteralPath $edgeHost -Destination (Join-Path $previous "raw-edge-bridge.exe") -Force }
    if (Test-Path -LiteralPath $chromeHost) { Move-Item -LiteralPath $chromeHost -Destination (Join-Path $previous "raw-chrome-bridge.exe") -Force }
    Move-Item -LiteralPath $stagedEdge -Destination $edgeHost -Force
    Move-Item -LiteralPath $stagedChrome -Destination $chromeHost -Force
    Install-Checkpoint "host"
    Assert-ActivationWindow
    New-Item -ItemType Directory -Path $configDir -Force | Out-Null
    $edgeConfig = Ensure-BridgeConfig $edgeConfigPath 9333
    $chromeConfig = Ensure-BridgeConfig $chromeConfigPath 9334
    Install-Checkpoint "config"
    Assert-ActivationWindow
    $allowedOrigin = "chrome-extension://$extensionId/"
    Write-JsonWithoutBom $edgeManifestPath ([ordered]@{ name = $hostName; description = "Raw Edge bridge"; path = $edgeHost; type = "stdio"; allowed_origins = @($allowedOrigin) })
    Write-JsonWithoutBom $chromeManifestPath ([ordered]@{ name = $hostName; description = "Raw Chrome bridge"; path = $chromeHost; type = "stdio"; allowed_origins = @($allowedOrigin) })
    Install-Checkpoint "manifests"
    Assert-ActivationWindow
    foreach ($key in $keys) {
      if (-not (Test-Path -LiteralPath $key)) { New-Item -Path $key -Force | Out-Null }
      Set-Item -Path $key -Value $(if ($key -eq $edgeKey) { $edgeManifestPath } else { $chromeManifestPath })
    }
    Install-Checkpoint "registration"
    Assert-ActivationWindow
    if ($Browser -ne "both") {
      $profileJson = if (Test-Path -LiteralPath $profileConfigPath) { Get-Content -LiteralPath $profileConfigPath -Raw } else { '{}' }
      $profileData = $profileJson | ConvertFrom-Json
      if (-not $profileJson.TrimStart().StartsWith('{') -or -not ($profileData -is [pscustomobject])) { throw "invalid browser profile config" }
      if (-not $profileData.mode) {
        New-Item -ItemType Directory -Path (Split-Path -Parent $profileConfigPath) -Force | Out-Null
        $profileData | Add-Member -NotePropertyName mode -NotePropertyValue "$Browser-extension" -Force
        Write-JsonWithoutBom $profileConfigPath $profileData
      }
    }
    Install-Checkpoint "profile"
    Assert-ActivationWindow
    if (@($baseline.profiles).Count) {
      Invoke-InstallReadiness "verify" @{ hostVersion = $Version; hostArtifactSha256 = $stagedArtifact; extensionVersion = $extensionVersion } $null $null $baseline | Out-Null
      Install-Checkpoint "readiness"
      $installReady = $true
      $installationStatus = "ready"
    }
  } catch {
    $original = $_
    if (-not $activationAttempted -and -not $mutated) { throw $original }
    $rollbackErrors = @()
    $candidateEpochs = @()
    try {
      if (@($baseline.profiles).Count) {
        $observed = @(Invoke-InstallReadiness "scan" @{ rawHome = $configDir })
        $oldEpochs = @($baseline.profiles | ForEach-Object { $_.bridgeEpoch })
        $candidates = @($observed | Where-Object {
          $candidate = $_
          $_.bridgeEpoch -notin $oldEpochs -and $_.hostArtifactSha256 -eq $stagedArtifact -and
            @($baseline.profiles | Where-Object { $_.browser -eq $candidate.browser -and $_.profileId -eq $candidate.profileId }).Count -gt 0
        })
        $stopping = @()
        foreach ($profile in $candidates) {
          $candidateEpochs += $profile.bridgeEpoch
          $stopping += Invoke-InstallReadiness "retire" @{} $profile
        }
        if ($stopping.Count) { Invoke-InstallReadiness "retired" @{} $null $stopping | Out-Null }
      }
    } catch { $rollbackErrors += $_ }
    if ($mutated) {
      [array]::Reverse($snapshots)
      foreach ($snapshot in $snapshots) {
        try {
          if (Test-Path -LiteralPath $snapshot.Target) { Remove-Item -LiteralPath $snapshot.Target -Recurse -Force }
          if ($snapshot.Exists) {
            New-Item -ItemType Directory -Path (Split-Path -Parent $snapshot.Target) -Force | Out-Null
            Copy-Item -LiteralPath $snapshot.Saved -Destination $snapshot.Target -Recurse -Force
          }
        } catch { $rollbackErrors += $_ }
      }
      foreach ($snapshot in $registrySnapshots) {
        try {
          if (-not $snapshot.Exists) {
            if (Test-Path -LiteralPath $snapshot.Key) { Remove-Item -LiteralPath $snapshot.Key -Recurse -Force }
          } elseif ($snapshot.HasDefault) {
            if (-not (Test-Path -LiteralPath $snapshot.Key)) { New-Item -Path $snapshot.Key -Force | Out-Null }
            $subKey = ($snapshot.Key -replace '^HKCU:[/\\]+', '').Replace('/', '\')
            $reg = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($subKey, $true)
            if ($null -eq $reg) { throw "cannot open registry key for rollback: $($snapshot.Key)" }
            try { $reg.SetValue("", $snapshot.Value, $snapshot.Kind) } finally { $reg.Dispose() }
          } else {
            if (Test-Path -LiteralPath $snapshot.Key) {
              $subKey = ($snapshot.Key -replace '^HKCU:[/\\]+', '').Replace('/', '\')
              $reg = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($subKey, $true)
              if ($null -ne $reg) {
                try { $reg.DeleteValue("", $false) } finally { $reg.Dispose() }
              }
            }
          }
        } catch { $rollbackErrors += $_ }
      }
    }
    try {
      if (@($baseline.profiles).Count) {
        $retiredEpochs = @($retired | ForEach-Object { $_.bridgeEpoch })
        Invoke-InstallReadiness "verify" @{ phase = "recovery"; retired = $retiredEpochs; excludedEpochs = $candidateEpochs } $null $null $baseline | Out-Null
      }
    } catch { $rollbackErrors += $_ }
    if ($rollbackErrors.Count) {
      $keepBackup = $true
      Write-JsonWithoutBom (Join-Path $backup "recovery-status.json") @{ code = "RECOVERY_REQUIRED"; reason = "persistent state or old healthy connection could not be confirmed" }
      throw "RECOVERY_REQUIRED: installation was not committed; recovery snapshot and install lock retained at $backup. $original"
    }
    throw "UPGRADE_ROLLED_BACK: installation was not committed; persistent state and previous healthy profile connections were restored. $original"
  }
} finally {
  $lock.Dispose()
  if (-not $keepBackup) { Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue
  if (-not $keepBackup) { Remove-Item -LiteralPath $backup -Recurse -Force -ErrorAction SilentlyContinue }
}
if ($CleanLegacyHosts) {
  Get-ChildItem -LiteralPath $installRoot -Directory -Filter "host-*" -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
}
[pscustomobject]@{
  Ready = $installReady
  InstallationStatus = $installationStatus
  ExtensionId = $extensionId
  ExtensionPath = $extension
  EdgeHost = $edgeHost
  ChromeHost = $chromeHost
  EdgeConfig = $edgeConfigPath
  ChromeConfig = $chromeConfigPath
  EdgeManifest = $edgeManifestPath
  ChromeManifest = $chromeManifestPath
  EdgePort = $edgeConfig.port
  ChromePort = $chromeConfig.port
} | ConvertTo-Json

} finally { Remove-Item -LiteralPath $staging -Recurse -Force -ErrorAction SilentlyContinue }
