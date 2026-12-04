#!/usr/bin/env python3
"""独立版 CapsLock 低级键盘钩子；stdout 仅用于 JSONL 协议。"""
from __future__ import annotations

import ctypes
import json
import os
import sys
import threading
import time
import traceback
from ctypes import wintypes

MAX_LINE = 8 * 1024 * 1024
WH_KEYBOARD_LL = 13
WM_KEYDOWN = 0x0100
WM_KEYUP = 0x0101
WM_SYSKEYDOWN = 0x0104
WM_SYSKEYUP = 0x0105
HC_ACTION = 0
VK_CAPITAL = 0x14
CAPS_HOLD_SEC = 0.30
# 按下之后超过这个秒数还没等到 up，说明上一轮的按键尾巴被别的软件吃掉了。
# 不复位的话 _caps_down 会一直为 True，之后每次 CapsLock 都被当成「自动重复」吞掉。
CAPS_STALE_SEC = 1.5
DOWN_MESSAGES = {WM_KEYDOWN, WM_SYSKEYDOWN}
UP_MESSAGES = {WM_KEYUP, WM_SYSKEYUP}
# KBDLLHOOKSTRUCT.flags：注入事件（我们自己回放出来的）会带这个标志。
# 钩子必须放行它们，否则回放进去的按键会被同一个钩子再吞一次，等于没按。
LLKHF_INJECTED = 0x10


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def log(event: str, **fields) -> None:
    try:
        print(json.dumps({"ts": now_ms(), "level": "error" if "error" in fields else "info",
                          "module": "system_helper", "event": event, **fields},
                         ensure_ascii=False), file=sys.stderr, flush=True)
    except Exception:
        pass


class JsonlWriter:
    def __init__(self) -> None:
        self._lock = threading.Lock()

    def send(self, message: dict) -> None:
        raw = json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(raw) > MAX_LINE:
            raise ValueError("协议消息超过 8MB")
        with self._lock:
            if sys.stdout is None:
                return
            sys.stdout.buffer.write(raw + b"\n")
            sys.stdout.buffer.flush()


class ParentMonitor:
    """通过 Windows 句柄等待父进程，不轮询 PID（避免 PID 复用）。"""

    def __init__(self, parent_pid: int) -> None:
        self.closed = threading.Event()
        self.on_close = None
        self._thread = None
        self._handle = None
        if os.name != "nt" or not parent_pid:
            return
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel32.OpenProcess.restype = wintypes.HANDLE
        kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel32.WaitForSingleObject.restype = wintypes.DWORD
        kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel32.OpenProcess(0x00100000, False, int(parent_pid))  # SYNCHRONIZE
        if handle:
            self._handle = handle
            self._kernel32 = kernel32
            self._thread = threading.Thread(target=self._wait, name="parent-monitor", daemon=True)
            self._thread.start()
        else:
            log("parent_monitor_unavailable", parentPid=parent_pid,
                error=ctypes.get_last_error())

    def _wait(self) -> None:
        try:
            while not self.closed.is_set():
                # 父进程退出才唤醒；INFINITE 阻塞不消耗 CPU。
                status = self._kernel32.WaitForSingleObject(self._handle, 0xFFFFFFFF)
                if status != 0x102:  # WAIT_TIMEOUT（当前不会发生）
                    self.closed.set()
                    if self.on_close is not None:
                        self.on_close()
                    return
        finally:
            if self._handle:
                self._kernel32.CloseHandle(self._handle)
                self._handle = None


