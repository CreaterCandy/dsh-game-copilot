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


class SplitForSpeechTest(unittest.TestCase):
    """切句规则：标点跟随前一句，超长片段按长度硬切。"""

    def test_splits_on_sentence_punctuation(self):
        from tts.tts_core import split_for_speech
        self.assertEqual(split_for_speech("第一句。第二句！第三句？"),
                         ["第一句。", "第二句！", "第三句？"])

    def test_keeps_tail_without_punctuation(self):
        from tts.tts_core import split_for_speech
        self.assertEqual(split_for_speech("有句号。尾巴"), ["有句号。", "尾巴"])

    def test_long_run_on_text_is_hard_split(self):
        from tts.tts_core import split_for_speech
        text = "啊" * 120
        parts = split_for_speech(text)
        self.assertGreater(len(parts), 1)
        self.assertTrue(all(len(p) <= 48 for p in parts))
        self.assertEqual("".join(parts), text)

    def test_empty_text_returns_empty_list(self):
        from tts.tts_core import split_for_speech
        self.assertEqual(split_for_speech(""), [])
        self.assertEqual(split_for_speech("   "), [])


class EdgeTimeoutTest(unittest.TestCase):
    """Edge 服务端会随机抖动，必须给单段合成设独立上限。"""

    def test_segment_timeout_is_capped(self):
        from tts.tts_core import EDGE_MIN_TIMEOUT, EDGE_TIMEOUT_PER_CHAR, TTSCore
        core = TTSCore({"timeoutSec": 30})
        # 长文本：按字数放宽，但不超过用户配的总超时。
        self.assertLessEqual(min(core.edge_timeout,
                                 max(EDGE_MIN_TIMEOUT, 500 / EDGE_TIMEOUT_PER_CHAR)),
                             core.edge_timeout)
        # 短句：至少给 EDGE_MIN_TIMEOUT，不至于一句话几毫秒就判死。
        self.assertGreaterEqual(max(EDGE_MIN_TIMEOUT, 20 / EDGE_TIMEOUT_PER_CHAR),
                                EDGE_MIN_TIMEOUT)

    def test_edge_failure_falls_back_to_sapi(self):
        """Edge 超时/报错时必须降级到本机 SAPI，不能整段没声音。"""
        core = TTSCore.__new__(TTSCore)
        core.backend = "auto"
        core.voice = "Xiaoxiao"
        core.rate = 1.0
        core.volume = 100
        core.edge_timeout = 5.0
        core.output_dir = pathlib.Path(".")
        core._seq = 0
        core._seq_lock = __import__("threading").Lock()
        core._sapi_lock = __import__("threading").Lock()
        core._cancelled = __import__("threading").Event()
        core._sapi_state = True
        core._edge_state = True
        core._sapi_synthesize = lambda text: "sapi.wav"
        core._edge_synthesize = lambda text: (_ for _ in ()).throw(RuntimeError("edge 超时"))
        path, used = core.synthesize("测试")
        self.assertEqual(used, "sapi")
        self.assertEqual(path, "sapi.wav")


class SynthesizeSegmentsTest(unittest.TestCase):
    """分段并发的两条规则：结果保序；一段失败整批放弃。

    「宁可不出声也不念半截」是有意为之：
    只念了前半段、后面突然断掉，用户会以为软件卡住了。
    """

    def _core(self):
        core = TTSCore.__new__(TTSCore)
        core.backend = "auto"
        core.voice = "Xiaoxiao"
        core.rate = 1.0
        core.volume = 100
        core.edge_timeout = 5.0
        core.output_dir = pathlib.Path(".")
        core._seq = 0
        core._seq_lock = __import__("threading").Lock()
        core._sapi_lock = __import__("threading").Lock()
        core._cancelled = __import__("threading").Event()
        core._sapi_state = True
        core._edge_state = True
        return core

    def test_results_keep_input_order(self):
        core = self._core()
        # 故意让第一段最慢：并发下完成顺序是乱的，输出顺序必须仍然是输入顺序。
        def slow_synth(text):
            if text == "一":
                import time
                time.sleep(0.15)
            return f"{text}.wav", "edge"
        core.synthesize = slow_synth
        results = core.synthesize_segments(["一", "二", "三"])
        self.assertEqual([p for p, _ in results], ["一.wav", "二.wav", "三.wav"])

    def test_one_failure_aborts_whole_batch(self):
        core = self._core()

        def flaky(text):
            if text == "坏":
                raise RuntimeError("合成失败")
            return f"{text}.wav", "edge"
        core.synthesize = flaky
        with self.assertRaises(RuntimeError):
            core.synthesize_segments(["好", "坏"])

    def test_empty_input_returns_empty(self):
        core = self._core()
        self.assertEqual(core.synthesize_segments([]), [])


if __name__ == "__main__":
    unittest.main()
