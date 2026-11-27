# pdh-probe.ps1 — 测 PdhEnumObjectItemsA 能不能枚举 "GPU Engine" 实例名（不崩就是可用路线）
# 背景：PdhGetFormattedCounterArray / PdhExpandCounterPath(W) 在本机 0xC0000005（已实测）；
#       若 PdhEnumObjectItems 能活，就能拿到 engtype_3D 的完整实例名 → 逐条单值读求和。
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Collections.Generic;

public static class PdhEnumProbe {
    [DllImport("pdh.dll", CharSet = CharSet.Ansi, CallingConvention = CallingConvention.Winapi)]
    private static extern int PdhEnumObjectItemsA(string szDataSource, string szMachineName, string szObjectName,
        IntPtr mszCounterList, ref int pcchCounterListLength,
        IntPtr mszInstanceList, ref int pcchInstanceListLength,
        int dwDetailLevel, int dwFlags);

    [DllImport("pdh.dll", CharSet = CharSet.Unicode, CallingConvention = CallingConvention.Winapi)]
    private static extern int PdhEnumObjectItemsW(string szDataSource, string szMachineName, string szObjectName,
        IntPtr mszCounterList, ref int pcchCounterListLength,
        IntPtr mszInstanceList, ref int pcchInstanceListLength,
        int dwDetailLevel, int dwFlags);

    private static string[] SplitMulti(IntPtr p, int chars) {
        var list = new List<string>();
        if (p == IntPtr.Zero || chars <= 0) return list.ToArray();
        string all = Marshal.PtrToStringAnsi(p, chars * 2);
        foreach (string s in all.Split('\0')) { if (s.Length > 0) list.Add(s); }
        return list.ToArray();
    }

    public static string Run(bool wide) {
        var sb = new StringBuilder();
        string obj = "GPU Engine";
        int cLen = 0, iLen = 0;
        int rc;
        try {
            if (wide) rc = PdhEnumObjectItemsW(null, null, obj, IntPtr.Zero, ref cLen, IntPtr.Zero, ref iLen, 0, 0);
            else rc = PdhEnumObjectItemsA(null, null, obj, IntPtr.Zero, ref cLen, IntPtr.Zero, ref iLen, 0, 0);
        } catch (Exception ex) { return "first call threw: " + ex.GetType().Name + " " + ex.Message; }
        sb.AppendLine((wide ? "W" : "A") + " stage1 rc=0x" + rc.ToString("X8") + " counterChars=" + cLen + " instanceChars=" + iLen);
        if (cLen <= 0 && iLen <= 0) return sb.ToString();
        IntPtr cBuf = Marshal.AllocHGlobal(Math.Max(cLen, 1) * 2);
        IntPtr iBuf = Marshal.AllocHGlobal(Math.Max(iLen, 1) * 2);
        try {
            if (wide) rc = PdhEnumObjectItemsW(null, null, obj, cBuf, ref cLen, iBuf, ref iLen, 0, 0);
            else rc = PdhEnumObjectItemsA(null, null, obj, cBuf, ref cLen, iBuf, ref iLen, 0, 0);
            sb.AppendLine("stage2 rc=0x" + rc.ToString("X8"));
            if (rc == 0) {
                string[] inst = SplitMulti(iBuf, iLen);
                sb.AppendLine("instances=" + inst.Length);
                int c3d = 0, ccomp = 0, ccopy = 0, other = 0;
                foreach (string s in inst) {
                    if (s.Contains("engtype_3D")) c3d++;
                    else if (s.Contains("engtype_Compute")) ccomp++;
                    else if (s.Contains("engtype_Copy")) ccopy++;
                    else other++;
                }
                sb.AppendLine("engtype_3D=" + c3d + " Compute=" + ccomp + " Copy=" + ccopy + " other=" + other);
                for (int k = 0; k < Math.Min(inst.Length, 5); k++) sb.AppendLine("  eg: " + inst[k]);
                foreach (string s in inst) { if (s.Contains("engtype_3D")) { sb.AppendLine("  first3D: " + s); break; } }
            }
        } finally {
            Marshal.FreeHGlobal(cBuf);
            Marshal.FreeHGlobal(iBuf);
        }
        return sb.ToString();
    }
}
'@

Add-Type -TypeDefinition $src -Language CSharp
Write-Output '===== PdhEnumObjectItemsA ====='
Write-Output ([PdhEnumProbe]::Run($false))
Write-Output '===== PdhEnumObjectItemsW ====='
Write-Output ([PdhEnumProbe]::Run($true))