class CapsLockHook:
    def __init__(self, writer: JsonlWriter, parent: ParentMonitor) -> None:
        self.writer = writer
        self.parent = parent
        self.shutdown = threading.Event()
        self._state_lock = threading.RLock()
        self._caps_down = False
        self._caps_down_at = 0.0
        self._suppressed = False  # 协议兼容字段；新版不再吞修饰键。
        self._ptt_active = False
        self._caps_timer = None
        self._caps_down_message = None
        self._caps_down_data = None
        self._event_seq = 0
        self._hook = None
        self._user32 = None
        self._kernel32 = None
        self._callback = None
        self._unavailable_reported = False
        self.installed = threading.Event()

    def _event(self, event_type: str, **payload) -> None:
        with self._state_lock:
            self._event_seq += 1
            event_id = f"ptt-{self._event_seq}"
            self.writer.send({"id": f"evt-{event_id}", "type": event_type, "ts": now_ms(),
                              "payload": {"eventId": event_id, "monotonicNs": time.monotonic_ns(),
                                          **payload}})

    def _caps_hold_elapsed(self) -> None:
        with self._state_lock:
            if not self._caps_down or self._ptt_active or self.shutdown.is_set():
                return
            self._ptt_active = True
            self._event("ptt.down")

    def _reset_caps(self) -> None:
        """把一次 CapsLock 按键的跟踪状态清干净。"""
        timer = self._caps_timer
        self._caps_timer = None
        if timer:
            timer.cancel()
        self._caps_down = False
        self._caps_down_at = 0.0
        self._caps_down_message = None
        self._caps_down_data = None

    def _handle_caps(self, message: int, data: "KBDLLHOOKSTRUCT") -> str:
        """CapsLock 短按回放为正常切换，长按转为 PTT。"""
        is_down = message in DOWN_MESSAGES
        with self._state_lock:
            if is_down:
                if self._caps_down:
                    # 正常的自动重复：吞掉，不触发第二次。
                    # 但有一种情况是上一轮的 up 被别的软件吃掉了——
                    # _caps_down 会一直为 True，之后每次 CapsLock 都被当成重复吞掉，
                    # 表现就是「大写锁定改不回来，按键完全没用」。
                    # 判据：已经过去很久（远超自动重复间隔）而且 PTT 没在跑。
                    if (not self._ptt_active
                            and (time.monotonic() - self._caps_down_at) > CAPS_STALE_SEC):
                        self._reset_caps()
                    else:
                        return "swallow"
                self._caps_down = True
                self._caps_down_at = time.monotonic()
                self._ptt_active = False
                self._caps_down_message = message
                self._caps_down_data = (data.vkCode, data.scanCode, data.flags,
                                        data.time, data.dwExtraInfo)
                self._caps_timer = threading.Timer(CAPS_HOLD_SEC, self._caps_hold_elapsed)
                self._caps_timer.daemon = True
                self._caps_timer.start()
                return "swallow"

            if not self._caps_down:
                return "pass"  # 没跟踪到 down（例如钩子刚启动）时不影响系统。
            timer = self._caps_timer
            self._caps_timer = None
            if timer:
                timer.cancel()
            self._caps_down = False
            self._caps_down_at = 0.0
            if self._ptt_active:
                self._ptt_active = False
                self._event("ptt.up", reason="caps_up")
                return "swallow"
            return "replay"  # 短按：回放一次，系统正常切换大小写。

    def _inject_caps_tap(self) -> bool:
        """用 SendInput 注入一次完整的 CapsLock「按下+释放」。

        注入出来的事件会再经过我们自己的低级钩子，
        所以钩子里必须放行带 LLKHF_INJECTED 标志的事件，
        否则回放进去的按键会被同一个钩子再吞一次，等于没按。
        """
        user32 = self._user32
        if user32 is None:
            return False
        try:
            # 签名只在能设置的地方设置一次；测试替身不支持时跳过。
            try:
                user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
                user32.SendInput.restype = wintypes.UINT
            except AttributeError:
                pass
            events = (INPUT * 2)()
            events[0].type = INPUT_KEYBOARD
            events[0].u.ki.wVk = VK_CAPITAL
            events[0].u.ki.wScan = 0
            events[0].u.ki.dwFlags = 0
            events[1].type = INPUT_KEYBOARD
            events[1].u.ki.wVk = VK_CAPITAL
            events[1].u.ki.wScan = 0
            events[1].u.ki.dwFlags = KEYEVENTF_KEYUP
            sent = user32.SendInput(2, events, ctypes.sizeof(INPUT))
            if sent != 2:
                log("caps_inject_failed", sent=int(sent), error=ctypes.get_last_error())
                return False
            return True
        except Exception as exc:
            log("caps_inject_error", error=repr(exc))
            return False

    def _replay_caps_tap(self, up_message: int, up_lparam: int) -> None:
        """短按回放：让系统像被正常点按一样切换一次大小写。

        以前这里用 CallNextHookEx 转发原始事件，但参数位置传错了：
        CallNextHookEx 的签名是 (hhk, nCode, wParam, lParam)，
        旧代码把「消息类型」塞进了 nCode、把 wParam 写成 0，
        下游钩子拿到的是 nCode=WM_KEYDOWN / wParam=0 的畸形事件，
        系统根本收不到一次完整的 CapsLock 按下——
        结果就是「软件一打开，大写锁定就再也切不回来」。

        现在优先用 SendInput 注入（可靠，不依赖钩子链的顺序），
        注入失败再退回转发原始事件（这次参数放对位置）。
        """
        down_message = self._caps_down_message
        down_data = self._caps_down_data
        self._caps_down_message = None
        self._caps_down_data = None
        if down_message is None or down_data is None:
            return
        if self._inject_caps_tap():
            return
        replayed = KBDLLHOOKSTRUCT(*down_data)
        self._user32.CallNextHookEx(self._hook, HC_ACTION, down_message, ctypes.addressof(replayed))
        self._user32.CallNextHookEx(self._hook, HC_ACTION, up_message, up_lparam)

    def _hook_proc(self, n_code: int, w_param: int, l_param: int) -> int:
        if n_code == HC_ACTION:
            data = ctypes.cast(l_param, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
            if w_param in DOWN_MESSAGES or w_param in UP_MESSAGES:
                try:
                    if data.vkCode == VK_CAPITAL:
                        # 注入事件（我们自己回放出来的）必须放行：
                        # 否则回放进去的按键会被同一个钩子再吞一次，等于没按。
                        if not (data.flags & LLKHF_INJECTED):
                            action = self._handle_caps(w_param, data)
                            if action == "swallow":
                                return 1
                            if action == "replay":
                                self._replay_caps_tap(w_param, l_param)
                                return 1
                    # Ctrl/Shift/Alt/C/V 等一律放行，绝不吞键。
                except Exception as exc:
                    log("hook_event_error", error=repr(exc))
                    # Hook 自身异常时以恢复系统键盘行为为优先。
        return self._user32.CallNextHookEx(self._hook, n_code, w_param, l_param)

    def install(self) -> bool:
        self._user32 = ctypes.WinDLL("user32", use_last_error=True)
        self._kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        user32 = self._user32
        user32.SetWindowsHookExW.argtypes = [ctypes.c_int, ctypes.c_void_p, wintypes.HINSTANCE, wintypes.DWORD]
        user32.SetWindowsHookExW.restype = wintypes.HHOOK
        user32.UnhookWindowsHookEx.argtypes = [wintypes.HHOOK]
        user32.UnhookWindowsHookEx.restype = wintypes.BOOL
        user32.CallNextHookEx.argtypes = [wintypes.HHOOK, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM]
        user32.CallNextHookEx.restype = ctypes.c_long
        user32.GetMessageW.argtypes = [ctypes.POINTER(wintypes.MSG), wintypes.HWND,
                                      wintypes.UINT, wintypes.UINT]
        user32.GetMessageW.restype = ctypes.c_int
        user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
        user32.PostThreadMessageW.restype = wintypes.BOOL
        kernel32 = self._kernel32
        kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
        kernel32.GetModuleHandleW.restype = wintypes.HMODULE
        kernel32.GetCurrentThreadId.restype = wintypes.DWORD
        hook_type = ctypes.WINFUNCTYPE(ctypes.c_long, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM)
        self._callback = hook_type(self._hook_proc)
        self._thread_id = kernel32.GetCurrentThreadId()
        module = kernel32.GetModuleHandleW(None)
        self._hook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, self._callback, module, 0)
        if not self._hook:
            log("hook_install_failed", error=ctypes.get_last_error())
            self._report_unavailable("SetWindowsHookExW 安装失败，CapsLock 按住说话不可用")
            return False
        log("ready", parentPid=PARENT_PID)
        self.installed.set()
        return True

    def _report_unavailable(self, message: str) -> None:
        if not self._unavailable_reported:
            self._unavailable_reported = True
            try:
                self.writer.send({"id": f"evt-unavailable-{now_ms()}", "type": "ptt.unavailable",
                                  "ts": now_ms(), "payload": {"message": message}})
            except Exception:
                log("ptt_unavailable", message=message)

    def request_stop(self) -> None:
        self.shutdown.set()
        if getattr(self, "_thread_id", None) and self._user32:
            self._user32.PostThreadMessageW(self._thread_id, 0x0012, 0, 0)  # WM_QUIT

    def run(self) -> int:
        if os.name != "nt":
            self._report_unavailable("仅支持 Windows")
            self.shutdown.wait()
            return 0
        if not self.install():
            self.shutdown.wait()
            return 0
        msg = wintypes.MSG()
        try:
            while not self.shutdown.is_set():
                result = self._user32.GetMessageW(ctypes.byref(msg), None, 0, 0)
                if result in (0, -1):
                    break
        finally:
            if self._caps_timer:
                self._caps_timer.cancel()
                self._caps_timer = None
            if self._hook:
                self._user32.UnhookWindowsHookEx(self._hook)
                self._hook = None
            if self._ptt_active:
                # 正常退出不制造悬空的 PTT 锁存；失联由父进程重置。
                self._ptt_active = False
                try:
                    self._event("ptt.up", reason="helper_shutdown")
                except Exception:
                    pass
        return 0


