param([string]$Pids)
# Video memory a process uses on each graphics card, and what Windows allows
# it there (MB): which card a process really runs on, and how it fares.
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class Vram {
  [StructLayout(LayoutKind.Sequential)] struct Luid { public uint Low; public int High; }
  [StructLayout(LayoutKind.Sequential)] struct AdapterInfo { public uint hAdapter; public Luid Luid; public uint NumOfSources; public int bPrecise; }
  [StructLayout(LayoutKind.Sequential)] struct EnumAdapters2 { public uint NumAdapters; public IntPtr pAdapters; }
  [StructLayout(LayoutKind.Sequential)] struct CloseAdapter { public uint hAdapter; }
  [StructLayout(LayoutKind.Sequential)] struct Query { public IntPtr hProcess; public uint hAdapter; public int Group; public ulong Budget; public ulong CurrentUsage; public ulong CurrentReservation; public ulong AvailableForReservation; public uint PhysicalAdapterIndex; }
  [DllImport("gdi32.dll")] static extern int D3DKMTEnumAdapters2(ref EnumAdapters2 a);
  [DllImport("gdi32.dll")] static extern int D3DKMTCloseAdapter(ref CloseAdapter a);
  [DllImport("gdi32.dll")] static extern int D3DKMTQueryVideoMemoryInfo(ref Query q);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static string Run(int[] pids) {
    var sb = new StringBuilder();
    var e = new EnumAdapters2();
    D3DKMTEnumAdapters2(ref e);
    int size = Marshal.SizeOf(typeof(AdapterInfo));
    e.pAdapters = Marshal.AllocHGlobal(size * (int)e.NumAdapters);
    D3DKMTEnumAdapters2(ref e);
    var adapters = new List<AdapterInfo>();
    for (int i = 0; i < e.NumAdapters; i++) adapters.Add((AdapterInfo)Marshal.PtrToStructure(new IntPtr(e.pAdapters.ToInt64() + i * size), typeof(AdapterInfo)));
    foreach (int pid in pids) {
      IntPtr h = OpenProcess(0x0400, false, pid);
      if (h == IntPtr.Zero) continue;
      foreach (var a in adapters) {
        var q = new Query { hProcess = h, hAdapter = a.hAdapter };
        if (D3DKMTQueryVideoMemoryInfo(ref q) != 0 || q.CurrentUsage == 0) continue;
        sb.AppendLine(string.Format("{0} {1:x}: uses {2} of {3} MB allowed", pid, a.Luid.Low, q.CurrentUsage / 1048576, q.Budget / 1048576));
      }
      CloseHandle(h);
    }
    foreach (var a in adapters) { var c = new CloseAdapter { hAdapter = a.hAdapter }; D3DKMTCloseAdapter(ref c); }
    Marshal.FreeHGlobal(e.pAdapters);
    return sb.ToString();
  }
}
"@
[Vram]::Run([int[]]($Pids.Split(',') | ForEach-Object { [int]$_ }))
