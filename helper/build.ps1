# Builds build/groot-helper.exe with the C# 5 compiler that ships with Windows (.NET Framework 4.8).
# Fails loudly (non-zero exit) on any compiler error.
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
$fw = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$csc = Join-Path $fw 'csc.exe'
$wpf = Join-Path $fw 'WPF'
$src = Join-Path $PSScriptRoot 'src'
$manifest = Join-Path $PSScriptRoot 'app.manifest'
$outDir = Join-Path $root 'build'
$out = Join-Path $outDir 'groot-helper.exe'

if (-not (Test-Path $csc)) { Write-Error "C# compiler not found at $csc (.NET Framework 4.x is required)"; exit 1 }
New-Item -ItemType Directory -Force -Path $outDir | Out-Null

$sources = @(Get-ChildItem -Path $src -Filter '*.cs' | ForEach-Object { $_.FullName })
if ($sources.Count -eq 0) { Write-Error "no sources in $src"; exit 1 }

# System.Speech is not next to csc.exe; it lives in the GAC (or a WPF/reference-assemblies folder).
$speech = @(
  (Join-Path $fw 'System.Speech.dll'),
  (Join-Path $wpf 'System.Speech.dll'),
  (Join-Path $env:WINDIR 'Microsoft.NET\assembly\GAC_MSIL\System.Speech\v4.0_4.0.0.0__31bf3856ad364e35\System.Speech.dll')
) | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $speech) {
  $speech = Get-ChildItem -Path (Join-Path $env:WINDIR 'Microsoft.NET\assembly\GAC_MSIL\System.Speech') -Recurse -Filter 'System.Speech.dll' -ErrorAction SilentlyContinue |
    Select-Object -First 1 -ExpandProperty FullName
}
if (-not $speech) { Write-Error 'System.Speech.dll not found'; exit 1 }

$refs = @(
  (Join-Path $wpf 'UIAutomationClient.dll'),
  (Join-Path $wpf 'UIAutomationTypes.dll'),
  (Join-Path $wpf 'WindowsBase.dll'),
  $speech,
  'System.dll', 'System.Core.dll', 'System.Drawing.dll', 'System.Windows.Forms.dll'
)
foreach ($r in $refs) {
  if ($r.Contains('\') -and -not (Test-Path $r)) { Write-Error "missing reference $r"; exit 1 }
}

$cscArgs = @(
  '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/unsafe', '/langversion:5',
  '/warn:4', '/nowarn:1591', '/utf8output', '/debug:pdbonly',
  "/win32manifest:$manifest",
  "/out:$out"
)
foreach ($r in $refs) { $cscArgs += "/reference:$r" }
$cscArgs += $sources

$sw = [Diagnostics.Stopwatch]::StartNew()
& $csc @cscArgs
$code = $LASTEXITCODE
if ($code -ne 0) {
  Write-Host ''
  Write-Host "groot-helper build FAILED (csc exit code $code)" -ForegroundColor Red
  exit $code
}
if (-not (Test-Path $out)) { Write-Host 'groot-helper build FAILED: no output produced' -ForegroundColor Red; exit 1 }
Write-Host ("built {0} ({1:N0} KB) in {2} ms" -f $out, ((Get-Item $out).Length / 1KB), $sw.ElapsedMilliseconds)
exit 0
