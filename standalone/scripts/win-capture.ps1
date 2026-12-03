param(
    $Hwnd,
    [ValidateRange(64, 4096)]
    [int]$MaxDimension = 1280,
    [ValidateRange(30, 100)]
    [int]$Quality = 80
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-JsonResult {
    param(
        [Parameter(ValueFromPipeline = $true)]$Value
    )
    process {
        $json = $Value | ConvertTo-Json -Depth 6 -Compress
        Write-Output $json
    }
}

$bitmap = $null
$scaledBitmap = $null
$graphics = $null
$memory = $null

try {
    $targetHandle = [int64]0
    if (-not [int64]::TryParse([string]$Hwnd, [Globalization.NumberStyles]::Integer,
            [Globalization.CultureInfo]::InvariantCulture, [ref]$targetHandle)) {
        throw 'Hwnd is invalid.'
    }
    if ($targetHandle -le 0) { throw 'Hwnd is invalid.' }
    $localAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    if ([string]::IsNullOrWhiteSpace($localAppData)) { throw 'LocalApplicationData is unavailable.' }
    $tmp = Join-Path $localAppData 'GamePetCopilot\tmp'
    [IO.Directory]::CreateDirectory($tmp) | Out-Null
    $env:TEMP = $tmp
    $env:TMP = $tmp

    Add-Type -AssemblyName System.Drawing -ErrorAction Stop
    Add-Type -MemberDefinition @'
    [System.Runtime.InteropServices.StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool IsIconic(IntPtr hWnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool IsWindow(IntPtr hWnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool SetProcessDPIAware();
'@ -Name 'GamePetCaptureNativeMethods' -Namespace 'GamePetNative' -PassThru | Out-Null

    try {
        [void][GamePetNative.GamePetCaptureNativeMethods]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
    } catch {
        [void][GamePetNative.GamePetCaptureNativeMethods]::SetProcessDPIAware()
    }

    $target = [IntPtr]::new($targetHandle)
    if (-not [GamePetNative.GamePetCaptureNativeMethods]::IsWindow($target)) {
        throw 'The requested window does not exist.'
    }
    if ([GamePetNative.GamePetCaptureNativeMethods]::IsIconic($target)) {
        throw 'The requested window is minimized.'
    }

    $windowRect = New-Object 'GamePetNative.GamePetCaptureNativeMethods+RECT'
    if (-not [GamePetNative.GamePetCaptureNativeMethods]::GetWindowRect($target, [ref]$windowRect)) {
        throw 'GetWindowRect failed.'
    }
    $sourceWidth = [int]$windowRect.Right - [int]$windowRect.Left
    $sourceHeight = [int]$windowRect.Bottom - [int]$windowRect.Top
    if ($sourceWidth -le 0 -or $sourceHeight -le 0) {
        throw 'The requested window has an empty rectangle.'
    }
    if ([int64]$sourceWidth * [int64]$sourceHeight -gt 100000000) {
        throw 'The requested window is too large to capture safely.'
    }

    $bitmap = New-Object System.Drawing.Bitmap($sourceWidth, $sourceHeight, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $graphics = [System.Drawing.Graphics]::FromImage($bitmap)
    $graphics.Clear([System.Drawing.Color]::Black)
    $hdc = $graphics.GetHdc()
    try {
        # PW_RENDERFULLCONTENT requests content rendered by DirectComposition as well.
        $printed = [GamePetNative.GamePetCaptureNativeMethods]::PrintWindow($target, $hdc, [uint32]2)
    } finally {
        $graphics.ReleaseHdc($hdc)
    }
    if (-not $printed) {
        throw ('PrintWindow failed with Win32 error ' + [Runtime.InteropServices.Marshal]::GetLastWin32Error() + '.')
    }

    $scale = [Math]::Min(1.0, ([double]$MaxDimension / [Math]::Max($sourceWidth, $sourceHeight)))
    $outputWidth = [Math]::Max(1, [int][Math]::Floor($sourceWidth * $scale))
    $outputHeight = [Math]::Max(1, [int][Math]::Floor($sourceHeight * $scale))
    if ($outputWidth -eq $sourceWidth -and $outputHeight -eq $sourceHeight) {
        $scaledBitmap = $bitmap
    } else {
        $scaledBitmap = New-Object System.Drawing.Bitmap($outputWidth, $outputHeight, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
        $resizeGraphics = [System.Drawing.Graphics]::FromImage($scaledBitmap)
        try {
            $resizeGraphics.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
            $resizeGraphics.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
            $resizeGraphics.DrawImage($bitmap, 0, 0, $outputWidth, $outputHeight)
        } finally {
            $resizeGraphics.Dispose()
        }
    }

    $memory = New-Object System.IO.MemoryStream
    $encoderCode = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' } | Select-Object -First 1
    if ($null -eq $encoderCode) { throw 'JPEG encoder is unavailable.' }
    $encoderParameters = New-Object System.Drawing.Imaging.EncoderParameters(1)
    $encoderParameters.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, [int64]$Quality)
    $scaledBitmap.Save($memory, $encoderCode, $encoderParameters)
    $base64 = [Convert]::ToBase64String($memory.ToArray())
    if ([string]::IsNullOrEmpty($base64)) { throw 'Capture produced an empty JPEG.' }

    [ordered]@{
        ok = $true
        width = $outputWidth
        height = $outputHeight
        mime = 'image/jpeg'
        base64 = $base64
    } | Write-JsonResult
    exit 0
} catch {
    [ordered]@{
        ok = $false
        width = 0
        height = 0
        mime = 'image/jpeg'
        base64 = ''
        error = [ordered]@{ code = 'capture-unavailable'; message = $_.Exception.Message }
    } | Write-JsonResult
    exit 1
} finally {
    if ($null -ne $memory) { $memory.Dispose() }
    if ($null -ne $graphics) { $graphics.Dispose() }
    if ($null -ne $scaledBitmap -and -not [object]::ReferenceEquals($scaledBitmap, $bitmap)) { $scaledBitmap.Dispose() }
    if ($null -ne $bitmap) { $bitmap.Dispose() }
}
