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


class FakeUser32:
    def __init__(self):
        self.calls = []

    def CallNextHookEx(self, *args):
        self.calls.append(args)
        return 0


class CapsLockHookTest(unittest.TestCase):
    def setUp(self):
        self.writer = FakeWriter()
        self.hook = helper.CapsLockHook(self.writer, None)
        self.hook._user32 = FakeUser32()
        self.hook._hook = 1

    def tearDown(self):
        if self.hook._caps_timer:
            self.hook._caps_timer.cancel()

    def key(self, vk, message=helper.WM_KEYDOWN):
        data = helper.KBDLLHOOKSTRUCT(vk, 0, 0, 0, 0)
        result = self.hook._hook_proc(helper.HC_ACTION, message, ctypes.addressof(data))
        return result, data

    def test_ctrl_and_letter_keys_pass_through(self):
        for vk, message in [(0x11, helper.WM_KEYDOWN), (0x11, helper.WM_KEYUP),
                            (0x43, helper.WM_KEYDOWN), (0x56, helper.WM_KEYDOWN)]:
            result, _ = self.key(vk, message)
            self.assertEqual(result, 0)
        self.assertEqual(len(self.hook._user32.calls), 4)
        self.assertEqual(self.writer.messages, [])

    def test_short_caps_tap_is_replayed_without_ptt(self):
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN)
        self.assertEqual(result, 1)
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYUP)
        self.assertEqual(result, 1)
        self.assertEqual(len(self.hook._user32.calls), 2)
        self.assertEqual([call[1] for call in self.hook._user32.calls],
                         [helper.WM_KEYDOWN, helper.WM_KEYUP])
        self.assertEqual(self.writer.messages, [])

    def test_held_caps_starts_and_stops_ptt(self):
        self.key(helper.VK_CAPITAL, helper.WM_KEYDOWN)
        self.hook._caps_hold_elapsed()
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYUP)
        self.assertEqual(result, 1)
        self.assertEqual([m["type"] for m in self.writer.messages], ["ptt.down", "ptt.up"])
        self.assertEqual(self.hook._user32.calls, [])

    def test_untracked_caps_up_passes_through(self):
        result, _ = self.key(helper.VK_CAPITAL, helper.WM_KEYUP)
        self.assertEqual(result, 0)
        self.assertEqual(len(self.hook._user32.calls), 1)
        self.assertEqual(self.writer.messages, [])


if __name__ == "__main__":
    unittest.main()
