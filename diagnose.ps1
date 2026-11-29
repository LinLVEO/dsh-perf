# ============================================================
# dsh-perf 环境诊断（安装前 / 安装后都能跑）
#
# 为什么单独做一个：插件加载失败时，插件自己往往已经跑不起来了，
# 这时候最需要的是一个**不依赖插件是否加载成功**的独立检查。
# 它只做只读检查，不修改任何东西。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File 诊断.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File 诊断.ps1 -Port 7909
#   powershell -NoProfile -ExecutionPolicy Bypass -File 诊断.ps1 -PluginDir "E:\dsh-plugins\dsh-perf"
#
# 退出码：0 = 环境满足；1 = 有阻断项；2 = 有警告但可用
# ============================================================

param(
    [string]$PluginDir = "",
    [int]$Port = 0,
    [string]$DshHome = (Join-Path $HOME ".dsh")
)

$ErrorActionPreference = "Continue"
if ($PluginDir -eq "") { $PluginDir = $PSScriptRoot }

$script:blockers = 0
$script:warnings = 0

function Say($text) { Write-Host $text }
function Ok($text) { Write-Host ("  [OK]   " + $text) -ForegroundColor Green }
function Bad($text) { Write-Host ("  [BAD]  " + $text) -ForegroundColor Red; $script:blockers++ }
function Warn($text) { Write-Host ("  [WARN] " + $text) -ForegroundColor Yellow; $script:warnings++ }
function Info($text) { Write-Host ("         " + $text) -ForegroundColor DarkGray }

function Size-Text([long]$bytes) {
    if ($bytes -ge 1048576) { return ([string][math]::Round($bytes / 1048576, 1) + " MB") }
    if ($bytes -ge 1024) { return ([string][math]::Round($bytes / 1024) + " KB") }
    return ([string]$bytes + " B")
}

# 读 UTF-8 JSON（PS 5.1 的 Get-Content 默认按 GBK 读，无 BOM 的中文会解析失败）
function Read-Json([string]$path) {
    $raw = [System.IO.File]::ReadAllText($path, [System.Text.Encoding]::UTF8)
    return ($raw | ConvertFrom-Json)
}

# 版本比较：只处理 x.y.z[-pre]；正式版 > 预发布版
function Version-Parts([string]$v) {
    if ($null -eq $v) { $v = "" }
    $main = $v.Split("-")[0]
    $parts = $main.Split(".")
    $nums = @(0, 0, 0)
    for ($i = 0; $i -lt 3; $i++) {
        $n = 0
        if ($i -lt $parts.Length) { [void][int]::TryParse($parts[$i], [ref]$n) }
        $nums[$i] = $n
    }
    $pre = ""
    if ($v.Contains("-")) { $pre = $v.Substring($v.IndexOf("-") + 1) }
    return @{ nums = $nums; pre = $pre }
}

function Compare-Ver([string]$a, [string]$b) {
    $pa = Version-Parts $a
    $pb = Version-Parts $b
    for ($i = 0; $i -lt 3; $i++) {
        if ($pa.nums[$i] -ne $pb.nums[$i]) {
            if ($pa.nums[$i] -lt $pb.nums[$i]) { return -1 } else { return 1 }
        }
    }
    if ($pa.pre -eq "" -and $pb.pre -eq "") { return 0 }
    if ($pa.pre -eq "") { return 1 }
    if ($pb.pre -eq "") { return -1 }
    $c = [string]::CompareOrdinal($pa.pre, $pb.pre)
    if ($c -lt 0) { return -1 }
    if ($c -gt 0) { return 1 }
    return 0
}

function In-Range([string]$version, [string]$range) {
    if ($range -eq "") { return $null }
    $tokens = $range.Trim().Split(" ")
    foreach ($t in $tokens) {
        if ($t -eq "") { continue }
        $op = ""
        $ver = $t
        foreach ($candidate in @(">=", "<=", ">", "<", "=")) {
            if ($t.StartsWith($candidate)) { $op = $candidate; $ver = $t.Substring($candidate.Length); break }
        }
        if ($op -eq "") { $op = "=" }
        $c = Compare-Ver $version $ver
        if ($op -eq ">=" -and $c -lt 0) { return $false }
        if ($op -eq ">" -and $c -le 0) { return $false }
        if ($op -eq "<=" -and $c -gt 0) { return $false }
        if ($op -eq "<" -and $c -ge 0) { return $false }
        if ($op -eq "=" -and $c -ne 0) { return $false }
    }
    return $true
}

