# adl-probe.ps1 — 验证 ADL 能否拿到 RX 560 的 GPU 利用率（dsh-perf 缺口 1）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File adl-probe.ps1
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ADLProbe {
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate IntPtr MallocCb(int iSize);

    [StructLayout(LayoutKind.Sequential)]
    public struct ODNPerformanceStatus {
        public int iCoreClock;
        public int iMemoryClock;
        public int iDCEFClock;
        public int iGFXClock;
        public int iUVDClock;
        public int iVCEClock;
        public int iGPUActivityPercent;
        public int iCurrentCorePerformanceLevel;
        public int iCurrentMemoryPerformanceLevel;
        public int iCurrentDCEFPerformanceLevel;
        public int iCurrentGFXPerformanceLevel;
        public int iUVDPerformanceLevel;
        public int iVCEPerformanceLevel;
        public int iCurrentBusSpeed;
        public int iCurrentBusLanes;
        public int iMaximumBusLanes;
        public int iReserved;
    }

    private static MallocCb _cb = MallocImpl;
    private static IntPtr MallocImpl(int size) { return Marshal.AllocHGlobal(size); }

    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Main_Control_Create(MallocCb callback, int iEnumConnectedAdapters, out IntPtr context);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_OverdriveN_PerformanceStatus_Get(IntPtr context, int iAdapterIndex, out ODNPerformanceStatus status);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Adapter_NumberOfAdapters_Get(IntPtr context, out int numAdapters);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Main_Control_Destroy(IntPtr context);

    public static string Run() {
        var sb = new StringBuilder();
        IntPtr ctx;
        int rc = 0;
        try { rc = ADL2_Main_Control_Create(_cb, 1, out ctx); }
        catch (Exception ex) { return "Create threw: " + ex.Message; }
        sb.AppendLine("Main_Control_Create rc=" + rc);
        if (rc != 0) return sb.ToString();
        try {
            int n;
            int rcn = ADL2_Adapter_NumberOfAdapters_Get(ctx, out n);
            sb.AppendLine("NumberOfAdapters=" + n + " rc=" + rcn);
            int loops = n > 0 ? n : 1;
            for (int i = 0; i < loops; i++) {
                ODNPerformanceStatus ps;
                int r = ADL2_OverdriveN_PerformanceStatus_Get(ctx, i, out ps);
                sb.AppendLine("adapter[" + i + "] rc=" + r
                    + " core=" + ps.iCoreClock
                    + " mem=" + ps.iMemoryClock
                    + " gfx=" + ps.iGFXClock
                    + " uvd=" + ps.iUVDClock
                    + " gpuActivity=" + ps.iGPUActivityPercent + "%"
                    + " busSpeed=" + ps.iCurrentBusSpeed
                    + " lanes=" + ps.iCurrentBusLanes + "/" + ps.iMaximumBusLanes);
            }
        } finally {
            try { ADL2_Main_Control_Destroy(ctx); } catch { }
        }
        return sb.ToString();
    }
}
'@

Add-Type -TypeDefinition $src -Language CSharp
$out = [ADLProbe]::Run()
Write-Output '===== ADL 探测结果 ====='
Write-Output $out
