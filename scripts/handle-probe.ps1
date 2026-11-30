# handle-probe.ps1 -- 按「对象类型」统计某个进程的句柄，并在两次快照之间做差。
#
# 为什么需要它：perfcore 每轮稳定涨 1.7 个句柄，但逐个环节单独测都不涨。
# 光看总数没法定位，得知道涨的是哪一类：File / Event / Key / Thread / Section / ALPC ...
# 手段是 ntdll 的 NtQuerySystemInformation(SystemExtendedHandleInformation=64) 全系统枚举，
# 再用 NtQueryObject(ObjectTypeInformation) 把类型索引翻成名字（不查句柄名，避免命名管道阻塞）。
#
# 用法： powershell -File handle-probe.ps1 -Name perfcore -Seconds 60
param(
    [string]$Name = 'perfcore',
    [int]$Seconds = 60
)
$ErrorActionPreference = 'Stop'

if (-not ('HandleProbe' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

public static class HandleProbe
{
    [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int cls, IntPtr buf, int len, ref int ret);
    [DllImport("ntdll.dll")] static extern int NtQueryObject(IntPtr h, int cls, IntPtr buf, int len, ref int ret);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(int access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr srcProc, IntPtr h, IntPtr dstProc, out IntPtr dup, int access, bool inherit, int opts);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

    const int SystemExtendedHandleInformation = 64;
    const int ObjectTypeInformation = 2;
    const int PROCESS_DUP_HANDLE = 0x0040;
    const int DUPLICATE_SAME_ACCESS = 0x00000002;
    const int ENTRY = 40;

    public class Snapshot
    {
        public Dictionary<int, int> ByType = new Dictionary<int, int>();
        public Dictionary<int, long> SampleHandle = new Dictionary<int, long>();
        public int Total;
        public int Pid;
    }

    static IntPtr Query(out long count)
    {
        count = 0;
        int len = 1 << 22;
        IntPtr buf = Marshal.AllocHGlobal(len);
        int ret = 0;
        for (int attempt = 0; attempt < 8; attempt++)
        {
            int st = NtQuerySystemInformation(SystemExtendedHandleInformation, buf, len, ref ret);
            if (st == 0) { count = Marshal.ReadIntPtr(buf).ToInt64(); return buf; }
            if (st != unchecked((int)0xC0000004)) { Marshal.FreeHGlobal(buf); return IntPtr.Zero; }
            Marshal.FreeHGlobal(buf);
            len *= 2;
            buf = Marshal.AllocHGlobal(len);
        }
        Marshal.FreeHGlobal(buf);
        return IntPtr.Zero;
    }

    public static Snapshot Take(int pid)
    {
        var snap = new Snapshot { Pid = pid };
        long n;
        IntPtr buf = Query(out n);
        if (buf == IntPtr.Zero) return snap;
        try
        {
            IntPtr table = IntPtr.Add(buf, 16);
            for (long i = 0; i < n; i++)
            {
                IntPtr e = IntPtr.Add(table, (int)(i * ENTRY));
                long ep = Marshal.ReadIntPtr(e, 8).ToInt64();
                if (ep != pid) continue;
                int ti = Marshal.ReadInt16(e, 30);
                long hv = Marshal.ReadIntPtr(e, 16).ToInt64();
                int c;
                snap.ByType.TryGetValue(ti, out c);
                snap.ByType[ti] = c + 1;
                if (!snap.SampleHandle.ContainsKey(ti)) snap.SampleHandle[ti] = hv;
                snap.Total++;
            }
        }
        finally { Marshal.FreeHGlobal(buf); }
        return snap;
    }

    /// <summary>把类型索引翻成名字（只查 ObjectTypeInformation，不查句柄名，避免命名管道阻塞）。</summary>
    public static string TypeName(int pid, long handleValue)
    {
        IntPtr hp = OpenProcess(PROCESS_DUP_HANDLE, false, pid);
        if (hp == IntPtr.Zero) return "?";
        IntPtr self = GetCurrentProcess();
        IntPtr dup;
        try
        {
            if (!DuplicateHandle(hp, (IntPtr)handleValue, self, out dup, 0, false, DUPLICATE_SAME_ACCESS)) return "?";
            try
            {
                int len = 1024, ret = 0;
                IntPtr b = Marshal.AllocHGlobal(len);
                try
                {
                    int st = NtQueryObject(dup, ObjectTypeInformation, b, len, ref ret);
                    if (st != 0) return "?";
                    short nameLen = Marshal.ReadInt16(b);
                    IntPtr namePtr = Marshal.ReadIntPtr(b, 8);
                    if (nameLen <= 0 || namePtr == IntPtr.Zero) return "?";
                    return Marshal.PtrToStringUni(namePtr, nameLen / 2);
                }
                finally { Marshal.FreeHGlobal(b); }
            }
            finally { CloseHandle(dup); }
        }
        finally { CloseHandle(hp); }
    }
}
'@ -ReferencedAssemblies 'System.Collections'
}

$proc = Get-Process -Name $Name -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $proc) { Write-Host "no process named $Name"; exit 2 }
Write-Host ("target: " + $proc.ProcessName + " pid=" + $proc.Id)
$pidNum = $proc.Id

$a = [HandleProbe]::Take($pidNum)
Write-Host ("t0: total handles = " + $a.Total)
Start-Sleep -Seconds $Seconds
$b = [HandleProbe]::Take($pidNum)
Write-Host ("t1: total handles = " + $b.Total + "  (delta " + ($b.Total - $a.Total) + " over " + $Seconds + "s)")

$keys = @($a.ByType.Keys) + @($b.ByType.Keys) | Sort-Object -Unique
$rows = foreach ($k in $keys) {
    $c0 = 0; $c1 = 0
    [void]$a.ByType.TryGetValue([int]$k, [ref]$c0)
    [void]$b.ByType.TryGetValue([int]$k, [ref]$c1)
    $hv = 0L
    if (-not $b.SampleHandle.TryGetValue([int]$k, [ref]$hv)) { [void]$a.SampleHandle.TryGetValue([int]$k, [ref]$hv) }
    [pscustomobject]@{
        TypeIndex = $k
        Name      = [HandleProbe]::TypeName($pidNum, $hv)
        t0        = $c0
        t1        = $c1
        Delta     = $c1 - $c0
    }
}
$rows | Sort-Object Delta -Descending | Format-Table -AutoSize | Out-String -Width 90
