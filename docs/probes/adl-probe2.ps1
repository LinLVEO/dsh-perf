# adl-probe2.ps1 — ADL 连采验证：GPU 利用率是否实时变化 + 温度/风扇能否读
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File adl-probe2.ps1
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ADLLive {
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate IntPtr MallocCb(int iSize);

    [StructLayout(LayoutKind.Sequential)]
    public struct ODNPerformanceStatus {
        public int iCoreClock, iMemoryClock, iDCEFClock, iGFXClock, iUVDClock, iVCEClock;
        public int iGPUActivityPercent;
        public int iCurrentCorePerformanceLevel, iCurrentMemoryPerformanceLevel;
        public int iCurrentDCEFPerformanceLevel, iCurrentGFXPerformanceLevel;
        public int iUVDPerformanceLevel, iVCEPerformanceLevel;
        public int iCurrentBusSpeed, iCurrentBusLanes, iMaximumBusLanes, iReserved;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct ADLTemperature { public int iSize; public int iTemperature; }

    [StructLayout(LayoutKind.Sequential)]
    public struct ADLFanSpeedValue { public int iSize; public int iSpeedType; public int iFanSpeed; public int iFlags; }

    private static MallocCb _cb = MallocImpl;
    private static IntPtr MallocImpl(int size) { return Marshal.AllocHGlobal(size); }

    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Main_Control_Create(MallocCb callback, int iEnumConnectedAdapters, out IntPtr context);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_OverdriveN_PerformanceStatus_Get(IntPtr context, int iAdapterIndex, out ODNPerformanceStatus status);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Adapter_NumberOfAdapters_Get(IntPtr context, out int numAdapters);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Overdrive5_Temperature_Get(IntPtr context, int iAdapterIndex, int iThermalControllerIndex, ref ADLTemperature lpTemperature);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Overdrive5_FanSpeed_Get(IntPtr context, int iAdapterIndex, int iThermalControllerIndex, ref ADLFanSpeedValue lpFanSpeedValue);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Main_Control_Destroy(IntPtr context);

    public static int PickAdapter(IntPtr ctx) {
        int n; ADL2_Adapter_NumberOfAdapters_Get(ctx, out n);
        int best = -1, bestAct = -1;
        for (int i = 0; i < Math.Max(n, 1); i++) {
            ODNPerformanceStatus ps;
            if (ADL2_OverdriveN_PerformanceStatus_Get(ctx, i, out ps) == 0) {
                if (ps.iGPUActivityPercent > bestAct) { bestAct = ps.iGPUActivityPercent; best = i; }
            }
        }
        return best;
    }

    public static string Run(int samples, int intervalMs) {
        var sb = new StringBuilder();
        IntPtr ctx;
        if (ADL2_Main_Control_Create(_cb, 1, out ctx) != 0) return "Create failed";
        try {
            int idx = PickAdapter(ctx);
            sb.AppendLine("picked adapter index=" + idx);
            for (int s = 0; s < samples; s++) {
                ODNPerformanceStatus ps;
                int r = ADL2_OverdriveN_PerformanceStatus_Get(ctx, idx, out ps);
                ADLTemperature t; t.iSize = Marshal.SizeOf(typeof(ADLTemperature)); t.iTemperature = 0;
                int rt = ADL2_Overdrive5_Temperature_Get(ctx, idx, 0, ref t);
                ADLFanSpeedValue f; f.iSize = Marshal.SizeOf(typeof(ADLFanSpeedValue)); f.iSpeedType = 1; f.iFanSpeed = 0; f.iFlags = 0;
                int rf = ADL2_Overdrive5_FanSpeed_Get(ctx, idx, 0, ref f);
                sb.AppendLine("t=" + s + " rc=" + r
                    + " gpu=" + ps.iGPUActivityPercent + "%"
                    + " coreMHz=" + (ps.iCoreClock / 100.0).ToString("0.0")
                    + " memMHz=" + (ps.iMemoryClock / 100.0).ToString("0.0")
                    + " | temp rc=" + rt + " val=" + (t.iTemperature / 1000.0).ToString("0.0") + "C"
                    + " | fan rc=" + rf + " val=" + f.iFanSpeed + (f.iSpeedType == 1 ? "rpm" : "%"));
                if (s < samples - 1) System.Threading.Thread.Sleep(intervalMs);
            }
        } finally { try { ADL2_Main_Control_Destroy(ctx); } catch { } }
        return sb.ToString();
    }
}
'@

Add-Type -TypeDefinition $src -Language CSharp
Write-Output '===== ADL 连采（8 次 x 400ms）====='
Write-Output ([ADLLive]::Run(8, 400))
