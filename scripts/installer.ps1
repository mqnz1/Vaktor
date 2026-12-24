# Vaktor Installer enxuto: instala somente o runtime real em
# %LOCALAPPDATA%\Vaktor\runtime, sem tocar o PATH global.
# Chamado pelo processo principal antes da primeira janela executar
# quando runtime-manifest.json estiver ausente ou incompleto.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try { $Host.UI.RawUI.WindowTitle = 'Vaktor Installer' } catch { }
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
$root = Join-Path $env:LOCALAPPDATA 'Vaktor\runtime'
$manifestPath = Join-Path $env:LOCALAPPDATA 'Vaktor\runtime-manifest.json'
New-Item -ItemType Directory -Force -Path $root | Out-Null
$stage = 'preparação'

function Write-Utf8NoBom([string]$Path, [string]$Content) {
  $encoding = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($Path, $Content, $encoding)
}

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
  if (Test-Path -LiteralPath $OutFile) { return }
  $partial = "$OutFile.part"
  Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
  $started = Get-Date
  try {
    Invoke-WebRequest -Uri $Url -OutFile $partial -UseBasicParsing
    Move-Item -LiteralPath $partial -Destination $OutFile -Force
  } catch {
    Remove-Item -LiteralPath $partial -Force -ErrorAction SilentlyContinue
    throw "falha ao baixar $Name de ${Url}: $($_.Exception.Message)"
  }
  $total = ((Get-Item -LiteralPath $OutFile).Length / 1MB)
  $elapsed = ((Get-Date) - $started).TotalSeconds
  $rate = if ($elapsed -gt 0) { $total / $elapsed } else { 0 }
  Show-Bar $Name $Version $total $total $rate
}

