param(
    [int64[]]$OwnProcessIds = @()
)

# 轻量前台窗口查询：只做 GetForegroundWindow / GetWindowRect / pid / 标题。
# 与 win-meta.ps1 的区别是跳过 UIAutomation 焦点探测和 CIM 进程祖先遍历，
# 用于「按下热键后、抢焦点之前」抢先取到目标窗口句柄。

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-JsonResult {
    param([Parameter(ValueFromPipeline = $true)]$Value)
    process {
        $json = $Value | ConvertTo-Json -Depth 6 -Compress
        Write-Output $json
    }
}

try {
    Add-Type -MemberDefinition @'
    [System.Runtime.InteropServices.StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();
    [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool IsIconic(IntPtr hWnd);
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextLength(IntPtr hWnd);
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
'@ -Name 'GamePetFgNativeMethods' -Namespace 'GamePetNative' -PassThru | Out-Null

    $hwnd = [GamePetNative.GamePetFgNativeMethods]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero) { throw 'No valid foreground window.' }

    $pidValue = [uint32]0
    [void][GamePetNative.GamePetFgNativeMethods]::GetWindowThreadProcessId($hwnd, [ref]$pidValue)
    $processId = [int64]$pidValue

    $windowRect = New-Object 'GamePetNative.GamePetFgNativeMethods+RECT'
    if (-not [GamePetNative.GamePetFgNativeMethods]::GetWindowRect($hwnd, [ref]$windowRect)) {
        throw 'GetWindowRect failed.'
    }
    $width = [int]$windowRect.Right - [int]$windowRect.Left
    $height = [int]$windowRect.Bottom - [int]$windowRect.Top
    if ($width -le 0 -or $height -le 0) { throw 'Foreground window has an empty rectangle.' }

    $titleLength = [GamePetNative.GamePetFgNativeMethods]::GetWindowTextLength($hwnd)
    $titleBuilder = New-Object System.Text.StringBuilder ($titleLength + 1)
    if ($titleLength -gt 0) {
        [void][GamePetNative.GamePetFgNativeMethods]::GetWindowText($hwnd, $titleBuilder, $titleBuilder.Capacity)
    }

    $processName = ''
    try { $processName = [string](Get-Process -Id $processId -ErrorAction Stop).ProcessName } catch { $processName = '' }

    $ownIds = @{}
    foreach ($id in $OwnProcessIds) { if ($id -gt 0) { $ownIds[[int64]$id] = $true } }
    $isOwnProcess = $ownIds.ContainsKey($processId) -or ($processId -eq $PID)

    [ordered]@{
        ok = $true
        hwnd = [int64]$hwnd
        pid = $processId
        processName = $processName
        title = [string]$titleBuilder.ToString()
        rect = [ordered]@{ x = [int]$windowRect.Left; y = [int]$windowRect.Top; width = $width; height = $height }
        minimized = [bool][GamePetNative.GamePetFgNativeMethods]::IsIconic($hwnd)
        isOwnProcess = [bool]$isOwnProcess
    } | Write-JsonResult
    exit 0
} catch {
    [ordered]@{
        ok = $false
        error = [ordered]@{ code = 'meta-unavailable'; message = $_.Exception.Message }
    } | Write-JsonResult
    exit 1
}
