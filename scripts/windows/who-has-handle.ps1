<#
.SYNOPSIS
  Lists the processes that currently have a file open (Windows Restart Manager). Best effort and read-only.

.DESCRIPTION
  Used by src/integrations/lock.ts when GUARDSTACK_LOCK_TRACE_HANDLES=1 and a rename or link of a lock file keeps failing with a sharing
  error (EBUSY / EPERM): the output is recorded in the trace file next to the failing operation. It can also be run by hand:
    powershell -NoProfile -ExecutionPolicy Bypass -File scripts\windows\who-has-handle.ps1 -Path D:\repo\.guardian\integrations.lock
  Restart Manager reports the processes that hold the file open; it cannot see a handle on a name that no longer exists, and an empty
  result does not prove that nobody has the file open. It needs no extra tools. Sysinternals handle64.exe is the alternative for a
  complete list. NOTE: this script has not been executed in the environment where it was written (no Windows available).
#>
param([Parameter(Mandatory = $true)][string]$Path)

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Collections.Generic;

public static class GuardStackRm {
  [StructLayout(LayoutKind.Sequential)] struct FILETIME { public uint Low; public uint High; }
  [StructLayout(LayoutKind.Sequential)] struct RM_UNIQUE_PROCESS { public int dwProcessId; public FILETIME ProcessStartTime; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct RM_PROCESS_INFO {
    public RM_UNIQUE_PROCESS Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string strAppName;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string strServiceShortName;
    public int ApplicationType;
    public uint AppStatus;
    public uint TSSessionId;
    [MarshalAs(UnmanagedType.Bool)] public bool bRestartable;
  }
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint handle, int flags, string key);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint handle);
  [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint handle, uint nFiles, string[] files, uint nApps, RM_UNIQUE_PROCESS[] apps, uint nServices, string[] services);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint handle, out uint needed, ref uint count, [In, Out] RM_PROCESS_INFO[] info, out uint reasons);

  public static string[] Who(string path) {
    uint handle;
    var key = new string('x', 32);
    int rc = RmStartSession(out handle, 0, key);
    if (rc != 0) return new[] { "RmStartSession failed: " + rc };
    try {
      rc = RmRegisterResources(handle, 1, new[] { path }, 0, null, 0, null);
      if (rc != 0) return new[] { "RmRegisterResources failed: " + rc };
      uint needed = 0, count = 0, reasons = 0;
      rc = RmGetList(handle, out needed, ref count, null, out reasons);
      if (rc == 0 && needed == 0) return new string[0];
      if (rc != 234 && rc != 0) return new[] { "RmGetList (size) failed: " + rc };
      var info = new RM_PROCESS_INFO[needed];
      count = needed;
      rc = RmGetList(handle, out needed, ref count, info, out reasons);
      if (rc != 0) return new[] { "RmGetList failed: " + rc };
      var lines = new List<string>();
      for (int i = 0; i < count; i++) lines.Add(info[i].Process.dwProcessId + "\t" + info[i].strAppName);
      return lines.ToArray();
    } finally { RmEndSession(handle); }
  }
}
"@

if (-not (Test-Path -LiteralPath $Path)) { Write-Output "path does not exist: $Path"; exit 0 }
$full = (Resolve-Path -LiteralPath $Path).Path
$rows = [GuardStackRm]::Who($full)
if ($rows.Count -eq 0) { Write-Output "no process reported by Restart Manager for $full"; exit 0 }
Write-Output "processes with $full open (pid<TAB>name):"
$rows | ForEach-Object { Write-Output $_ }