try {
  Write-Host 'Vaktor - Aonde o seu código vira realidade.'
  Write-Host ''
  Write-Host 'Instalando dependencias...'
  Write-Host 'Não feche essa janela ainda, ela fechará automaticamente após a instalação das dependencias, você só precisa fazer isso uma vez, depois não precisa mais.'
  Start-Sleep -Seconds 4

  $installed = @{}

  # [1/5] Python embeddable + pip minimo
  $stage = 'Python 3.12'
  Write-Host '[1/5] Python e Bibliotecas Essenciais'
  $pythonRoot = Join-Path $root 'python'
  $pythonExe = Join-Path $pythonRoot 'python.exe'
  if (-not (Test-Path -LiteralPath $pythonExe)) {
    $zip = Join-Path $root 'python-3.12.zip'
    Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
    Download-WithProgress 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-embed-amd64.zip' $zip 'Python 3.12' '3.12 embeddable'
    try {
      Expand-Archive -Path $zip -DestinationPath $pythonRoot -Force
    } catch {
      throw "não foi possível extrair o Python: $($_.Exception.Message)"
    }
    Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
    if (-not (Test-Path -LiteralPath $pythonExe)) {
      throw 'python.exe não encontrado no pacote Python.'
    }
    $pth = Get-ChildItem -LiteralPath $pythonRoot -Filter 'python312._pth' | Select-Object -First 1
    if ($pth) {
      $content = Get-Content -LiteralPath $pth.FullName -Raw
      $content = $content -replace '#import site', 'import site'
      Write-Utf8NoBom $pth.FullName $content
    }
    $getPip = Join-Path $root 'get-pip.py'
    Remove-Item -LiteralPath $getPip -Force -ErrorAction SilentlyContinue
    Download-WithProgress 'https://bootstrap.pypa.io/get-pip.py' $getPip 'Instalador do pip' 'bootstrap'
    & $pythonExe $getPip --no-warn-script-location | Out-Null
    if ($LASTEXITCODE -ne 0) {
      throw "get-pip falhou (codigo $LASTEXITCODE)."
    }
    Remove-Item -LiteralPath $getPip -Force -ErrorAction SilentlyContinue
  }
  Show-Ok 'Python 3.12'
  Show-Ok 'Instalador do pip'
  $installed['python'] = '3.12'

  # [2/5] FFmpeg essentials
  $stage = 'FFmpeg'
  Write-Host '[2/5] FFmpeg e FFprobe (Build Essentials)'
  $ffmpegDir = Join-Path $root 'ffmpeg'
  $ffmpegExe = Join-Path $ffmpegDir 'ffmpeg.exe'
  if (-not (Test-Path -LiteralPath $ffmpegExe)) {
    $zip = Join-Path $root 'ffmpeg.zip'
    # Remove restos de tentativas antigas (inclusive o .7z salvo com esse nome).
    Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
    Download-WithProgress 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' $zip 'FFmpeg' 'essentials'
    Remove-Item -LiteralPath $ffmpegDir -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $ffmpegDir | Out-Null
    try {
      Expand-Archive -Path $zip -DestinationPath $ffmpegDir -Force
    } catch {
      throw "não foi possível extrair o FFmpeg: $($_.Exception.Message)"
    }
    Remove-Item -LiteralPath $zip -Force -ErrorAction SilentlyContinue
    $bin = Get-ChildItem -LiteralPath $ffmpegDir -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
    if (-not $bin) {
      throw 'ffmpeg.exe não encontrado no pacote FFmpeg.'
    }
    Copy-Item -LiteralPath $bin.FullName -Destination $ffmpegExe -Force
    $probe = Get-ChildItem -LiteralPath $bin.DirectoryName -Filter 'ffprobe.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($probe) { Copy-Item -LiteralPath $probe.FullName -Destination (Join-Path $ffmpegDir 'ffprobe.exe') -Force }
  }
  if (-not (Test-Path -LiteralPath $ffmpegExe)) {
    throw 'ffmpeg.exe não ficou disponível após a instalação.'
  }
  Show-Ok 'FFmpeg'
  Show-Ok 'Python pronto'
  $installed['ffmpeg'] = 'essentials'

  # [3/5] yt-dlp
  $stage = 'yt-dlp'
  Write-Host '[3/5] yt-dlp (Leitura de Vídeos e Áudio do YouTube)'
  $toolsDir = Join-Path $root 'tools'
  New-Item -ItemType Directory -Force -Path $toolsDir | Out-Null
  $ytdlpExe = Join-Path $toolsDir 'yt-dlp.exe'
  if ((Test-Path -LiteralPath $ytdlpExe) -and ((Get-Item -LiteralPath $ytdlpExe).Length -eq 0)) {
    Remove-Item -LiteralPath $ytdlpExe -Force -ErrorAction SilentlyContinue
  }
  Download-WithProgress 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe' $ytdlpExe 'yt-dlp' 'latest'
  if (-not (Test-Path -LiteralPath $ytdlpExe)) {
    throw 'yt-dlp.exe não ficou disponível após o download.'
  }
  Show-Ok 'yt-dlp'
  $installed['yt-dlp'] = 'latest'

  # [4/5] Motor visual: Chromium do Electron ja embutido, sem baixar Node duplicado
  $stage = 'motor visual'
  Write-Host '[4/5] Motor Visual e Recursos de Síntese'
  Show-Bar 'Chromium/Canvas (Electron)' 'embutido' 1 1 0
  Show-Ok 'Motor visual pronto'
  $installed['visualEngine'] = 'electron'

  # [5/5] Validacao, limpeza e manifesto
  $stage = 'manifesto'
  Write-Host '[5/5] Validação e Limpeza de Arquivos Temporários'
  Get-ChildItem $root -Recurse -Include '*.zip', '*.7z', '*.tmp', '*.part' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
  $manifest = [ordered]@{
    version = 1
    installedAt = (Get-Date).ToUniversalTime().ToString('o')
    components = $installed
  }
  $manifestJson = ($manifest | ConvertTo-Json -Depth 4) + [Environment]::NewLine
  Write-Utf8NoBom $manifestPath $manifestJson
  Write-Host "`e[32m✓ Ambiente Vaktor pronto`e[0m"
  Start-Sleep -Seconds 2
} catch {
  $message = ($_.Exception.Message -replace '\s+', ' ').Trim()
  Write-Host "`nERRO no Vaktor Installer (${stage}): $message" -ForegroundColor Red
  exit 1
}
