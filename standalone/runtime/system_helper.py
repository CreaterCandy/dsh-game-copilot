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
DOWN_MESSAGES = {WM_KEYDOWN, WM_SYSKEYDOWN}
UP_MESSAGES = {WM_KEYUP, WM_SYSKEYUP}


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

    def _handle_caps(self, message: int, data: "KBDLLHOOKSTRUCT") -> str:
        """CapsLock 短按回放为正常切换，长按转为 PTT。"""
        is_down = message in DOWN_MESSAGES
        with self._state_lock:
            if is_down:
                if self._caps_down:
                    return "swallow"  # 自动重复不触发第二次。
                self._caps_down = True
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
            if self._ptt_active:
                self._ptt_active = False
                self._event("ptt.up", reason="caps_up")
                return "swallow"
            return "replay"  # 短按：把原始 down/up 交还系统，正常切换大小写。

    def _replay_caps_tap(self, up_message: int, up_lparam: int) -> None:
        """仅在当前 hook 回调内回放，不合成全局按键、不产生递归。"""
        down_message = self._caps_down_message
        down_data = self._caps_down_data
        self._caps_down_message = None
        self._caps_down_data = None
        if down_message is None or down_data is None:
            return
        replayed = KBDLLHOOKSTRUCT(*down_data)
        self._user32.CallNextHookEx(self._hook, down_message, 0, ctypes.addressof(replayed))
        self._user32.CallNextHookEx(self._hook, up_message, 0, up_lparam)

    def _hook_proc(self, n_code: int, w_param: int, l_param: int) -> int:
        if n_code == HC_ACTION:
            data = ctypes.cast(l_param, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
            if w_param in DOWN_MESSAGES or w_param in UP_MESSAGES:
                try:
                    if data.vkCode == VK_CAPITAL:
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
