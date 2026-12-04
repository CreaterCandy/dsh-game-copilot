param(
    [int64[]]$OwnProcessIds = @(),
    [switch]$NoInputProbe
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

function Get-ParentProcessId {
    param([int]$ProcessId)
    $query = 'SELECT ParentProcessId FROM Win32_Process WHERE ProcessId = ' + $ProcessId
    $item = Get-CimInstance -Query $query -ErrorAction Stop
    if ($null -eq $item) { return 0 }
    return [int]$item.ParentProcessId
}

function Get-LastInputTick {
    # Add-Type -PassThru 在「MemberDefinition 里同时有 struct 和方法」时会返回类型数组，
    # 把数组当类用 $type::GetLastInputInfo 调用会抛「System.Object[] 不包含该方法」，
    # 旧代码在调用处 catch{} 后把 idleMs 归 0 —— 自动发言的空闲门禁于是永远过不去。
    # 直接用完整类型名调用静态方法；并防止同会话 dot-source 重复注册类型。
    if (-not ('GamePetNative.GamePetLastInputInfo' -as [type])) {
        Add-Type -MemberDefinition @'
[System.Runtime.InteropServices.StructLayout(LayoutKind.Sequential)]
public struct LASTINPUTINFO {
    public uint cbSize;
    public uint dwTime;
}
[System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
[return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
public static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);
'@ -Name 'GamePetLastInputInfo' -Namespace 'GamePetNative'
    }
    $info = New-Object 'GamePetNative.GamePetLastInputInfo+LASTINPUTINFO'
    $info.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($info)
    if (-not [GamePetNative.GamePetLastInputInfo]::GetLastInputInfo([ref]$info)) {
        throw 'GetLastInputInfo failed.'
    }
    return [uint32]$info.dwTime
}

function Get-FocusControlType {
    Add-Type -AssemblyName UIAutomationClient -ErrorAction Stop
    Add-Type -AssemblyName UIAutomationTypes -ErrorAction Stop
    $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($null -eq $focused) { return '' }
    return [string]$focused.Current.ControlType.ProgrammaticName
}

try {
    $localAppData = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    if ([string]::IsNullOrWhiteSpace($localAppData)) { throw 'LocalApplicationData is unavailable.' }
    $tmp = Join-Path $localAppData 'GamePetCopilot\tmp'
    [IO.Directory]::CreateDirectory($tmp) | Out-Null
    $env:TEMP = $tmp
    $env:TMP = $tmp

    Add-Type -MemberDefinition @'
    [System.Runtime.InteropServices.StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
    [System.Runtime.InteropServices.StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct MONITORINFOEX {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }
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
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern bool IsWindow(IntPtr hWnd);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint dwFlags);
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = CharSet.Unicode)]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool GetMonitorInfo(IntPtr hMonitor, ref MONITORINFOEX lpmi);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern int GetWindowTextLength(IntPtr hWnd);
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);
    [System.Runtime.InteropServices.DllImport("shcore.dll")]
    public static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
    public static extern bool SetProcessDPIAware();
'@ -Name 'GamePetMetaNativeMethods' -Namespace 'GamePetNative' -PassThru | Out-Null

    try {
        [void][GamePetNative.GamePetMetaNativeMethods]::SetProcessDpiAwarenessContext([IntPtr]::new(-4))
    } catch {
        [void][GamePetNative.GamePetMetaNativeMethods]::SetProcessDPIAware()
    }

    $hwnd = [GamePetNative.GamePetMetaNativeMethods]::GetForegroundWindow()
    if ($hwnd -eq [IntPtr]::Zero -or -not [GamePetNative.GamePetMetaNativeMethods]::IsWindow($hwnd)) {
        throw 'No valid foreground window.'
    }

    $pidValue = [uint32]0
    [void][GamePetNative.GamePetMetaNativeMethods]::GetWindowThreadProcessId($hwnd, [ref]$pidValue)
    $processId = [int64]$pidValue
    $processName = ''
    $process = $null
    try {
        $process = Get-Process -Id $processId -ErrorAction Stop
        $processName = [string]$process.ProcessName
    } catch {
        $processName = ''
    }

    $windowRect = New-Object 'GamePetNative.GamePetMetaNativeMethods+RECT'
    if (-not [GamePetNative.GamePetMetaNativeMethods]::GetWindowRect($hwnd, [ref]$windowRect)) {
        throw 'GetWindowRect failed.'
    }
    $width = [int]$windowRect.Right - [int]$windowRect.Left
    $height = [int]$windowRect.Bottom - [int]$windowRect.Top
    if ($width -le 0 -or $height -le 0) { throw 'Foreground window has an empty rectangle.' }

    $titleLength = [GamePetNative.GamePetMetaNativeMethods]::GetWindowTextLength($hwnd)
    $titleBuilder = New-Object System.Text.StringBuilder ($titleLength + 1)
    if ($titleLength -gt 0) {
        [void][GamePetNative.GamePetMetaNativeMethods]::GetWindowText($hwnd, $titleBuilder, $titleBuilder.Capacity)
    }
    $title = [string]$titleBuilder.ToString()

    $monitor = [GamePetNative.GamePetMetaNativeMethods]::MonitorFromWindow($hwnd, 2)
    $monitorInfo = New-Object 'GamePetNative.GamePetMetaNativeMethods+MONITORINFOEX'
    $monitorInfo.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($monitorInfo)
    if ($monitor -eq [IntPtr]::Zero -or -not [GamePetNative.GamePetMetaNativeMethods]::GetMonitorInfo($monitor, [ref]$monitorInfo)) {
        throw 'Monitor query failed.'
    }

    # DESKTOPHORZRES / DESKTOPVERTRES are physical pixels; HORZRES / VERTRES are DIP-scaled.
    $physicalWidth = [int]$monitorInfo.rcMonitor.Right - [int]$monitorInfo.rcMonitor.Left
    $physicalHeight = [int]$monitorInfo.rcMonitor.Bottom - [int]$monitorInfo.rcMonitor.Top
    $displayId = [string]$monitorInfo.szDevice
    $scaleFactor = $null
    $dpiX = [uint32]0
    $dpiY = [uint32]0
    try {
        $hr = [GamePetNative.GamePetMetaNativeMethods]::GetDpiForMonitor($monitor, 0, [ref]$dpiX, [ref]$dpiY)
        if ($hr -eq 0 -and $dpiX -gt 0) {
            $scaleFactor = [Math]::Round(([double]$dpiX / 96.0), 4)
        }
    } catch {
        # GetDpiForMonitor is unavailable on older Windows; resolution remains valid.
    }

    # 失败必须留 -1 让上层报「检测不可用」。旧代码把失败归 0，
    # 上层只会显示「系统空闲时间不足」——看起来像用户一直在操作，
    # 实际是 P/Invoke 编译/调用失败，自动发言永远不触发且没人知道为什么。
    $idleMs = -1
    try { $idleMs = [int64][Environment]::TickCount - [int64](Get-LastInputTick) } catch { }

    $ownIds = @{}
    foreach ($id in $OwnProcessIds) { if ($id -gt 0) { $ownIds[[int64]$id] = $true } }
    $isOwnProcess = $ownIds.ContainsKey($processId)
    if (-not $isOwnProcess -and $processId -ne $PID) {
        try {
            $cursor = $processId
            $seen = @{}
            for ($depth = 0; $depth -lt 12 -and $cursor -gt 0; $depth++) {
                if ($seen.ContainsKey($cursor)) { break }
                $seen[$cursor] = $true
                $ancestorId = [int64](Get-ParentProcessId -ProcessId ([int]$cursor))
                if ($ancestorId -le 0) { break }
                if ($ownIds.ContainsKey($ancestorId)) { $isOwnProcess = $true; break }
                $ancestor = Get-Process -Id ([int]$ancestorId) -ErrorAction Stop
                $ancestorName = ([string]$ancestor.ProcessName).ToLowerInvariant()
                if ($ancestorName -eq 'electron' -or
                    ($ancestorName -match 'game' -and $ancestorName -match '(pet|copilot)')) {
                    $isOwnProcess = $true
                    break
                }
                $cursor = $ancestorId
            }
        } catch {
            # Process ancestry is best-effort; callers can pass -OwnProcessIds explicitly.
        }
    }

    $inputDetectionAvailable = $false
    $focusControlType = ''
    $inputLikely = $null
    if (-not $NoInputProbe) {
        try {
            $focusControlType = Get-FocusControlType
            $inputDetectionAvailable = $true
            $inputLikely = ($focusControlType -eq 'ControlType.Edit' -or $focusControlType -eq 'ControlType.Document')
        } catch {
            $inputDetectionAvailable = $false
            $inputLikely = $null
        }
    }

    [ordered]@{
        ok = $true
        hwnd = [int64]$hwnd
        pid = $processId
        processName = $processName
        title = $title
        rect = [ordered]@{ x = [int]$windowRect.Left; y = [int]$windowRect.Top; width = $width; height = $height }
        minimized = [bool][GamePetNative.GamePetMetaNativeMethods]::IsIconic($hwnd)
        display = [ordered]@{
            id = $displayId
            physicalWidth = $physicalWidth
            physicalHeight = $physicalHeight
            scaleFactor = $scaleFactor
        }
        idleMs = $idleMs
        idleAvailable = ($idleMs -ge 0)
        inputLikely = $inputLikely
        inputDetectionAvailable = $inputDetectionAvailable
        isOwnProcess = [bool]$isOwnProcess
        focusControlType = $focusControlType
    } | Write-JsonResult
    exit 0
} catch {
    [ordered]@{
        ok = $false
        error = [ordered]@{ code = 'meta-unavailable'; message = $_.Exception.Message }
    } | Write-JsonResult
    exit 1
}
