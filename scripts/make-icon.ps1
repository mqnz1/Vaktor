param(
  [string]$Source = "logo.png",
  [string]$OutDir = "build"
)

Add-Type -AssemblyName System.Drawing

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$srcPath = (Resolve-Path $Source).Path
$src = [System.Drawing.Bitmap]::FromFile($srcPath)

# Copia de trabalho reduzida: rapida para achar a caixa do desenho.
$workSize = 512
$work = New-Object System.Drawing.Bitmap($workSize, $workSize, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$wg = [System.Drawing.Graphics]::FromImage($work)
$wg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$wg.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
$wg.DrawImage($src, 0, 0, $workSize, $workSize)
$wg.Dispose()

# Caixa dos pixels visiveis (alpha > 16) para recortar o logo.
$rect = New-Object System.Drawing.Rectangle(0, 0, $workSize, $workSize)
$data = $work.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$stride = $data.Stride
$bytes = New-Object byte[] ($stride * $workSize)
[System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
$work.UnlockBits($data)

$minX = $workSize; $minY = $workSize; $maxX = -1; $maxY = -1
for ($y = 0; $y -lt $workSize; $y++) {
  $row = $y * $stride
  for ($x = 0; $x -lt $workSize; $x++) {
    if ($bytes[$row + $x * 4 + 3] -gt 16) {
      if ($x -lt $minX) { $minX = $x }
      if ($x -gt $maxX) { $maxX = $x }
      if ($y -lt $minY) { $minY = $y }
      if ($y -gt $maxY) { $maxY = $y }
    }
  }
}
if ($maxX -lt 0) { $minX = 0; $minY = 0; $maxX = $workSize - 1; $maxY = $workSize - 1 }

$pad = [int]($workSize * 0.02)
$minX = [Math]::Max(0, $minX - $pad); $minY = [Math]::Max(0, $minY - $pad)
$maxX = [Math]::Min($workSize - 1, $maxX + $pad); $maxY = [Math]::Min($workSize - 1, $maxY + $pad)
$cropW = $maxX - $minX + 1
$cropH = $maxY - $minY + 1

# Recorta o logo (V) da copia de trabalho.
$logo = New-Object System.Drawing.Bitmap($cropW, $cropH, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$lg = [System.Drawing.Graphics]::FromImage($logo)
$lg.DrawImage(
  $work,
  (New-Object System.Drawing.Rectangle(0, 0, $cropW, $cropH)),
  (New-Object System.Drawing.Rectangle($minX, $minY, $cropW, $cropH)),
  [System.Drawing.GraphicsUnit]::Pixel
)
$lg.Dispose()
$work.Dispose()

# Recolore o V para um tom claro, preservando apenas o alpha (fundo transparente).
$logoRect = New-Object System.Drawing.Rectangle(0, 0, $cropW, $cropH)
$logoData = $logo.LockBits($logoRect, [System.Drawing.Imaging.ImageLockMode]::ReadWrite, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$logoStride = $logoData.Stride
$logoBytes = New-Object byte[] ($logoStride * $cropH)
[System.Runtime.InteropServices.Marshal]::Copy($logoData.Scan0, $logoBytes, 0, $logoBytes.Length)
for ($y = 0; $y -lt $cropH; $y++) {
  $row = $y * $logoStride
  for ($x = 0; $x -lt $cropW; $x++) {
    $i = $row + $x * 4
    if ($logoBytes[$i + 3] -gt 0) {
      $logoBytes[$i] = 237
      $logoBytes[$i + 1] = 237
      $logoBytes[$i + 2] = 235
    }
  }
}
[System.Runtime.InteropServices.Marshal]::Copy($logoBytes, 0, $logoData.Scan0, $logoBytes.Length)
$logo.UnlockBits($logoData)

$sizes = @(16, 24, 32, 48, 64, 128, 256)
$images = @()

foreach ($size in $sizes) {
  $bitmap = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
  $graphics.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $graphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $graphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $graphics.Clear([System.Drawing.Color]::Transparent)

  # Encaixa o V recortado no centro, sobre fundo transparente.
  $margin = [single]($size * 0.06)
  $availW = [single]($size - 2 * $margin)
  $availH = [single]($size - 2 * $margin)
  $scale = [Math]::Min($availW / $logo.Width, $availH / $logo.Height)
  $drawW = [single]($logo.Width * $scale)
  $drawH = [single]($logo.Height * $scale)
  $drawX = [single](($size - $drawW) / 2)
  $drawY = [single](($size - $drawH) / 2)
  $graphics.DrawImage($logo, $drawX, $drawY, $drawW, $drawH)

  $stream = New-Object System.IO.MemoryStream
  $bitmap.Save($stream, [System.Drawing.Imaging.ImageFormat]::Png)
  $images += , $stream.ToArray()

  if ($size -eq 256) {
    [System.IO.File]::WriteAllBytes((Join-Path $OutDir "icon.png"), $stream.ToArray())
  }

  $stream.Dispose()
  $graphics.Dispose()
  $bitmap.Dispose()
}

$logo.Dispose()
$src.Dispose()

$iconPath = Join-Path $OutDir "icon.ico"
$file = [System.IO.File]::Create($iconPath)
$writer = New-Object System.IO.BinaryWriter($file)
$writer.Write([UInt16]0)
$writer.Write([UInt16]1)
$writer.Write([UInt16]$sizes.Count)
$offset = 6 + 16 * $sizes.Count
for ($i = 0; $i -lt $sizes.Count; $i++) {
  $size = $sizes[$i]
  $dimension = if ($size -ge 256) { 0 } else { $size }
  $writer.Write([byte]$dimension)
  $writer.Write([byte]$dimension)
  $writer.Write([byte]0)
  $writer.Write([byte]0)
  $writer.Write([UInt16]1)
  $writer.Write([UInt16]32)
  $writer.Write([UInt32]$images[$i].Length)
  $writer.Write([UInt32]$offset)
  $offset += $images[$i].Length
}
foreach ($image in $images) {
  $writer.Write($image)
}
$writer.Flush()
$writer.Dispose()
$file.Dispose()

Write-Output "Icone transparente gerado em $iconPath (a partir de $Source)"
