# Window capture helpers

Requires Windows 10/11 and the built-in Windows PowerShell 5.1. No Python is
required. Both `.ps1` files are ASCII and write one compact JSON object to
stdout. Diagnostics must not be written to stdout.

## win-meta.ps1

```powershell
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
  -File .\scripts\win-meta.ps1 -OwnProcessIds 1234
```

Optional arguments:

- `-OwnProcessIds <int64[]>`: Electron/main-process IDs used for reliable
  `isOwnProcess` detection. Pass the app PID from `capture.mjs`. If omitted, the
  script also checks ancestors for an Electron or game/copilot process name.
- `-NoInputProbe`: skip UI Automation. `inputDetectionAvailable` is false and
  `inputLikely` is null.

Successful output includes:

```text
ok, hwnd, pid, processName, title, rect{x,y,width,height}, minimized,
display{id,physicalWidth,physicalHeight,scaleFactor}, idleMs,
inputLikely, inputDetectionAvailable, isOwnProcess, focusControlType
```

`rect` and display dimensions are physical pixels. `scaleFactor` is the DPI
ratio (1.25 means 125%); it is null when DPI cannot be queried. `display.id` is
the Windows monitor device name, for example `\\.\DISPLAY1`.

`inputLikely` is true only when UI Automation reports an Edit or Document
focused control. It is false for other control types and null when the probe is
unavailable. Callers must not treat `inputDetectionAvailable=false` as proof
that the user is not typing. `idleMs=-1` means GetLastInputInfo failed.

Failure output:

```json
{"ok":false,"error":{"code":"meta-unavailable","message":"..."}}
```

Failure exits with code 1; success exits with code 0.

## win-capture.ps1

```powershell
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
  -File .\scripts\win-capture.ps1 -Hwnd 123456
```

Arguments:

- `-Hwnd <int64>`: required target top-level window handle.
- `-MaxDimension <int>`: longest output edge, default 1280, range 64..4096.
- `-Quality <int>`: JPEG quality, default 80, range 30..100.

The script sets per-monitor DPI awareness, captures with
`PrintWindow(hwnd, hdc, PW_RENDERFULLCONTENT)`, resizes only when needed, and
JPEG-encodes in memory. No screenshot file is written.

Success output:

```json
{"ok":true,"width":1280,"height":720,"mime":"image/jpeg","base64":"..."}
```

Failure output:

```json
{"ok":false,"width":0,"height":0,"mime":"image/jpeg","base64":"","error":{"code":"capture-unavailable","message":"..."}}
```

Failure exits with code 1; success exits with code 0. Invalid/missing handles,
minimized windows, empty rectangles, excessive dimensions, PrintWindow errors,
and JPEG errors are structural failures. A legal dark or black frame is not
rejected by pixel analysis.

The caller must re-read foreground metadata after capture and again before
sending to the model. Discard the image if HWND, rectangle, or minimized state
changed. This helper intentionally does not decide which processes are allowed.

## Temporary files and verification

Both scripts set the process TEMP/TMP variables to
`%LOCALAPPDATA%\GamePetCopilot\tmp` before Add-Type. This avoids non-ASCII user
TEMP paths. Screenshots remain in memory.

Syntax and ASCII checks:

```powershell
$files = Get-ChildItem .\scripts\win-*.ps1
foreach ($file in $files) {
    $tokens = $null; $errors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile(
        $file.FullName, [ref]$tokens, [ref]$errors)
    if ($errors.Count) { throw ($errors | Out-String) }
    if ([IO.File]::ReadAllBytes($file.FullName) |
        Where-Object { $_ -gt 127 }) { throw "$file is not ASCII" }
}
```
