<#
.SYNOPSIS
  Creates, updates or removes Groot's Windows shortcuts for the packaged app
  (out\Groot-win32-x64\Groot.exe, built by `node scripts/package-app.mjs`).

.DESCRIPTION
  (no switch)   create/update the Start-menu shortcut "Groot" and the Desktop shortcut
  -NoDesktop    with the above: Start menu only (an existing Desktop shortcut is removed)
  -Startup      add/update a shortcut in the user's Startup folder (start with Windows); nothing else changes
  -NoStartup    remove the Startup-folder shortcut; nothing else changes
  -Uninstall    remove the Start-menu, Desktop and Startup shortcuts
  -Show         print the current shortcuts (target, working dir, icon, AppUserModelID) and change nothing

  Shortcuts get the same AppUserModelID the app sets at runtime (read from the packaged main bundle),
  so taskbar pinning and notifications group under one Groot icon.
  Folders come from the shell ([Environment]::GetFolderPath), so a OneDrive-redirected Desktop works.
  Per-user only; no admin rights needed.

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-shortcuts.ps1
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-shortcuts.ps1 -Startup
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-shortcuts.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [switch]$Uninstall,
  [switch]$Startup,
  [switch]$NoStartup,
  [switch]$NoDesktop,
  [switch]$Show,
  # Overrides (testing / custom locations)
  [string]$Target,
  [string]$StartMenuDir,
  [string]$DesktopDir,
  [string]$StartupDir
)
$ErrorActionPreference = 'Stop'

if ($Startup -and $NoStartup) { throw '-Startup and -NoStartup are mutually exclusive' }
if ($Uninstall -and ($Startup -or $NoStartup -or $NoDesktop)) { throw '-Uninstall cannot be combined with other switches' }

$root = Split-Path -Parent $PSScriptRoot
if (-not $Target) { $Target = Join-Path $root 'out\Groot-win32-x64\Groot.exe' }
$Target = [IO.Path]::GetFullPath($Target)
if (-not $StartMenuDir) { $StartMenuDir = [Environment]::GetFolderPath('Programs') }
if (-not $DesktopDir) { $DesktopDir = [Environment]::GetFolderPath('Desktop') }
if (-not $StartupDir) { $StartupDir = [Environment]::GetFolderPath('Startup') }
$name = 'Groot.lnk'
$paths = [ordered]@{
  'Start menu' = Join-Path $StartMenuDir $name
  'Desktop'    = Join-Path $DesktopDir $name
  'Startup'    = Join-Path $StartupDir $name
}

# ---- AppUserModelID on .lnk files (IPropertyStore; compiled by the in-box .NET Framework compiler)
if (-not ('GrootLnk.Aumid' -as [type])) {
  Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
namespace GrootLnk {
  [StructLayout(LayoutKind.Sequential, Pack = 4)]
  public struct PropertyKey { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Explicit)]
  public struct PropVariant {
    [FieldOffset(0)] public ushort vt;
    [FieldOffset(8)] public IntPtr p;
    [FieldOffset(16)] public IntPtr p2;
  }
  [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IPropertyStore {
    void GetCount(out uint c);
    void GetAt(uint i, out PropertyKey k);
    void GetValue(ref PropertyKey k, out PropVariant v);
    void SetValue(ref PropertyKey k, ref PropVariant v);
    void Commit();
  }
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")]
  public class CShellLink { }
  public static class Aumid {
    [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant v);
    static PropertyKey Key() {
      PropertyKey k = new PropertyKey();
      k.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3");
      k.pid = 5;
      return k;
    }
    public static void Set(string lnk, string id) {
      object link = new CShellLink();
      try {
        IPersistFile pf = (IPersistFile)link;
        pf.Load(lnk, 2);
        IPropertyStore ps = (IPropertyStore)link;
        PropertyKey k = Key();
        PropVariant v = new PropVariant();
        v.vt = 31;
        v.p = Marshal.StringToCoTaskMemUni(id);
        try { ps.SetValue(ref k, ref v); ps.Commit(); }
        finally { PropVariantClear(ref v); }
        pf.Save(lnk, true);
      } finally { Marshal.ReleaseComObject(link); }
    }
    public static string Get(string lnk) {
      object link = new CShellLink();
      try {
        ((IPersistFile)link).Load(lnk, 0);
        IPropertyStore ps = (IPropertyStore)link;
        PropertyKey k = Key();
        PropVariant v;
        ps.GetValue(ref k, out v);
        string s = v.vt == 31 ? Marshal.PtrToStringUni(v.p) : null;
        PropVariantClear(ref v);
        return s;
      } finally { Marshal.ReleaseComObject(link); }
    }
  }
}
'@
}