Say ""
Say "dsh-perf 环境诊断"
Say ("=" * 56)
Info ("时间        " + (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"))
Info ("插件目录    " + $PluginDir)
Info ("DSH_HOME    " + $DshHome)
Say ""

# ---------- 1. 平台 ----------
Say "[1] 平台"
if ($env:OS -eq "Windows_NT") {
    Ok ("Windows " + [Environment]::OSVersion.Version.ToString())
} else {
    Bad "当前不是 Windows —— 采集引擎是 win32 exe/dll，本插件只能跑在 Windows 上"
}
if ([Environment]::Is64BitProcess) { Ok "64 位进程" } else { Warn "32 位 PowerShell：结果仍有效，但请确认宿主是 64 位" }
Info ("PowerShell  " + $PSVersionTable.PSVersion.ToString())
Say ""

# ---------- 2. 宿主 ----------
Say "[2] 宿主安装"
$hostDir = ""
$procs = @(Get-Process -Name "DeepSeek Harness" -ErrorAction SilentlyContinue)
if ($procs.Count -gt 0) {
    Ok ("进程在跑：" + $procs.Count + " 个进程")
    foreach ($p in $procs) {
        try {
            if ($p.Path -ne $null -and $p.Path -ne "") {
                $hostDir = Split-Path -Parent $p.Path
                Info ("宿主 exe    " + $p.Path)
                break
            }
        } catch { }
    }
} else {
    Warn "没有检测到 DeepSeek Harness 进程（桌面版没开，或进程名不同）"
}
if ($hostDir -eq "") {
    foreach ($candidate in @("F:\dsh", "F:\DeepSeekHarness", "C:\Program Files\DeepSeek Harness")) {
        if (Test-Path (Join-Path $candidate "DeepSeek Harness.exe")) { $hostDir = $candidate; break }
    }
}
if ($hostDir -eq "") {
    Bad "找不到 DSH 安装目录 —— 请先确认安装路径（默认在 F:\dsh）"
} else {
    Ok ("安装目录    " + $hostDir)
}

$hostVersion = "unknown"
$hostVersionFrom = ""
if ($hostDir -ne "") {
    foreach ($rel in @("resources\app\dsh\package.json", "resources\app\package.json")) {
        $pkgPath = Join-Path $hostDir $rel
        if (Test-Path $pkgPath) {
            try {
                $j = Read-Json $pkgPath
                if ($j.version -ne $null -and $j.version -ne "") {
                    $hostVersion = [string]$j.version
                    $hostVersionFrom = $rel
                    break
                }
            } catch { }
        }
    }
}
if ($hostVersion -eq "unknown") {
    Warn "读不到宿主版本（不致命）：版本门判定会跳过"
} else {
    Ok ("宿主版本    " + $hostVersion + "  (" + $hostVersionFrom + ")")
}
Say ""

# ---------- 3. 版本适配 ----------
Say "[3] 版本适配"
$pluginPkg = Join-Path $PluginDir "package.json"
$range = ""
$pluginVersion = "unknown"
if (Test-Path $pluginPkg) {
    try {
        $pj = Read-Json $pluginPkg
        $pluginVersion = [string]$pj.version
        if ($pj.engines -ne $null -and $pj.engines.dsh -ne $null) { $range = [string]$pj.engines.dsh }
    } catch {
        Bad ("插件 package.json 解析失败（文件损坏或编码异常）：" + $_.Exception.GetType().Name)
    }
}
if ($range -eq "") {
    Warn "插件没有声明 engines.dsh —— 无法判定宿主兼容性"
} else {
    Info ("插件版本    " + $pluginVersion + "   声明范围 " + $range)
    if ($hostVersion -eq "unknown") {
        Warn "宿主版本未知，版本门跳过（功能仍会按能力尝试运行）"
    } else {
        $verdict = In-Range $hostVersion $range
        if ($verdict -eq $true) {
            Ok ("宿主 " + $hostVersion + " 在声明范围内")
        } elseif ($verdict -eq $false) {
            Bad ("宿主 " + $hostVersion + " 不在声明范围 " + $range + " 内 —— 这就是不适配的典型原因")
        } else {
            Warn ("范围写法认不出：" + $range)
        }
    }
}
Say ""

# ---------- 4. 插件文件 ----------
Say "[4] 插件文件完整性"
$files = @(
    @{ p = "host.js"; min = 20000 },
    @{ p = "client.js"; min = 2000 },
    @{ p = "package.json"; min = 300 },
    @{ p = "cordis.patch.yml"; min = 200 },
    @{ p = "ui\panel.html"; min = 2000 },
    @{ p = "engine\perfcore.exe"; min = 10000 },
    @{ p = "engine\HwBridge.dll"; min = 100000 }
)
foreach ($f in $files) {
    $full = Join-Path $PluginDir $f.p
    if (Test-Path $full) {
        $len = (Get-Item $full).Length
        if ($len -lt $f.min) {
            Warn ($f.p.PadRight(24) + (Size-Text $len) + "   偏小，可能被截断或被替换")
        } else {
            Ok ($f.p.PadRight(24) + (Size-Text $len))
        }
    } else {
        if ($f.p -like "engine\*") {
            Bad ($f.p + "   缺失 —— 没有它就没有进程级/硬件级数据")
        } else {
            Bad ($f.p + "   缺失 —— 插件不完整")
        }
    }
}
Say ""

# ---------- 5. profile 挂载 ----------
Say "[5] profile 挂载"
$profileDir = Join-Path $DshHome "profiles\desktop"
$patchPath = Join-Path $profileDir "cordis.patch.yml"
if (-not (Test-Path $patchPath)) {
    Bad ("找不到 " + $patchPath + "  —— profile 不存在或名字不是 desktop")
} else {
    $patchText = [System.IO.File]::ReadAllText($patchPath, [System.Text.Encoding]::UTF8)
    if ($patchText -match "perf-probe") {
        Ok "cordis.patch.yml 里有 perf-probe 行"
        $m = [regex]::Match($patchText, "id:\s*perf-probe\s*\r?\n\s*name:\s*'([^']+)'")
        if ($m.Success) { Info ("挂载名      " + $m.Groups[1].Value) } else { Warn "解析不到挂载名（格式与预期不同）" }
    } else {
        Bad "cordis.patch.yml 里没有 perf-probe 行 —— 插件没被挂载（profile 可能被重置过）"
        Info "修法：把 perf-probe 段加回 patch，或重新安装"
    }
    $pkgJsonPath = Join-Path $profileDir "package.json"
    if (Test-Path $pkgJsonPath) {
        try {
            $prof = Read-Json $pkgJsonPath
            $bundleCount = 0
            if ($prof.dsh -ne $null -and $prof.dsh.profile -ne $null -and $prof.dsh.profile.bundles -ne $null) {
                $bundleCount = $prof.dsh.profile.bundles.Count
            }
            if ($bundleCount -lt 2) { Warn ("profile bundles 只有 " + $bundleCount + " 项 —— 可能被重置过") }
            else { Ok ("profile bundles  " + $bundleCount + " 项") }
        } catch {
            Warn "profile package.json 解析失败"
        }
    }
    $name = ""
    if (Test-Path $pluginPkg) {
        try { $name = [string](Read-Json $pluginPkg).name } catch { }
    }
    if ($name -ne "") {
        $linkPath = Join-Path $profileDir ("node_modules\" + $name.Replace("/", "\"))
        if (Test-Path $linkPath) {
            Ok ("node_modules 可解析 " + $name)
        } else {
            Warn ("node_modules 里找不到 " + $name + "（从插件市场安装的可以忽略这条）")
        }
    }
}
Say ""

# ---------- 6. 运行时 ----------
Say "[6] 运行时"
if ($Port -le 0) {
    Info "跳过（加 -Port <宿主端口> 可测端点；端口看 DSH 窗口地址）"
} else {
    $base = "http://127.0.0.1:" + $Port
    try {
        $r = Invoke-WebRequest -Uri ($base + "/perf/diag") -UseBasicParsing -TimeoutSec 8
        if ($r.StatusCode -eq 200) {
            Ok ("GET /perf/diag  " + $r.StatusCode)
            try {
                $d = $r.Content | ConvertFrom-Json
                Info ("插件版本 " + $d.plugin.version + " / 宿主 " + $d.host.version + " / 降级 " + $d.gaps.Count + " 项")
                if ($d.gaps.Count -gt 0) { $d.gaps | ForEach-Object { Info ("  - " + $_) } }
            } catch { }
        } else {
            Warn ("GET /perf/diag  返回 " + $r.StatusCode)
        }
    } catch {
        Bad ("端点不可达：" + $_.Exception.Message + " —— 插件后端没起来，或端口不对")
    }
}
Say ""

# ---------- 7. 结论 ----------
Say "[7] 结论"
if ($script:blockers -gt 0) {
    Write-Host ("  有 " + $script:blockers + " 个阻断项、" + $script:warnings + " 个警告：先按上面的 [BAD] 逐条修") -ForegroundColor Red
    Write-Host "  最常见的三个原因：宿主版本不在 engines 范围 / profile 的 patch 被重置 / 引擎文件被杀软隔离" -ForegroundColor DarkGray
    exit 1
} elseif ($script:warnings -gt 0) {
    Write-Host ("  可用，但有 " + $script:warnings + " 个警告：功能可能按降级方式运行") -ForegroundColor Yellow
    exit 2
} else {
    Write-Host "  环境满足，可以安装 / 已安装且应正常工作" -ForegroundColor Green
    exit 0
}
