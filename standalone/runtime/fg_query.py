#!/usr/bin/env python3
"""极轻量前台窗口查询：输出 JSON 到 stdout。

比 PowerShell 脚本快一个数量级（无 UIAutomation、无 CIM 祖先遍历），
用于「按下热键后、抢焦点之前」抢先拿到目标窗口句柄。
"""
from __future__ import annotations

import ctypes
import json
import sys
from ctypes import wintypes


def query() -> dict:
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    hwnd = user32.GetForegroundWindow()
    if not hwnd:
        raise RuntimeError("No valid foreground window.")
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    rect = wintypes.RECT()
    if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
        raise RuntimeError("GetWindowRect failed.")
    width = rect.right - rect.left
    height = rect.bottom - rect.top
    if width <= 0 or height <= 0:
        raise RuntimeError("Foreground window has an empty rectangle.")
    length = user32.GetWindowTextLengthW(hwnd)
    buffer = ctypes.create_unicode_buffer(length + 1)
    if length > 0:
        user32.GetWindowTextW(hwnd, buffer, length + 1)
    return {
        "ok": True,
        "hwnd": int(hwnd),
        "pid": int(pid.value),
        "title": buffer.value,
        "rect": {"x": int(rect.left), "y": int(rect.top),
                 "width": int(width), "height": int(height)},
        "minimized": bool(user32.IsIconic(hwnd)),
    }


def main() -> int:
    try:
        print(json.dumps(query(), ensure_ascii=False, separators=(",", ":")))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": {"code": "meta-unavailable",
                                                 "message": str(exc)}}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