function Get-AppId {
  # The app sets its id at runtime (app.setAppUserModelId); read it from the packaged bundle.
  $main = Join-Path (Split-Path -Parent $Target) 'resources\app\dist\main.js'
  if (Test-Path -LiteralPath $main) {
    $m = Select-String -LiteralPath $main -Pattern 'setAppUserModelId\(\s*["'']([^"'']+)["'']' | Select-Object -First 1
    if ($m) { return $m.Matches[0].Groups[1].Value }
  }
  return $null
}

$wsh = New-Object -ComObject WScript.Shell

function Set-GrootShortcut([string]$where, [string]$lnk) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $lnk) | Out-Null
  $s = $wsh.CreateShortcut($lnk)
  $s.TargetPath = $Target
  $s.Arguments = ''
  $s.WorkingDirectory = Split-Path -Parent $Target
  $s.IconLocation = "$Target,0"
  $s.Description = 'Groot - voice and text desktop agent'
  $s.WindowStyle = 1
  $s.Save()
  $id = Get-AppId
  if ($id) {
    try { [GrootLnk.Aumid]::Set($lnk, $id) } catch { Write-Warning "could not set AppUserModelID on ${lnk}: $($_.Exception.Message)" }
  }
  Write-Host "  $($where.PadRight(10)) $lnk"
}

function Remove-GrootShortcut([string]$where, [string]$lnk) {
  if (Test-Path -LiteralPath $lnk) {
    # Only remove shortcuts that point at a Groot.exe (never someone else's "Groot.lnk").
    $t = $wsh.CreateShortcut($lnk).TargetPath
    if ($t -and ([IO.Path]::GetFileName($t) -ne 'Groot.exe')) { Write-Warning "skipping ${lnk}: points at $t"; return }
    Remove-Item -LiteralPath $lnk -Force
    Write-Host "  removed $($where.PadRight(10)) $lnk"
  }
}

function Show-GrootShortcuts {
  foreach ($k in $paths.Keys) {
    $lnk = $paths[$k]
    if (Test-Path -LiteralPath $lnk) {
      $s = $wsh.CreateShortcut($lnk)
      $id = $null
      try { $id = [GrootLnk.Aumid]::Get($lnk) } catch { $id = "(unreadable: $($_.Exception.Message))" }
      [pscustomobject]@{ Shortcut = $k; Path = $lnk; Target = $s.TargetPath; WorkingDirectory = $s.WorkingDirectory; Icon = $s.IconLocation; AppUserModelID = $id; TargetExists = (Test-Path -LiteralPath $s.TargetPath) }
    } else {
      [pscustomobject]@{ Shortcut = $k; Path = $lnk; Target = '(none)' }
    }
  }
}

if ($Show) { Show-GrootShortcuts | Format-List; return }

if ($Uninstall) {
  Write-Host 'Removing Groot shortcuts:'
  foreach ($k in $paths.Keys) { Remove-GrootShortcut $k $paths[$k] }
  return
}

if (-not (Test-Path -LiteralPath $Target)) {
  throw "Groot.exe not found at $Target. Build it first:  node scripts/package-app.mjs"
}

if ($Startup -or $NoStartup) {
  if ($Startup) { Write-Host 'Start with Windows: on'; Set-GrootShortcut 'Startup' $paths['Startup'] }
  else { Write-Host 'Start with Windows: off'; Remove-GrootShortcut 'Startup' $paths['Startup'] }
  return
}

Write-Host "Groot shortcuts -> $Target"
Set-GrootShortcut 'Start menu' $paths['Start menu']
if ($NoDesktop) { Remove-GrootShortcut 'Desktop' $paths['Desktop'] }
else { Set-GrootShortcut 'Desktop' $paths['Desktop'] }
