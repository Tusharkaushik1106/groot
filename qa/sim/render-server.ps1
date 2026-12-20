# Groot QA sandbox: renders mock screenshots OFFSCREEN (System.Drawing bitmaps, no window, no capture).
# Long-lived: reads one JSON job per stdin line, writes "ok <out>" or "err <message>" per line.
# Job: { out, srcW, srcH, outW, outH, quality, bg, items: [ {k, x,y,w,h, text, color} ] }
# Drawing code follows eval/lib/render.ps1 (same item kinds) so eval and QA images look alike.
Add-Type -AssemblyName System.Drawing
$enc = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }
[Console]::Out.WriteLine('ready')
[Console]::Out.Flush()
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  try {
    $j = $line | ConvertFrom-Json
    $bmp = New-Object System.Drawing.Bitmap ([int]$j.outW), ([int]$j.outH)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = 'AntiAlias'
    $g.TextRenderingHint = 'ClearTypeGridFit'
    $s = [double]$j.outW / [double]$j.srcW
    $g.Clear([System.Drawing.ColorTranslator]::FromHtml($j.bg))
    foreach ($it in $j.items) {
      $x = [float]($it.x * $s); $y = [float]($it.y * $s); $w = [float]([Math]::Max(1, $it.w * $s)); $h = [float]([Math]::Max(1, $it.h * $s))
      $col = if ($it.color) { [System.Drawing.ColorTranslator]::FromHtml($it.color) } else { $null }
      $fs = [float][Math]::Max(6, [Math]::Min(11, $h * 0.55))
      $font = New-Object System.Drawing.Font 'Segoe UI', $fs
      $txt = [string]$it.text
      $sf = New-Object System.Drawing.StringFormat
      $sf.Trimming = 'EllipsisCharacter'; $sf.FormatFlags = 'NoWrap'; $sf.LineAlignment = 'Center'
      $rect = New-Object System.Drawing.RectangleF $x, $y, $w, $h
      switch ($it.k) {
        'win' { $b = if ($col) { New-Object System.Drawing.SolidBrush $col } else { [System.Drawing.Brushes]::WhiteSmoke }; $g.FillRectangle($b, $rect); $g.DrawRectangle([System.Drawing.Pens]::Gray, $x, $y, $w, $h) }
        'title' { $g.FillRectangle([System.Drawing.Brushes]::Gainsboro, $rect); $g.DrawString($txt, $font, [System.Drawing.Brushes]::Black, $rect, $sf) }
        'button' { $b = if ($col) { New-Object System.Drawing.SolidBrush $col } else { [System.Drawing.Brushes]::LightGray }; $g.FillRectangle($b, $rect); $g.DrawRectangle([System.Drawing.Pens]::DimGray, $x, $y, $w, $h); $sf.Alignment = 'Center'; $fg = if ($col) { [System.Drawing.Brushes]::White } else { [System.Drawing.Brushes]::Black }; $g.DrawString($txt, $font, $fg, $rect, $sf) }
        'edit' { $g.FillRectangle([System.Drawing.Brushes]::White, $rect); $g.DrawRectangle([System.Drawing.Pens]::Gray, $x, $y, $w, $h); $b = if ($it.color) { [System.Drawing.Brushes]::DarkGray } else { [System.Drawing.Brushes]::Black }; $g.DrawString($txt, $font, $b, $rect, $sf) }
        'doc' { $g.FillRectangle([System.Drawing.Brushes]::White, $rect); $sf2 = New-Object System.Drawing.StringFormat; $g.DrawString($txt, $font, [System.Drawing.Brushes]::Black, $rect, $sf2) }
        'text' { $b = if ($col) { New-Object System.Drawing.SolidBrush $col } else { [System.Drawing.Brushes]::Black }; $sf.FormatFlags = 0; $g.DrawString($txt, $font, $b, $rect, $sf) }
        'link' { $f2 = New-Object System.Drawing.Font 'Segoe UI', $fs, ([System.Drawing.FontStyle]::Underline); $g.DrawString($txt, $f2, [System.Drawing.Brushes]::Blue, $rect, $sf) }
        'check' { $g.DrawRectangle([System.Drawing.Pens]::Black, $x, $y + $h * 0.25, $h * 0.5, $h * 0.5); if ($it.color) { $g.FillRectangle([System.Drawing.Brushes]::RoyalBlue, $x, $y + $h * 0.25, $h * 0.5, $h * 0.5) }; $r2 = New-Object System.Drawing.RectangleF ($x + $h * 0.7), $y, ($w - $h * 0.7), $h; $g.DrawString($txt, $font, [System.Drawing.Brushes]::Black, $r2, $sf) }
        'tab' { $b = if ($col) { New-Object System.Drawing.SolidBrush $col } else { [System.Drawing.Brushes]::Gainsboro }; $g.FillRectangle($b, $rect); $g.DrawString($txt, $font, [System.Drawing.Brushes]::Black, $rect, $sf) }
        'item' { $g.DrawString($txt, $font, [System.Drawing.Brushes]::Black, $rect, $sf) }
        'canvas' { $b = if ($col) { New-Object System.Drawing.SolidBrush $col } else { [System.Drawing.Brushes]::Black }; $g.FillRectangle($b, $rect) }
        'blob' { $b = New-Object System.Drawing.SolidBrush $col; $g.FillEllipse($b, $rect); if ($txt) { $sf.Alignment = 'Center'; $g.DrawString($txt, (New-Object System.Drawing.Font 'Segoe UI', ([float]($h * 0.3)), ([System.Drawing.FontStyle]::Bold)), [System.Drawing.Brushes]::White, $rect, $sf) } }
        'mono' { $b = if ($col) { New-Object System.Drawing.SolidBrush $col } else { [System.Drawing.Brushes]::Gainsboro }; $mf = New-Object System.Drawing.Font 'Consolas', $fs; $sf.FormatFlags = 0; $g.DrawString($txt, $mf, $b, $rect, $sf) }
      }
    }
    $ep = New-Object System.Drawing.Imaging.EncoderParameters 1
    $ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter ([System.Drawing.Imaging.Encoder]::Quality), ([long]$j.quality)
    $bmp.Save($j.out, $enc, $ep)
    $g.Dispose(); $bmp.Dispose()
    [Console]::Out.WriteLine('ok ' + $j.out)
  } catch {
    [Console]::Out.WriteLine('err ' + ($_.Exception.Message -replace "`r?`n", ' '))
  }
  [Console]::Out.Flush()
}
