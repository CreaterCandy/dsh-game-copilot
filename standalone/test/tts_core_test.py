"""TTS 核心的回归测试：后端顺序、音色映射、SAPI 选音优先级。

这些规则曾经被写反过一次（auto 把 SAPI 排在 Edge 前面，导致用户听到的是
系统机械音而不是微软晓晓），所以用测试钉住。
"""
import importlib.util
import pathlib
import sys
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(ROOT / "runtime") not in sys.path:
    sys.path.insert(0, str(ROOT / "runtime"))

from tts.tts_core import EDGE_VOICES, TTSCore, _edge_voice  # noqa: E402


class EdgeVoiceMappingTest(unittest.TestCase):
    def test_known_tokens_map_to_edge_voices(self):
        self.assertEqual(_edge_voice("Xiaoxiao"), "zh-CN-XiaoxiaoNeural")
        self.assertEqual(_edge_voice("Xiaoyi"), "zh-CN-XiaoyiNeural")
        self.assertEqual(_edge_voice("Yunxi"), "zh-CN-YunxiNeural")
        self.assertEqual(_edge_voice("Yunjian"), "zh-CN-YunjianNeural")
        self.assertEqual(_edge_voice("Huihui"), "zh-CN-HuihuiNeural")

    def test_chinese_alias_maps_to_same_voice(self):
        self.assertEqual(_edge_voice("晓晓"), _edge_voice("Xiaoxiao"))
        self.assertEqual(_edge_voice("云希"), _edge_voice("Yunxi"))

    def test_unknown_voice_falls_back_to_xiaoxiao(self):
        self.assertEqual(_edge_voice(""), "zh-CN-XiaoxiaoNeural")
        self.assertEqual(_edge_voice("不存在的音色"), "zh-CN-XiaoxiaoNeural")

    def test_full_edge_name_is_passed_through(self):
        name = "zh-CN-XiaoxiaoNeural"
        self.assertEqual(_edge_voice(name), name)
        self.assertIn("xiaoxiao", EDGE_VOICES)


class BackendOrderTest(unittest.TestCase):
    """auto 必须是 Edge 优先、SAPI 回退；显式 sapi 不许偷偷联网。"""

    def _run(self, backend, available):
        core = TTSCore.__new__(TTSCore)
        core.backend = backend
        core.voice = "Xiaoxiao"
        core.rate = 1.0
        core.volume = 100
        core.edge_timeout = 5.0
        core.output_dir = pathlib.Path(".")
        core._lock = __import__("threading").RLock()
        core._cancelled = __import__("threading").Event()
        core._seq = 0
        core._sapi_state = "sapi" in available
        core._edge_state = "edge" in available
        core._sapi_synthesize = lambda text: "sapi.wav"
        core._edge_synthesize = lambda text: "edge.wav"
        path, used = core.synthesize("测试")
        return used

    def test_auto_prefers_edge(self):
        self.assertEqual(self._run("auto", {"edge", "sapi"}), "edge")

    def test_auto_falls_back_to_sapi_when_edge_unavailable(self):
        self.assertEqual(self._run("auto", {"sapi"}), "sapi")

    def test_explicit_edge_falls_back_to_sapi(self):
        self.assertEqual(self._run("edge", {"sapi"}), "sapi")

    def test_explicit_sapi_never_uses_edge(self):
        # SAPI 不可用时必须直接失败，不能联网。
        with self.assertRaises(RuntimeError):
            self._run("sapi", set())


class DefaultVoiceTest(unittest.TestCase):
    def test_empty_voice_defaults_to_xiaoxiao(self):
        self.assertEqual(TTSCore({"voice": ""}).voice, "Xiaoxiao")
        self.assertEqual(TTSCore({}).voice, "Xiaoxiao")

    def test_explicit_voice_is_kept(self):
        self.assertEqual(TTSCore({"voice": "Yunxi"}).voice, "Yunxi")


class RateTest(unittest.TestCase):
    def test_edge_rate_uses_percentage(self):
        from tts.tts_core import edge_rate
        self.assertEqual(edge_rate(1.0), "+0%")
        self.assertEqual(edge_rate(1.5), "+50%")
        self.assertEqual(edge_rate(0.8), "-20%")

    def test_sapi_rate_maps_to_integer(self):
        from tts.tts_core import sapi_rate
        self.assertEqual(sapi_rate(1.0), 0)
        self.assertEqual(sapi_rate(2.0), 5)


if __name__ == "__main__":
    unittest.main()
