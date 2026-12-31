# Windows-only failure injection; all files and registry entries have a unique test namespace.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$installer = Join-Path $repo 'scripts/install-edge-bridge.ps1'

function Write-Fixture([string]$File, [string]$Value) {
  New-Item -ItemType Directory -Path (Split-Path -Parent $File) -Force | Out-Null
  [IO.File]::WriteAllText($File, $Value, [Text.UTF8Encoding]::new($false))
}

$invalidConfigs = @{
  'malformed-config' = '{invalid-json'
  'null-config' = 'null'
  'array-config' = '[{"token":"fixture-token","port":9334}]'
  'string-port' = '{"token":"fixture-token","port":"9334"}'
  'boolean-port' = '{"token":"fixture-token","port":true}'
  'fractional-port' = '{"token":"fixture-token","port":9334.5}'
}
$invalidProfiles = @{ 'null-profile' = 'null'; 'array-profile' = '[{"custom":true}]' }
$failureCases = @('host', 'config', 'manifests', 'registration', 'profile', 'fresh-profile')
foreach ($case in @($failureCases) + @($invalidConfigs.Keys) + @($invalidProfiles.Keys)) {
  $testHomePath = Join-Path ([IO.Path]::GetTempPath()) ('raw-install-transaction-' + [Guid]::NewGuid().ToString('n'))
  $rawDir = Join-Path $testHomePath '.raw'
  $root = Join-Path $rawDir 'edge-bridge'
  $hash = [Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($testHomePath)))
  $testId = (($hash[0..7] | ForEach-Object { $_.ToString('x2') }) -join '')
  $testKeyRoot = "HKCU:/Software/RawBridgeInstallerTests/$testId"
  $chromeKey = "$testKeyRoot/chrome"
  $files = [ordered]@{
    'edge-bridge/current/raw-edge-bridge.exe' = 'old-edge'
    'edge-bridge/current/raw-chrome-bridge.exe' = 'old-chrome'
    'edge-bridge/previous/old-backup' = 'older-backup'
    'edge-bridge/com.raw.edge_bridge.edge.json' = 'old-edge-manifest'
    'edge-bridge/com.raw.edge_bridge.chrome.json' = 'old-chrome-manifest'
    'edge-bridge.json' = '{"token":"fixture-edge-token","port":9333}'
    'chrome-bridge.json' = '{"token":"fixture-chrome-token","port":9334}'
    'browser-profiles/current.json' = '{"account":"fixture-profile","custom":true}'
  }
  try {
    New-Item -ItemType Directory -Path $testHomePath -Force | Out-Null
    $staged = Join-Path $testHomePath 'trusted-host.exe'
    Write-Fixture $staged 'new-host-fixture-not-executed'
    if ($case -ne 'fresh-profile') {
      foreach ($file in $files.Keys) { Write-Fixture (Join-Path $rawDir $file) $files[$file] }
      New-Item -Path $chromeKey -Force | Out-Null
      Set-Item -LiteralPath $chromeKey -Value 'old-registration'
      New-ItemProperty -LiteralPath $chromeKey -Name 'untouched' -Value 'existing-data' -PropertyType String | Out-Null
    }
    if ($invalidConfigs.ContainsKey($case)) {
      $files['chrome-bridge.json'] = $invalidConfigs[$case]
      Write-Fixture (Join-Path $rawDir 'chrome-bridge.json') $files['chrome-bridge.json']
    }
    if ($invalidProfiles.ContainsKey($case)) {
      $files['browser-profiles/current.json'] = $invalidProfiles[$case]
      Write-Fixture (Join-Path $rawDir 'browser-profiles/current.json') $files['browser-profiles/current.json']
    }
    $checkpoint = if ($case -eq 'fresh-profile') { 'profile' } elseif ($failureCases -contains $case) { $case } else { '' }
    $caught = $null
    $installArgs = @{ Browser = 'chrome'; HostPath = $staged; TestHome = $testHomePath }
    if ($checkpoint) { $installArgs.FailureCheckpoint = $checkpoint }
    try { & $installer @installArgs | Out-Null } catch { $caught = $_ }
    if (-not $caught) { throw "expected installer failure for $case" }
    if ($checkpoint -and "$caught" -notmatch 'injected installer failure') { throw $caught }
    if ($invalidConfigs.ContainsKey($case) -and $case -ne 'malformed-config' -and "$caught" -notmatch 'invalid bridge config|BASELINE_STATE_INVALID') { throw $caught }
    if ($invalidProfiles.ContainsKey($case) -and "$caught" -notmatch 'invalid browser profile config') { throw $caught }
    if ($case -eq 'fresh-profile') {
      foreach ($file in $files.Keys) { if (Test-Path -LiteralPath (Join-Path $rawDir $file)) { throw "new state survived rollback: $file" } }
      if (Test-Path -LiteralPath $chromeKey) { throw 'new registry key survived rollback' }
    } else {
      foreach ($file in $files.Keys) {
        if ([IO.File]::ReadAllText((Join-Path $rawDir $file)) -cne $files[$file]) { throw "rollback changed $file" }
      }
      if ((Get-Item -LiteralPath $chromeKey).GetValue('') -cne 'old-registration') { throw 'registry default was not restored' }
      if ((Get-ItemProperty -LiteralPath $chromeKey).untouched -cne 'existing-data') { throw 'unrelated registry data changed' }
    }
    $leftovers = @(Get-ChildItem -LiteralPath $root -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '^([.]rollback-|[.]install[.]lock$|build-)' })
    if ($leftovers.Count) { throw 'transaction left a lock, staging directory or rollback snapshot after successful recovery' }
    Write-Host "Windows isolated rollback passed: $case"
  } finally {
    Remove-Item -LiteralPath $testKeyRoot -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $testHomePath -Recurse -Force -ErrorAction SilentlyContinue
  }
}