class KBDLLHOOKSTRUCT(ctypes.Structure):
    _fields_ = [("vkCode", wintypes.DWORD), ("scanCode", wintypes.DWORD),
                ("flags", wintypes.DWORD), ("time", wintypes.DWORD),
                ("dwExtraInfo", ctypes.c_size_t)]


# ── SendInput：短按 CapsLock 时注入一次完整的「按下+释放」 ──────────────────
# 坑（x64）：INPUT 必须是 40 字节。联合体里一定要放 MOUSEINPUT（它是最大的成员），
# 只放 KEYBDINPUT 的话结构体只有 32 字节，SendInput 会直接失败，一个键都打不进去。
# 联合体按最大成员对齐，所以放 MOUSEINPUT 后 sizeof(INPUT) 正好是 40。
INPUT_KEYBOARD = 1
KEYEVENTF_KEYUP = 0x0002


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


# x64 必须是 40 字节、x86 是 28 字节。写错尺寸 SendInput 会静默失败，
# 所以这里直接按指针宽度断言一次，错了就立刻暴露而不是等到用户发现按键没反应。
EXPECTED_INPUT_SIZE = 40 if ctypes.sizeof(ctypes.c_void_p) == 8 else 28
if ctypes.sizeof(INPUT) != EXPECTED_INPUT_SIZE:  # pragma: no cover - 只在异常架构上触发
    log("input_struct_size_unexpected", size=ctypes.sizeof(INPUT),
        expected=EXPECTED_INPUT_SIZE)


