import ctypes
import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("system_helper", ROOT / "runtime" / "system_helper.py")
helper = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(helper)


class FakeWriter:
    def __init__(self):
        self.messages = []

    def send(self, message):
        self.messages.append(message)


class FakeFunc:
    """能设置 argtypes/restype 的可调用替身（ctypes 的 _FuncPtr 行为）。"""

    def __init__(self, fn):
        self._fn = fn
        self.argtypes = None
        self.restype = None

    def __call__(self, *args):
        return self._fn(*args)


class FakeUser32:
    def __init__(self, inject_ok=True):
        self.calls = []
        self.injects = []
        self.inject_ok = inject_ok
        self.SendInput = FakeFunc(self._send_input)

    def CallNextHookEx(self, *args):
        self.calls.append(args)
        return 0

    def _send_input(self, count, inputs, size):
        self.injects.append((count, inputs, size))
        return count if self.inject_ok else 0


class CapsLockHookTest(unittest.TestCase):
    def setUp(self):
        self.writer = FakeWriter()
        self.hook = helper.CapsLockHook(self.writer, None)
        self.hook._user32 = FakeUser32()
        self.hook._hook = 1

    def tearDown(self):
        if self.hook._caps_timer:
            self.hook._caps_timer.cancel()

    def key(self, vk, message=helper.WM_KEYDOWN, flags=0):
        data = helper.KBDLLHOOKSTRUCT(vk, 0, flags, 0, 0)
        result = self.hook._hook_proc(helper.HC_ACTION, message, ctypes.addressof(data))
        return result, data

    def test_ctrl_and_letter_keys_pass_through(self):
        for vk, message in [(0x11, helper.WM_KEYDOWN), (0x11, helper.WM_KEYUP),
                            (0x43, helper.WM_KEYDOWN), (0x56, helper.WM_KEYDOWN)]:
            result, _ = self.key(vk, message)
            self.assertEqual(result, 0)
        self.assertEqual(len(self.hook._user32.calls), 4)
        self.assertEqual(self.writer.messages, [])

    def test_short_caps_tap_toggles_caps_lock(self):
        """短按：系统必须真的收到一次 CapsLock 按下（否则大写锁定切不回来）。"""
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN)
        self.assertEqual(result, 1)
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYUP)
        self.assertEqual(result, 1)
        # 走 SendInput 注入：一次完整的「按下+释放」
        self.assertEqual(len(self.hook._user32.injects), 1)
        count, events, size = self.hook._user32.injects[0]
        self.assertEqual(count, 2)
        self.assertEqual(size, ctypes.sizeof(helper.INPUT))
        self.assertEqual(events[0].type, helper.INPUT_KEYBOARD)
        self.assertEqual(events[0].u.ki.wVk, helper.VK_CAPITAL)
        self.assertEqual(events[0].u.ki.dwFlags, 0)
        self.assertEqual(events[1].type, helper.INPUT_KEYBOARD)
        self.assertEqual(events[1].u.ki.wVk, helper.VK_CAPITAL)
        self.assertEqual(events[1].u.ki.dwFlags, helper.KEYEVENTF_KEYUP)
        # 注入成功就不该再走钩子链转发
        self.assertEqual(self.hook._user32.calls, [])
        self.assertEqual(self.writer.messages, [])

    def test_short_caps_tap_falls_back_to_hook_chain(self):
        """注入失败时退回转发原始事件，而且参数位置必须正确。"""
        self.hook._user32.inject_ok = False
        self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN)
        self.key(helper.VK_CAPITAL, helper.WM_KEYUP)
        self.assertEqual(len(self.hook._user32.calls), 2)
        # CallNextHookEx(hhk, nCode, wParam, lParam)：
        # nCode 必须是 HC_ACTION，wParam 才是消息类型。
        # 旧代码把消息塞进 nCode、把 wParam 写成 0，系统永远收不到完整按下。
        self.assertEqual([call[1] for call in self.hook._user32.calls],
                         [helper.HC_ACTION, helper.HC_ACTION])
        self.assertEqual([call[2] for call in self.hook._user32.calls],
                         [helper.WM_KEYDOWN, helper.WM_KEYUP])

    def test_injected_caps_events_pass_through(self):
        """自己注入的回放事件不能被自己的钩子再吞一次，否则等于没按。"""
        self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN, flags=helper.LLKHF_INJECTED)
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYUP, flags=helper.LLKHF_INJECTED)
        self.assertEqual(result, 0)
        self.assertEqual(self.hook._user32.injects, [])
        # 注入事件不参与 PTT 状态机
        self.assertEqual(self.hook._caps_down, False)
        self.assertEqual(self.writer.messages, [])

    def test_held_caps_starts_and_stops_ptt(self):
        self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN)
        self.hook._caps_hold_elapsed()
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYUP)
        self.assertEqual(result, 1)
        self.assertEqual([m["type"] for m in self.writer.messages], ["ptt.down", "ptt.up"])
        # 长按不切换大小写
        self.assertEqual(self.hook._user32.injects, [])
        self.assertEqual(self.hook._user32.calls, [])

    def test_auto_repeat_down_is_swallowed(self):
        self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN)
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN)
        self.assertEqual(result, 1)
        self.assertEqual(self.writer.messages, [])

    def test_lost_up_does_not_break_caps_lock_forever(self):
        """上一轮的 up 被别的软件吃掉时，下一次按键要能重新开始跟踪。"""
        self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN)
        # 模拟 up 丢失：状态还挂在 down 上
        self.assertTrue(self.hook._caps_down)
        self.hook._caps_down_at -= (helper.CAPS_STALE_SEC + 1.0)
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN)
        self.assertEqual(result, 1)
        # 状态已经重新开始跟踪，这一轮仍然可以正常回放
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYUP)
        self.assertEqual(result, 1)
        self.assertEqual(len(self.hook._user32.injects), 1)

    def test_untracked_caps_up_passes_through(self):
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYUP)
        self.assertEqual(result, 0)
        self.assertEqual(len(self.hook._user32.calls), 1)
        self.assertEqual(self.writer.messages, [])


if __name__ == "__main__":
    unittest.main()
