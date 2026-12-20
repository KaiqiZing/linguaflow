<#
  LinguaFlow 本地部署脚本

  作用：把插件运行时文件装到本机固定目录，供 Chrome「加载已解压的扩展程序」直接指过去。
        顺带打一个可上传 Chrome 网上应用店的 zip。

  用法：
    powershell -ExecutionPolicy Bypass -File tools\deploy-local.ps1
    powershell -ExecutionPolicy Bypass -File tools\deploy-local.ps1 -Zip -Open

  参数：
    -Source  工程根目录（默认本脚本的上级目录）
    -Target  部署目录（默认 %LOCALAPPDATA%\LinguaFlow\extension）
    -Zip     同时在 dist\ 下生成 lingaflow-<版本>.zip
    -Open    部署完成后打开 chrome://extensions
#>
[CmdletBinding()]
param(
  [string]$Source = (Split-Path -Parent (Split-Path -Parent $PSCommandPath)),
  [string]$Target = (Join-Path $env:LOCALAPPDATA 'LinguaFlow\extension'),
  [switch]$Zip,
  [switch]$Open
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'   # 避免压缩进度条和输出混在一起

# 只部署运行时需要的文件，不带 tools / docs / 文档
$RuntimeItems = @('manifest.json', 'background', 'lib', 'content', 'popup', 'options', 'offscreen', 'assets')

function Write-Step($text) { Write-Host "  $text" }
function Write-Head($text) { Write-Host "`n$text" -ForegroundColor Cyan }

Write-Head "1. 校验源目录"
$manifestPath = Join-Path $Source 'manifest.json'
if (-not (Test-Path $manifestPath)) {
  throw "源目录里没有 manifest.json：$Source"
}
$manifest = Get-Content $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
Write-Step "工程：$Source"
Write-Step "版本：$($manifest.version)  名称：$($manifest.name)"

Write-Head "2. 部署到本地安装目录"
Write-Step "目标：$Target"
if (Test-Path $Target) {
  # 目标是我们自己的安装目录，重新部署时整体替换，避免旧文件残留
  Remove-Item -LiteralPath $Target -Recurse -Force -Confirm:$false
}
New-Item -ItemType Directory -Path $Target -Force | Out-Null

$copied = 0
foreach ($item in $RuntimeItems) {
  $src = Join-Path $Source $item
  if (-not (Test-Path $src)) { throw "缺少运行时文件：$item" }
  Copy-Item -LiteralPath $src -Destination $Target -Recurse -Force
  $copied++
}
$fileCount = (Get-ChildItem -LiteralPath $Target -Recurse -File | Measure-Object).Count
Write-Step "已复制 $copied 项，共 $fileCount 个文件"

Write-Head "3. 打包（可上传 Chrome 网上应用店）"
if ($Zip) {
  $distDir = Join-Path (Split-Path -Parent $Target) 'dist'
  New-Item -ItemType Directory -Path $distDir -Force | Out-Null
  $zipPath = Join-Path $distDir "linguaflow-$($manifest.version).zip"
  if (Test-Path $zipPath) { Remove-Item -LiteralPath $zipPath -Force -Confirm:$false }
  Compress-Archive -Path (Join-Path $Target '*') -DestinationPath $zipPath -CompressionLevel Optimal
  $sizeKb = [math]::Round((Get-Item $zipPath).Length / 1KB, 1)
  Write-Step "已生成：$zipPath（$sizeKb KB）"
} else {
  Write-Step "跳过（加 -Zip 参数可生成）"
}

Write-Head "4. 在 Chrome 里启用"
Write-Host @"
  1) 地址栏打开  chrome://extensions
  2) 右上角打开  「开发者模式」
  3) 点            「加载已解压的扩展程序」
  4) 选择该目录   $Target

  说明：Chrome 出于安全校验，不允许把扩展直接拷进
        User Data\Default\Extensions\ 就生效（Secure Preferences 有 HMAC 签名），
        只能在扩展管理页手动指向一个固定目录。以后代码更新，重跑本脚本再点一次「重新加载」即可。
"@ -ForegroundColor Gray

if ($Open) {
  Start-Process 'chrome.exe' 'chrome://extensions'
}

Write-Host "`n部署完成。" -ForegroundColor Green
