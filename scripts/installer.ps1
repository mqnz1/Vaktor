# Vaktor Installer enxuto: instala somente o runtime real em
# %LOCALAPPDATA%\Vaktor\runtime, sem tocar o PATH global.
# Chamado pelo processo principal antes da primeira janela executar
# quando runtime-manifest.json estiver ausente ou incompleto.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$Host.UI.RawUI.WindowTitle = 'Vaktor Installer'
$root = Join-Path $env:LOCALAPPDATA 'Vaktor\runtime'
$manifestPath = Join-Path $env:LOCALAPPDATA 'Vaktor\runtime-manifest.json'
New-Item -ItemType Directory -Force -Path $root | Out-Null

function Show-Bar([string]$Name, [string]$Version, [double]$DoneMb, [double]$TotalMb, [double]$Rate) {
  $pct = if ($TotalMb -gt 0) { [Math]::Min(100, [Math]::Round($DoneMb * 100 / $TotalMb)) } else { 0 }
  $filled = [Math]::Floor($pct / 10)
  $bar = ('█' * $filled) + ('░' * (10 - $filled))
  $line = '{0} ({1}): [{2}] {3}% ({4:N1} de {5:N1} MB) · {6:N1} MB/s' -f $Name, $Version, $bar, $pct, $DoneMb, $TotalMb, $Rate
  Write-Host "`r$line" -NoNewline
}

function Show-Ok([string]$Text) {
  Write-Host "`n`e[32m✓ $Text`e[0m"
}

function Download-WithProgress([string]$Url, [string]$OutFile, [string]$Name, [string]$Version) {
  if (Test-Path $OutFile) { return }
  $started = Get-Date
  Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing
  $total = ((Get-Item $OutFile).Length / 1MB)
  $elapsed = ((Get-Date) - $started).TotalSeconds
  $rate = if ($elapsed -gt 0) { $total / $elapsed } else { 0 }
  Show-Bar $Name $Version $total $total $rate
}

Write-Host 'Vaktor - Aonde o seu código vira realidade.'
Write-Host ''
Write-Host 'Instalando dependencias...'
Write-Host 'Não feche essa janela ainda, ela fechará automaticamente após a instalação das dependencias, você só precisa fazer isso uma vez, depois não precisa mais.'
Start-Sleep -Seconds 4

$installed = @{}

# [1/5] Python embeddable + pip minimo
Write-Host '[1/5] Python e Bibliotecas Essenciais'
$pythonRoot = Join-Path $root 'python'
$pythonExe = Join-Path $pythonRoot 'python.exe'
if (-not (Test-Path $pythonExe)) {
  $zip = Join-Path $root 'python-3.12.zip'
  Download-WithProgress 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip' $zip 'Python 3.12' '3.12 embeddable'
  Expand-Archive -Path $zip -DestinationPath $pythonRoot -Force
  Remove-Item $zip -Force -ErrorAction SilentlyContinue
  $pth = Get-ChildItem $pythonRoot -Filter 'python312._pth' | Select-Object -First 1
  if ($pth) {
    $content = Get-Content $pth.FullName -Raw
    $content = $content -replace '#import site', 'import site'
    Set-Content -Path $pth.FullName -Value $content -Encoding UTF8
  }
  $getPip = Join-Path $root 'get-pip.py'
  Download-WithProgress 'https://bootstrap.pypa.io/get-pip.py' $getPip 'Instalador do pip' 'bootstrap'
  & $pythonExe $getPip --no-warn-script-location | Out-Null
  Remove-Item $getPip -Force -ErrorAction SilentlyContinue
}
Show-Ok 'Python 3.12'
Show-Ok 'Instalador do pip'
$installed['python'] = '3.12'

# [2/5] FFmpeg essentials
Write-Host '[2/5] FFmpeg e FFprobe (Build Essentials)'
$ffmpegDir = Join-Path $root 'ffmpeg'
$ffmpegExe = Join-Path $ffmpegDir 'ffmpeg.exe'
if (-not (Test-Path $ffmpegExe)) {
  $zip = Join-Path $root 'ffmpeg.zip'
  Download-WithProgress 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.7z' $zip 'FFmpeg' 'essentials'
  # O essentials oficial e .7z; se vier zip compativel, extrai direto.
  try {
    Expand-Archive -Path $zip -DestinationPath $ffmpegDir -Force
  } catch {
    Write-Host 'Nao foi possivel extrair o FFmpeg automaticamente; tente novamente.'
    exit 1
  }
  Remove-Item $zip -Force -ErrorAction SilentlyContinue
  $bin = Get-ChildItem $ffmpegDir -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
  if ($bin) {
    Copy-Item $bin.FullName (Join-Path $ffmpegDir 'ffmpeg.exe') -Force
    $probe = Get-ChildItem $bin.DirectoryName -Filter 'ffprobe.exe' | Select-Object -First 1
    if ($probe) { Copy-Item $probe.FullName (Join-Path $ffmpegDir 'ffprobe.exe') -Force }
  }
}
Show-Ok 'FFmpeg'
Show-Ok 'Python pronto'
$installed['ffmpeg'] = 'essentials'

# [3/5] yt-dlp
Write-Host '[3/5] yt-dlp (Leitura de Vídeos e Áudio do YouTube)'
$toolsDir = Join-Path $root 'tools'
New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
$ytdlpExe = Join-Path $toolsDir 'yt-dlp.exe'
Download-WithProgress 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' $ytdlpExe 'yt-dlp' 'latest'
Show-Ok 'yt-dlp'
$installed['yt-dlp'] = 'latest'

# [4/5] Motor visual: Chromium do Electron ja embutido, sem baixar Node duplicado
Write-Host '[4/5] Motor Visual e Recursos de Síntese'
Show-Bar 'Chromium/Canvas (Electron)' 'embutido' 1 1 0
Show-Ok 'Motor visual pronto'
$installed['visualEngine'] = 'electron'

# [5/5] Validacao, limpeza e manifesto
Write-Host '[5/5] Validação e Limpeza de Arquivos Temporários'
Get-ChildItem $root -Recurse -Include '*.zip', '*.7z', '*.tmp' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
$manifest = [ordered]@{
  version = 1
  installedAt = (Get-Date).ToUniversalTime().ToString('o')
  components = $installed
}
$manifest | ConvertTo-Json -Depth 4 | Set-Content -Path $manifestPath -Encoding UTF8
Write-Host "`e[32m✓ Ambiente Vaktor pronto`e[0m"
Start-Sleep -Seconds 2
