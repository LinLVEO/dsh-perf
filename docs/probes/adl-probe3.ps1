# adl-probe3.ps1 — 扫全部 adapter，确认「真 GPU」的可识别特征（温度可读/活动可变）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File adl-probe3.ps1
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ADLScan {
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
    private static extern int ADL2_Adapter_Active_Get(IntPtr context, int iAdapterIndex, out int lpStatus);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Overdrive5_Temperature_Get(IntPtr context, int iAdapterIndex, int iThermalControllerIndex, ref ADLTemperature lpTemperature);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Overdrive5_FanSpeed_Get(IntPtr context, int iAdapterIndex, int iThermalControllerIndex, ref ADLFanSpeedValue lpFanSpeedValue);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Main_Control_Destroy(IntPtr context);

    public static string Scan() {
        var sb = new StringBuilder();
        IntPtr ctx;
        if (ADL2_Main_Control_Create(_cb, 1, out ctx) != 0) return "Create failed";
        try {
            int n; ADL2_Adapter_NumberOfAdapters_Get(ctx, out n);
            sb.AppendLine("NumberOfAdapters=" + n);
            for (int i = 0; i < n; i++) {
                ODNPerformanceStatus ps;
                int r = ADL2_OverdriveN_PerformanceStatus_Get(ctx, i, out ps);
                int active = -1; int ra = ADL2_Adapter_Active_Get(ctx, i, out active);
                ADLTemperature t; t.iSize = Marshal.SizeOf(typeof(ADLTemperature)); t.iTemperature = 0;
                int rt = ADL2_Overdrive5_Temperature_Get(ctx, i, 0, ref t);
                ADLFanSpeedValue f; f.iSize = Marshal.SizeOf(typeof(ADLFanSpeedValue)); f.iSpeedType = 1; f.iFanSpeed = 0; f.iFlags = 0;
                int rf = ADL2_Overdrive5_FanSpeed_Get(ctx, i, 0, ref f);
                sb.AppendLine("[" + i + "] perfrc=" + r
                    + " gpu=" + ps.iGPUActivityPercent + "%"
                    + " core=" + (ps.iCoreClock / 100.0).ToString("0.0")
                    + " mem=" + (ps.iMemoryClock / 100.0).ToString("0.0")
                    + " | active rc=" + ra + " val=" + active
                    + " | temp rc=" + rt + " val=" + (t.iTemperature / 1000.0).ToString("0.0")
                    + " | fan rc=" + rf + " type=" + f.iSpeedType + " val=" + f.iFanSpeed);
            }
        } finally { try { ADL2_Main_Control_Destroy(ctx); } catch { } }
        return sb.ToString();
    }
}
'@

Add-Type -TypeDefinition $src -Language CSharp
Write-Output ([ADLScan]::Scan())
