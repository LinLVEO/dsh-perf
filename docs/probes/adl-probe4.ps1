# adl-probe4.ps1 — 拿 ADL 适配器详情（名字/PNP/是否 active），确定真 GPU 的唯一标识
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File adl-probe4.ps1
$ErrorActionPreference = 'Stop'
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;

public static class ADLInfo {
    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    public delegate IntPtr MallocCb(int iSize);

    public const int ADL_MAX_PATH = 256;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Ansi)]
    public struct ADLAdapterInfo {
        public int iSize;
        public int iAdapterIndex;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = ADL_MAX_PATH)] public string strUDID;
        public int iBusNumber;
        public int iDeviceNumber;
        public int iFunctionNumber;
        public int iVendorID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = ADL_MAX_PATH)] public string strAdapterName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = ADL_MAX_PATH)] public string strDisplayName;
        public int iPresent;
        public int iExists;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = ADL_MAX_PATH)] public string strDriverPath;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = ADL_MAX_PATH)] public string strDriverPathExt;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = ADL_MAX_PATH)] public string strPNPString;
        public int iOSDisplayIndex;
    }

    private static MallocCb _cb = MallocImpl;
    private static IntPtr MallocImpl(int size) { return Marshal.AllocHGlobal(size); }

    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Main_Control_Create(MallocCb callback, int iEnumConnectedAdapters, out IntPtr context);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Adapter_NumberOfAdapters_Get(IntPtr context, out int numAdapters);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Adapter_AdapterInfo_Get(IntPtr context, IntPtr lpInfo, int iInputSize);
    [DllImport("atiadlxx.dll", CallingConvention = CallingConvention.Cdecl)]
    private static extern int ADL2_Main_Control_Destroy(IntPtr context);

    public static string Run() {
        var sb = new StringBuilder();
        IntPtr ctx;
        if (ADL2_Main_Control_Create(_cb, 1, out ctx) != 0) return "Create failed";
        try {
            int n; ADL2_Adapter_NumberOfAdapters_Get(ctx, out n);
            int sz = Marshal.SizeOf(typeof(ADLAdapterInfo));
            sb.AppendLine("NumberOfAdapters=" + n + "  structSize=" + sz);
            IntPtr buf = Marshal.AllocHGlobal(sz * Math.Max(n, 1));
            try {
                for (int i = 0; i < n; i++) {
                    IntPtr p = new IntPtr(buf.ToInt64() + (long)i * sz);
                    ADLAdapterInfo ai = new ADLAdapterInfo();
                    ai.iSize = sz;
                    Marshal.StructureToPtr(ai, p, false);
                }
                int rc = ADL2_Adapter_AdapterInfo_Get(ctx, buf, sz * Math.Max(n, 1));
                sb.AppendLine("AdapterInfo_Get rc=" + rc);
                if (rc == 0) {
                    for (int i = 0; i < n; i++) {
                        IntPtr p = new IntPtr(buf.ToInt64() + (long)i * sz);
                        ADLAdapterInfo ai = (ADLAdapterInfo)Marshal.PtrToStructure(p, typeof(ADLAdapterInfo));
                        sb.AppendLine("[" + i + "] idx=" + ai.iAdapterIndex
                            + " vendor=" + ai.iVendorID
                            + " bus=" + ai.iBusNumber + "/" + ai.iDeviceNumber + "/" + ai.iFunctionNumber
                            + " present=" + ai.iPresent + " exists=" + ai.iExists
                            + " name='" + ai.strAdapterName + "'"
                            + " display='" + ai.strDisplayName + "'"
                            + " pnp='" + ai.strPNPString + "'");
                    }
                }
            } finally { Marshal.FreeHGlobal(buf); }
        } finally { try { ADL2_Main_Control_Destroy(ctx); } catch { } }
        return sb.ToString();
    }
}
'@

Add-Type -TypeDefinition $src -Language CSharp
Write-Output ([ADLInfo]::Run())
