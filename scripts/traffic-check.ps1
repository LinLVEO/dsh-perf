# traffic-check.ps1 -- 看这个项目到底有没有真人用。
#
# 为什么需要专门的判读：npm 下载量对这类插件**天然虚高**——CI、镜像站、安全扫描器都会拉。
# 判读只看两个分布：
#   ① 按版本分布：均匀（每个版本都差不多）= 扫描器逐版本遍历；集中在最新版 = 真人装
#   ② 按天分布：集中在你自己干活的日子 = 自己在测试
#
# 用法： powershell -File traffic-check.ps1 [-Append]
param([switch]$Append)
$ErrorActionPreference = 'Continue'
$pkg = '@linlveo/dsh-perf'
$enc = [uri]::EscapeDataString($pkg)
$repo = 'LinLVEO/dsh-perf'
$csv = Join-Path $env:USERPROFILE 'Desktop\traffic-log.csv'

Write-Host ('===== ' + (Get-Date -Format 'yyyy-MM-dd HH:mm') + ' =====')

# --- GitHub（无需 token 的公共字段）---
try {
    $r = Invoke-RestMethod "https://api.github.com/repos/$repo" -Headers @{ 'User-Agent' = 'traffic-check' } -TimeoutSec 15
    Write-Host ('GitHub   ★' + $r.stargazers_count + '  fork ' + $r.forks_count + '  watcher ' + $r.subscribers_count + '  open issues ' + $r.open_issues_count)
    $gh = $r.stargazers_count
} catch { Write-Host ('GitHub   ERR: ' + $_.Exception.Message); $gh = -1 }

# --- npm 按天（近 14 天）---
$from = (Get-Date).AddDays(-13).ToString('yyyy-MM-dd')
$to = (Get-Date).ToString('yyyy-MM-dd')
$days = @()
try {
    $d = Invoke-RestMethod "https://api.npmjs.org/downloads/range/${from}:${to}/$pkg" -TimeoutSec 20
    $days = $d.downloads
    Write-Host 'npm 按天：'
    foreach ($x in $days) { if ($x.downloads -gt 0) { Write-Host ('  ' + $x.day + '  ' + $x.downloads) } }
    Write-Host ('  14 天合计 ' + ($days | Measure-Object -Property downloads -Sum).Sum)
} catch { Write-Host ('npm 按天 ERR: ' + $_.Exception.Message) }

# --- npm 按版本（近 7 天）——这一项最能识别扫描器 ---
try {
    $v = Invoke-RestMethod "https://api.npmjs.org/versions/${enc}/last-week" -TimeoutSec 20
    $items = $v.downloads.PSObject.Properties | ForEach-Object { [pscustomobject]@{ ver = $_.Name; n = [int]$_.Value } } | Sort-Object n -Descending
    Write-Host 'npm 按版本（近 7 天）：'
    foreach ($i in $items) { Write-Host ('  ' + $i.ver.PadRight(14) + $i.n) }
    $counts = @($items | Where-Object { $_.n -gt 0 } | Select-Object -ExpandProperty n)
    if ($counts.Count -ge 3) {
        $max = ($counts | Measure-Object -Maximum).Maximum
        $min = ($counts | Measure-Object -Minimum).Minimum
        $ratio = if ($max -gt 0) { [math]::Round($min / $max, 2) } else { 0 }
        Write-Host ''
        if ($ratio -ge 0.6) {
            Write-Host ('判读：版本分布极均匀（最小/最大 = ' + $ratio + '）→ 扫描器/镜像在逐版本遍历，**不是真人安装**')
        } else {
            Write-Host ('判读：版本分布有明显偏好（最小/最大 = ' + $ratio + '）→ 可能有真人在装最新版')
        }
    }
} catch { Write-Host ('npm 按版本 ERR: ' + $_.Exception.Message) }

if ($Append) {
    $sum14 = ($days | Measure-Object -Property downloads -Sum).Sum
    if (-not (Test-Path $csv)) { 'ts,github_stars,npm_14d' | Set-Content $csv -Encoding UTF8 }
    ((Get-Date -Format 'yyyy-MM-dd HH:mm') + ',' + $gh + ',' + $sum14) | Add-Content $csv -Encoding UTF8
    Write-Host ('已追加到 ' + $csv)
}