def parse_line(line: bytes):
    if len(line) > MAX_LINE:
        raise ValueError("消息超过 8MB")
    value = json.loads(line.decode("utf-8"))
    if not isinstance(value, dict) or not isinstance(value.get("method"), str):
        raise ValueError("请求必须是带 method 的对象")
    return value


def dispatch(hook: CapsLockHook, request: dict) -> None:
    request_id = request.get("id")
    method = request.get("method")
    writer = hook.writer
    try:
        if method == "shutdown":
            writer.send({"id": request_id, "ok": True,
                         "result": {"shuttingDown": True}, "ts": now_ms()})
            hook.request_stop()
        elif method == "status":
            hook.installed.wait(timeout=1.5)
            writer.send({"id": request_id, "ok": True, "ts": now_ms(), "result": {
                "ready": bool(hook._hook), "pttActive": hook._ptt_active,
                "suppressed": hook._suppressed, "platform": "windows" if os.name == "nt" else "other"}})
        else:
            writer.send({"id": request_id, "ok": False, "ts": now_ms(),
                         "error": {"code": "unknown_method", "message": f"未知方法：{method}"}})
    except Exception as exc:
        log("request_error", method=method, error=repr(exc))


def main() -> int:
    writer = JsonlWriter()
    parent = ParentMonitor(PARENT_PID)
    hook = CapsLockHook(writer, parent)
    parent.on_close = hook.request_stop
    if parent.closed.is_set():
        hook.request_stop()

    def heartbeat() -> None:
        while not hook.shutdown.wait(2.0):
            try:
                writer.send({"id": f"heartbeat-{now_ms()}", "type": "heartbeat",
                             "ts": now_ms(), "payload": {"pid": os.getpid()}})
            except (BrokenPipeError, OSError):
                hook.request_stop()
                return

    def stdin_loop() -> None:
        stream = getattr(sys.stdin, "buffer", sys.stdin)
        if stream is None:
            hook.shutdown.set()
            return
        try:
            while not hook.shutdown.is_set():
                raw = stream.readline(MAX_LINE + 1)
                if not raw:
                    hook.request_stop()
                    return
                if len(raw) > MAX_LINE:
                    log("protocol_error", reason="message_too_large", lineLength=len(raw))
                    writer.send({"id": None, "ok": False, "ts": now_ms(), "error": {
                        "code": "message_too_large", "message": "单条消息超过 8MB"}})
                    continue
                if not raw.strip():
                    continue
                try:
                    request = parse_line(raw)
                except (ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
                    log("protocol_error", reason="invalid_json", lineLength=len(raw),
                        preview=raw[:200].decode("utf-8", errors="replace"))
                    writer.send({"id": None, "ok": False, "ts": now_ms(), "error": {
                        "code": "invalid_json", "message": "无效的 JSONL 请求"}})
                    continue
                dispatch(hook, request)
        except (BrokenPipeError, OSError):
            hook.request_stop()
        except Exception:
            log("stdin_loop_error", traceback=traceback.format_exc(limit=5))
            hook.request_stop()

    threading.Thread(target=heartbeat, name="heartbeat", daemon=True).start()
    threading.Thread(target=stdin_loop, name="stdin", daemon=True).start()
    try:
        return hook.run()
    finally:
        hook.shutdown.set()
        log("stopped")


PARENT_PID = 0
if __name__ == "__main__":
    try:
        PARENT_PID = int(os.environ.get("GAMEPET_PARENT_PID", "0") or os.getppid())
    except ValueError:
        PARENT_PID = 0
    raise SystemExit(main())
