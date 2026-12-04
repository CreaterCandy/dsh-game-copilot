#!/usr/bin/env python3
"""自动化测试用的 CapsLock 注入与状态查询。

用法：
  python caps_input.py state   打印 0（关）/ 1（开）
  python caps_input.py tap     注入一次「按下+释放」（约 60ms）
  python caps_input.py hold    按住 600ms 再释放

为什么要这个工具：
独立版的 CapsLock 钩子用 SendInput 回放一次「按下+释放」，
让系统正常切换大小写。这个脚本用同一套结构体做一次独立注入，
用来验证「注入确实会让系统切换大写锁定」——
也就是说：钩子的状态机（单测保证）＋ 注入确实有效（本工具保证）
＝ 真实点按一定会切换大小写。
"""
import ctypes
import sys
import time
from ctypes import wintypes

VK_CAPITAL = 0x14
KEYEVENTF_KEYUP = 0x0002
INPUT_KEYBOARD = 1


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [("wVk", wintypes.WORD), ("wScan", wintypes.WORD),
                ("dwFlags", wintypes.DWORD), ("time", wintypes.DWORD),
                ("dwExtraInfo", ctypes.c_size_t)]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG),
                ("mouseData", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("dwExtraInfo", ctypes.c_size_t)]


class HARDWAREINPUT(ctypes.Structure):
    _fields_ = [("uMsg", wintypes.DWORD), ("wParamL", wintypes.WORD),
                ("wParamH", wintypes.WORD)]


class _INPUTUNION(ctypes.Union):
    _fields_ = [("ki", KEYBDINPUT), ("mi", MOUSEINPUT), ("hi", HARDWAREINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("u", _INPUTUNION)]


def _key(flags: int) -> INPUT:
    event = INPUT()
    event.type = INPUT_KEYBOARD
    event.u.ki.wVk = VK_CAPITAL
    event.u.ki.dwFlags = flags
    return event


def main() -> int:
    action = sys.argv[1] if len(sys.argv) > 1 else "state"
    user32 = ctypes.WinDLL("user32", use_last_error=True)
    user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
    user32.SendInput.restype = wintypes.UINT
    size = ctypes.sizeof(INPUT)
    if action == "state":
        print(int(user32.GetKeyState(VK_CAPITAL)) & 1)
        return 0
    if action == "tap":
        down = (INPUT * 1)(_key(0))
        sent_down = user32.SendInput(1, down, size)
        time.sleep(0.06)
        up = (INPUT * 1)(_key(KEYEVENTF_KEYUP))
        sent_up = user32.SendInput(1, up, size)
        print(f"tap sent={sent_down},{sent_up} size={size}")
        return 0
    if action == "hold":
        down = (INPUT * 1)(_key(0))
        sent_down = user32.SendInput(1, down, size)
        time.sleep(0.6)
        up = (INPUT * 1)(_key(KEYEVENTF_KEYUP))
        sent_up = user32.SendInput(1, up, size)
        print(f"hold sent={sent_down},{sent_up} size={size}")
        return 0
    print("用法：state | tap | hold", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
