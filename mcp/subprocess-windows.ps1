# Parameters arrive as one JSON line on stdin, never as PowerShell source. The
# remaining stdin stream is a cancellation/liveness channel owned by Node.
$ErrorActionPreference = 'Stop'
[Console]::SetIn([IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.UTF8Encoding]::new($false), $false))
$nonce = $null
try {
  $spec = [Console]::In.ReadLine() | ConvertFrom-Json
  if ($spec.version -ne 1 -or $spec.nonce -notmatch '^[a-f0-9]{32}$' -or
      -not ($spec.file -is [string]) -or -not $spec.file -or
      -not ($spec.args -is [Array])) { throw 'invalid supervisor request' }
  foreach ($argument in $spec.args) {
    if (-not ($argument -is [string])) { throw 'invalid supervisor argument' }
  }
  $nonce = $spec.nonce
  Add-Type -Path (Join-Path $PSScriptRoot 'subprocess-windows.cs')
  $result = [RawSubprocessSupervisor]::Run($spec.file, [string[]]$spec.args)
  $status = '{0}:{1}:{2}:{3}' -f $result.ExitCode, [int]$result.CleanupConfirmed, [int]$result.Started, $result.Win32Error
  [Console]::Error.WriteLine(('RAW_SUBPROCESS_STATUS_' + $nonce + ':' + $status).Insert(0, [Environment]::NewLine))
  exit $result.ExitCode
} catch {
  # Run catches all target/Job failures itself. A failure here precedes target
  # creation, so it is safe to confirm that no browser command was launched.
  if ($nonce) { [Console]::Error.WriteLine([Environment]::NewLine + 'RAW_SUBPROCESS_STATUS_' + $nonce + ':1:1:0:-1') }
  exit 1
}
