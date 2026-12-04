#!/usr/bin/env python3
"""极轻量前台窗口查询：输出 JSON 到 stdout。

比 PowerShell 脚本快一个数量级（无 UIAutomation、无 CIM 祖先遍历），
用于「按下热键后、抢焦点之前」抢先拿到目标窗口句柄。

除了当前前台窗口，还会顺带报一个 `recent`：
Z 序里第一个属于别的进程的可见窗口，约等于「用户最近在看的那一个」。
为什么需要它：助理自己的窗口（设置页 / 小窗）一旦拿到焦点，
GetForegroundWindow 只会返回它自己，从此再也找不到用户真正想看的窗口——
表现就是「模型说看不到我的屏幕」，而且没有任何报错。
"""
from __future__ import annotations

import ctypes
import json
import sys
from ctypes import wintypes

EnumWindowsProc = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
# Z 序里混着各种看不见的小辅助窗口（1x1 的占位窗、通知区域图标等），
# 它们会被枚举到最前面，但显然不是「用户在看的那一个」。按最小尺寸过滤掉。
MIN_RECENT_WIDTH = 120
MIN_RECENT_HEIGHT = 80


def _describe(user32, hwnd, pid_value: int) -> dict:
    rect = wintypes.RECT()
    if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
        raise RuntimeError("GetWindowRect failed.")
    width = rect.right - rect.left
    height = rect.bottom - rect.top
    if width <= 0 or height <= 0:
        raise RuntimeError("Window has an empty rectangle.")
    length = user32.GetWindowTextLengthW(hwnd)
    buffer = ctypes.create_unicode_buffer(length + 1)
    if length > 0:
        user32.GetWindowTextW(hwnd, buffer, length + 1)
    return {
        "hwnd": int(hwnd),
        "pid": int(pid_value),
        "title": buffer.value,
        "rect": {"x": int(rect.left), "y": int(rect.top),
                 "width": int(width), "height": int(height)},
        "minimized": bool(user32.IsIconic(hwnd)),
    }


def _recent_external(user32, exclude_pids: set[int], foreground_hwnd: int):
    """Z 序里第一个属于别的进程的可见窗口。"""
    found: dict = {}

    @EnumWindowsProc
    def callback(hwnd, _lparam):
        try:
            if hwnd == foreground_hwnd:
                return True
            pid = wintypes.DWORD()
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
            if pid.value in exclude_pids:
                return True
            if not user32.IsWindowVisible(hwnd) or user32.IsIconic(hwnd):
                return True
            rect = wintypes.RECT()
            if not user32.GetWindowRect(hwnd, ctypes.byref(rect)):
                return True
            if (rect.right - rect.left) < MIN_RECENT_WIDTH or (rect.bottom - rect.top) < MIN_RECENT_HEIGHT:
                return True
            found.update(_describe(user32, hwnd, pid.value))
            return False  # 找到第一个就停（Z 序是从上到下的）
        except Exception:
            return True

    try:
        user32.EnumWindows(callback, 0)
    except Exception:
        return None
    return found or None


def query(exclude_pids: set[int]) -> dict:
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    hwnd = user32.GetForegroundWindow()
    if not hwnd:
        raise RuntimeError("No valid foreground window.")
    pid = wintypes.DWORD()
    user32.GetWindowThreadProcessId(hwnd, ctypes.byref(pid))
    info = _describe(user32, hwnd, pid.value)
    info["ok"] = True
    if pid.value not in exclude_pids:
        # 前台本来就不是助理自己的窗口：它就是用户正在看的那个。
        recent = {k: v for k, v in info.items() if k != "ok"}
    else:
        # 前台被助理自己占了（设置页 / 小窗抢到焦点）：
        # 往下找 Z 序里第一个还活着的外部窗口。
        recent = _recent_external(user32, exclude_pids, int(hwnd))
    if recent:
        info["recent"] = recent
    return info


def main() -> int:
    exclude: set[int] = set()
    for raw in sys.argv[1:]:
        try:
            value = int(raw)
        except ValueError:
            continue
        if value > 0:
            exclude.add(value)
    try:
        print(json.dumps(query(exclude), ensure_ascii=False, separators=(",", ":")))
        return 0
    except Exception as exc:
        print(json.dumps({"ok": False, "error": {"code": "meta-unavailable",
                                                 "message": str(exc)}}, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
