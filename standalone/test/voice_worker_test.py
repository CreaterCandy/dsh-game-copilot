import importlib.util
import pathlib
import tempfile
import threading
import time
import types
import unittest
from unittest import mock

ROOT = pathlib.Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("voice_worker", ROOT / "runtime" / "voice_worker.py")
worker_module = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker_module)


class FakePlayer:
    def __init__(self):
        self.stopped = False
        self.cues = []

    def stop_all(self):
        self.stopped = True
        return 1

    def enqueue(self, path, kind, generation):
        self.cues.append((pathlib.Path(path).stem, kind, generation))
        return True


class FakeChunk:
    """模拟 sounddevice 回调拿到的 16 位小端 PCM 块。

    默认幅度用 0.1（3277），代表"有人说话"的电平。
    早先这里用 1 个最低位（底噪），正好被新加的静音检测拦下，
    会在送进 ASR 之前就报 no_speech_signal——那是正确的行为，
    但不是这个用例想测的东西。
    """

    def __init__(self, payload=None):
        if payload is None:
            payload = (3277).to_bytes(2, "little", signed=True) * 1024
        self._payload = payload

    def tobytes(self):
        return self._payload


class FakeStream:
    def __init__(self, **kwargs):
        self.callback = kwargs.get("callback")

    def start(self):
        if self.callback:
            self.callback(FakeChunk(), 1024, None, None)

    def stop(self):
        pass

    def close(self):
        pass


class FakeModel:
    def __init__(self):
        self.received = None

    def transcribe(self, audio, *args, **kwargs):
        self.received = audio
        return [types.SimpleNamespace(text="测试语音")], types.SimpleNamespace(language="zh")


def build_worker():
    worker = worker_module.VoiceWorker.__new__(worker_module.VoiceWorker)
    worker.state_lock = threading.RLock()
    worker.state = "idle"
    worker.config = {
        "backend": "auto", "voice": "", "rate": 1.0, "asrModel": "small",
        "maxRecordSec": 60, "computeType": "int8", "cpuThreads": 4,
        "language": "zh", "timeoutSec": 30,
    }
    worker.player = FakePlayer()
    worker.tts = None
    worker.pipeline = None
    worker.split_for_speech = None
    worker.writer = types.SimpleNamespace(send=lambda message: None)
    worker.events = []
    worker.event = lambda event_type, **payload: worker.events.append((event_type, payload))
    worker.record_stop = threading.Event()
    worker.record_stop.set()
    worker.round_id = 0
    # 与测试里直接调用的 _record(1, ...) 对齐，generation 检查才认这轮录音。
    worker.record_generation = 1
    worker.record_thread = None
    worker.shutdown = threading.Event()
    worker.model_last_idle = 0
    return worker


def fake_modules():
    return {
        # 必须是 InputStream：RawInputStream 交回来的是原始缓冲区，
        # 按 numpy 数组切片会抛 TypeError，那样每帧都写不进音频。
        "sounddevice": types.SimpleNamespace(InputStream=lambda **kwargs: FakeStream(**kwargs)),
        # 真实实现用 soundfile 读回 WAV 交给 transcribe；这里给出同样的接口。
        "soundfile": types.SimpleNamespace(read=lambda *args, **kwargs: ([0.1] * 160, 16000)),
    }


class VoiceWorkerStartTest(unittest.TestCase):
    def test_start_record_clears_stop_flag_before_thread(self):
        worker = build_worker()
        observed = threading.Event()
        self.stop_was_clear = None

        def fake_record(generation, max_sec):
            self.stop_was_clear = not worker.record_stop.is_set()
            observed.set()

        worker._record = fake_record
        result = worker.start_record({})
        self.assertTrue(result["accepted"])
        self.assertTrue(observed.wait(1.0))
        self.assertTrue(self.stop_was_clear)

    def test_record_round_emits_three_cues_and_transcript(self):
        worker = build_worker()
        fake_model = FakeModel()
        worker._load_model = lambda: fake_model
        events = []
        recording_seen = threading.Event()

        def event(event_type, **payload):
            events.append((event_type, payload))
            if event_type == "voice.recording":
                recording_seen.set()

        worker.event = event
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
                worker_module, "tmp_dir", return_value=pathlib.Path(tmp)), mock.patch.object(
                worker_module.importlib, "import_module", side_effect=lambda name: fake_modules()[name]):
            worker.start_record({})
            self.assertTrue(recording_seen.wait(2.0))
            worker.stop_record({})
            thread = worker.record_thread
            thread.join(timeout=3.0)
            self.assertFalse(thread.is_alive())

        # 三段音：按下-咔 / 松开-高低 / 出字-上扬
        self.assertEqual([cue[0] for cue in worker.player.cues], ["start", "stop", "complete"])
        # 必须传音频数组而不是文件路径：faster-whisper 走文件路径会用 av.open 解码，
        # 而 PyAV 19 已移除 metadata_errors 参数，会直接抛 TypeError。
        # 注意别断言成 list：装了 numpy 的环境里它会被转成 ndarray，
        # 这里只要求「是能取长度的序列、不是路径字符串」。
        self.assertNotIsInstance(fake_model.received, (str, bytes))
        self.assertEqual(len(fake_model.received), 160)
        transcripts = [payload for event_type, payload in events if event_type == "voice.transcript"]
        self.assertEqual(len(transcripts), 1)
        self.assertEqual(transcripts[0]["text"], "测试语音")

    def test_release_before_mic_ready_cancels_instead_of_recording(self):
        # 用户在麦克风就绪之前就松手了：停止请求必须被保留，
        # 否则录音会一路录到超时上限，用户以为一直没松手。
        worker = build_worker()
        events = []
        worker.event = lambda event_type, **payload: events.append((event_type, payload))
        worker.record_stop.set()
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
                worker_module, "tmp_dir", return_value=pathlib.Path(tmp)), mock.patch.object(
                worker_module.importlib, "import_module", side_effect=lambda name: fake_modules()[name]):
            worker._record(1, 60)
        self.assertEqual([e[0] for e in events], ["voice.cancelled"])
        self.assertEqual(worker.player.cues, [])

    def test_mic_failure_resets_state_to_idle(self):
        # 麦克风打不开时状态最终必须回到 idle：
        # 否则一次失败之后 start_record 会一直拒绝，语音被永久锁死。
        worker = build_worker()
        events = []
        worker.event = lambda event_type, **payload: events.append((event_type, payload))

        def boom(name):
            raise ImportError(name)

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(
                worker_module, "tmp_dir", return_value=pathlib.Path(tmp)), mock.patch.object(
                worker_module.importlib, "import_module", side_effect=boom):
            worker._record(1, 60)
        self.assertEqual(worker.state, "idle")
        errors = [payload for event_type, payload in events if event_type == "voice.error"]
        self.assertEqual(len(errors), 1)

    def test_start_record_recovers_from_failed_state(self):
        worker = build_worker()
        worker.state = "failed"
        worker._record = lambda generation, max_sec: None
        result = worker.start_record({})
        self.assertTrue(result["accepted"])


class RecordingPlayer:
    """只记录入队顺序的播放器替身。"""

    def __init__(self):
        self.items = []

    def enqueue(self, path, kind, generation, keep_existing=False):
        self.items.append((kind, path))
        return True

    def stop_all(self):
        self.items.clear()
        return 1


class FakeTts:
    """可控制耗时的 TTS 替身，用来制造「后一句先合成完」的局面。"""

    def __init__(self, delays=None, failures=()):
        self.delays = delays or {}
        self.failures = set(failures)
        self.calls = []

    def synthesize(self, text):
        time.sleep(self.delays.get(text, 0))
        self.calls.append(text)
        if text in self.failures:
            raise RuntimeError("合成失败")
        return f"/tmp/{text}.wav", "edge"


class SpeechPipelineTest(unittest.TestCase):
    """逐句送来的文字必须按原顺序播出去。

    实测过的坑：并发合成时第 2 句往往先下载完，
    如果谁先完成谁先播，用户会听到「后一句先响」。
    """

    def _wait(self, predicate, timeout=3.0):
        deadline = time.time() + timeout
        while time.time() < deadline:
            if predicate():
                return True
            time.sleep(0.02)
        return False

    def test_segments_play_in_submission_order(self):
        tts = FakeTts(delays={"第一句": 0.30, "第二句": 0.02, "第三句": 0.02})
        player = RecordingPlayer()
        events = []
        pipeline = worker_module.SpeechPipeline(tts, player, lambda t, **p: events.append((t, p)))
        try:
            for text in ("第一句", "第二句", "第三句"):
                pipeline.submit(text)
            self.assertTrue(self._wait(lambda: len(player.items) >= 3),
                            f"三段没有都入队：{player.items}")
            self.assertEqual([path for _, path in player.items],
                             ["/tmp/第一句.wav", "/tmp/第二句.wav", "/tmp/第三句.wav"])
            # 后两句先合成完，但播放顺序不能乱。
            self.assertLess(tts.calls.index("第二句"), tts.calls.index("第一句"))
        finally:
            pipeline.close()

    def test_failed_segment_does_not_block_the_rest(self):
        tts = FakeTts(failures={"坏句"})
        player = RecordingPlayer()
        events = []
        pipeline = worker_module.SpeechPipeline(tts, player, lambda t, **p: events.append((t, p)))
        try:
            pipeline.submit("坏句")
            pipeline.submit("好句")
            self.assertTrue(self._wait(lambda: len(player.items) >= 1))
            self.assertEqual(player.items[0][1], "/tmp/好句.wav")
            self.assertTrue(any(t == "tts.error" for t, _ in events))
        finally:
            pipeline.close()

    def test_reset_drops_pending_segments(self):
        tts = FakeTts()
        player = RecordingPlayer()
        pipeline = worker_module.SpeechPipeline(tts, player, lambda t, **p: None)
        try:
            pipeline.submit("旧的一句")
            pipeline.reset()
            pipeline.submit("新的一句")
            self.assertTrue(self._wait(lambda: len(player.items) >= 1))
            time.sleep(0.2)
            paths = [path for _, path in player.items]
            self.assertEqual(paths, ["/tmp/新的一句.wav"])
        finally:
            pipeline.close()

    def test_voice_snapshot_survives_later_switch(self):
        """音色随段落快照：提交后改共享 tts.voice，不能影响已入队的段。

        老大反馈「切换发言人后，一轮回答在两个角色之间来回切」。
        根因就是合成线程读共享 tts.voice，而后续 tts.speak 会改写它。
        """
        class VoiceTrackingTts:
            def __init__(self):
                self.voice = "Xiaoxiao"
                self.seen = []
                self.lock = __import__("threading").Lock()

            def synthesize(self, text):
                with self.lock:
                    self.seen.append((text, self.voice))
                return f"/tmp/{text}.wav", "edge"

        tts = VoiceTrackingTts()
        player = RecordingPlayer()
        pipeline = worker_module.SpeechPipeline(tts, player, lambda t, **p: None)
        try:
            pipeline.submit("第一句", {"voice": "Yunxi"})
            pipeline.submit("第二句", {"voice": "Yunxi"})
            # 模拟用户切音色：共享实例被改成新值，且发生在合成之前。
            tts.voice = "Xiaoxiao"
            self.assertTrue(self._wait(lambda: len(player.items) >= 2))
            voices = [v for _, v in tts.seen]
            self.assertEqual(voices, ["Yunxi", "Yunxi"],
                             f"两段都该用提交时的音色快照，实际={tts.seen}")
            self.assertEqual(tts.voice, "Xiaoxiao", "共享 tts 实例不该被合成过程改写")
        finally:
            pipeline.close()

    def test_voice_snapshot_is_per_segment(self):
        """不同段可以带不同音色快照（一轮里切音色时，各段用各自的）。"""
        class VoiceTrackingTts:
            def __init__(self):
                self.voice = "Xiaoxiao"
                self.seen = []
                self.lock = __import__("threading").Lock()

            def synthesize(self, text):
                with self.lock:
                    self.seen.append((text, self.voice))
                time.sleep(0.05)
                return f"/tmp/{text}.wav", "edge"

        tts = VoiceTrackingTts()
        player = RecordingPlayer()
        pipeline = worker_module.SpeechPipeline(tts, player, lambda t, **p: None)
        try:
            pipeline.submit("甲句", {"voice": "Yunxi"})
            pipeline.submit("乙句", {"voice": "Xiaobei"})
            self.assertTrue(self._wait(lambda: len(player.items) >= 2))
            seen = dict(tts.seen)
            self.assertEqual(seen.get("甲句"), "Yunxi")
            self.assertEqual(seen.get("乙句"), "Xiaobei")
        finally:
            pipeline.close()


class AudioPlayerQueueTest(unittest.TestCase):
    """播放队列的取舍规则：同一次回答的分段不能互相挤掉。"""

    def _player(self, tmp):
        writer = types.SimpleNamespace(send=lambda message: None)
        return worker_module.AudioPlayer(writer, pathlib.Path(tmp))

    def test_keep_existing_preserves_segments(self):
        with tempfile.TemporaryDirectory() as tmp:
            player = self._player(tmp)
            try:
                with player._condition:
                    player.enqueue("a.wav", "tts", 1, keep_existing=True)
                    player.enqueue("b.wav", "tts", 1, keep_existing=True)
                    player.enqueue("c.wav", "sound", 1)
                    kinds = [item["kind"] for item in player._items]
                    self.assertEqual(kinds, ["tts", "tts", "sound"])
                    # 新一轮回答到来：旧的待播 TTS 全部丢掉。
                    player.enqueue("d.wav", "tts", 2, keep_existing=False)
                    kinds = [item["kind"] for item in player._items]
                    self.assertEqual(kinds, ["sound", "tts"])
            finally:
                player.close()

    def test_drop_pending_tts_keeps_cues(self):
        with tempfile.TemporaryDirectory() as tmp:
            player = self._player(tmp)
            try:
                with player._condition:
                    player.enqueue("a.wav", "tts", 1, keep_existing=True)
                    player.enqueue("b.wav", "sound", 1)
                    player.drop_pending_tts()
                    kinds = [item["kind"] for item in player._items]
                    self.assertEqual(kinds, ["sound"])
            finally:
                player.close()


class FakeDevice:
    """模拟 sounddevice.query_devices() 返回的设备描述。"""

    def __init__(self, name="麦克风", channels=1, rate=48000.0):
        self._info = {
            "name": name,
            "max_input_channels": channels,
            "max_output_channels": 0,
            "default_samplerate": rate,
        }

    def get(self, key, default=None):
        return self._info.get(key, default)


class FakeSd:
    """可控的 sounddevice 替身：能指定采集到的电平。"""

    def __init__(self, level=0.5, devices=None):
        self.level = level
        self._devices = devices if devices is not None else [
            FakeDevice("扬声器", channels=0),
            FakeDevice("麦克风 A"),
        ]
        self.opened = []
        # sounddevice.default.device = [默认输入, 默认输出]
        default_in = 0
        for i, d in enumerate(self._devices):
            if int(d.get("max_input_channels", 0)) > 0:
                default_in = i
                break
        self.default = types.SimpleNamespace(device=[default_in, 0])

    def query_devices(self, index=None, kind=None):
        # sounddevice 的两种用法：不带参数列全部，带 index 取单个。
        if index is None:
            return self._devices
        if not isinstance(index, int) or index < 0 or index >= len(self._devices):
            raise ValueError("invalid device index")
        device = self._devices[index]
        if kind == "input" and int(device.get("max_input_channels", 0)) <= 0:
            raise ValueError("not an input device")
        return device

    def InputStream(self, **kwargs):  # noqa: N802 - 对齐 sounddevice 的 API 名
        self.opened.append(kwargs)
        sd = self

        class Stream:
            def start(self):
                value = int(sd.level * 32767)
                payload = value.to_bytes(2, "little", signed=True) * 1024
                kwargs["callback"](FakeChunk(payload), 1024, None, None)

            def stop(self):
                pass

            def close(self):
                pass

        return Stream()


class VoiceWorkerDevicePickTest(unittest.TestCase):
    """同一个物理麦克风会在多个 Host API 下重复出现，设备选择必须挑对。"""

    def test_name_match_prefers_native_16k_endpoint(self):
        # 实测「G733」能命中 3 个端点：MME(44100)、DirectSound(44100)、WASAPI(48000)。
        # 挑原生率就是 16k 的那个最省事（不用重采样、延迟最低）。
        worker = build_worker()
        sd = FakeSd(level=0.5, devices=[
            FakeDevice("麦克风 (Logitech G733 Gaming Headset)", channels=2, rate=48000.0),
            FakeDevice("麦克风 (Logitech G733 Gaming Headset)", channels=1, rate=16000.0),
        ])
        worker.config["inputDevice"] = "G733"
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: sd):
            worker.mic_test({"seconds": 1})
        self.assertEqual(sd.opened[-1].get("device"), 1)

    def test_name_match_falls_back_to_lowest_channel_count(self):
        # 没有 16k 端点时，选声道数最少的那个：
        # 立体声端点的左右声道可能是不同的源。
        worker = build_worker()
        sd = FakeSd(level=0.5, devices=[
            FakeDevice("麦克风 (Logitech G733 Gaming Headset)", channels=2, rate=48000.0),
            FakeDevice("麦克风 (Logitech G733 Gaming Headset)", channels=1, rate=44100.0),
        ])
        worker.config["inputDevice"] = "G733"
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: sd):
            worker.mic_test({"seconds": 1})
        self.assertEqual(sd.opened[-1].get("device"), 1)

    def test_open_stream_falls_back_to_native_rate(self):
        # 有些端点（WASAPI）只肯用原生率：16k 打开失败时要自动回退，
        # 而不是直接报 mic_unavailable 让整个语音功能不可用。
        worker = build_worker()

        class StrictSd(FakeSd):
            """只接受原生率 48k——模拟 WASAPI 端点拒 16k 的行为。"""

            def InputStream(self, **kwargs):  # noqa: N802
                if int(kwargs.get("samplerate", 0)) != 48000:
                    raise Exception("Invalid sample rate")
                return FakeSd.InputStream(self, **kwargs)

        sd = StrictSd(level=0.5, devices=[
            FakeDevice("麦克风", channels=1, rate=48000.0),
        ])
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: sd):
            result = worker.mic_test({"seconds": 1})
        self.assertTrue(result["ok"])
        self.assertEqual(result["sampleRate"], 48000)


class VoiceWorkerMicTest(unittest.TestCase):
    def test_mic_test_reports_level_and_flags_silence(self):
        worker = build_worker()
        worker.config["inputDevice"] = ""
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: FakeSd(level=0.5)):
            result = worker.mic_test({"seconds": 1})
        self.assertTrue(result["ok"])
        self.assertGreater(result["peak"], 0.4)
        self.assertIn("正常", result["message"])

        # 只有底噪（没说话）必须说清楚「链路是通的，只是没收到人声」，
        # 而不是笼统报「几乎没有声音」让用户以为设备坏了。
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: FakeSd(level=0.0001)):
            silent = worker.mic_test({"seconds": 1})
        self.assertLess(silent["peak"], 0.005)
        self.assertTrue(silent["ok"], "只有底噪说明设备链路正常，不该判失败")
        self.assertIn("没收到声音", silent["message"])
        self.assertIn("底噪", silent["message"])

    def test_mic_test_reports_levels_envelope(self):
        # 必须返回按时间分段的电平包络：用户说话时能看到某一格跳起来，
        # 这是判断「有没有对准麦克风」最直观的方式。
        worker = build_worker()
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: FakeSd(level=0.5)):
            result = worker.mic_test({"seconds": 1})
        self.assertTrue(result["levels"], "缺少电平包络")
        self.assertGreater(len(result["levels"]), 4)
        self.assertGreater(max(result["levels"]), 0.4)

    def test_mic_test_uses_configured_input_device(self):
        worker = build_worker()
        worker.config["inputDevice"] = "1"
        sd = FakeSd(level=0.5)
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: sd):
            worker.mic_test({"seconds": 1})
        self.assertEqual(sd.opened[-1].get("device"), 1)

    def test_mic_test_falls_back_to_default_when_device_unknown(self):
        worker = build_worker()
        worker.config["inputDevice"] = "99"
        sd = FakeSd(level=0.5)
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: sd):
            worker.mic_test({"seconds": 1})
        # 指定设备无效时应退回系统默认，而不是直接报错
        self.assertIsNone(sd.opened[-1].get("device"))

    def test_mic_devices_lists_inputs_and_skips_outputs(self):
        worker = build_worker()
        sd = FakeSd(level=0.2, devices=[
            FakeDevice("扬声器", channels=0),
            FakeDevice("麦克风 A"),
            FakeDevice("麦克风 B"),
        ])
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: sd):
            result = worker.mic_devices({})
        names = [d["name"] for d in result["devices"]]
        self.assertEqual(names, ["麦克风 A", "麦克风 B"])
        for entry in result["devices"]:
            self.assertIsNone(entry["error"])
            self.assertIsNotNone(entry["peak"])

    def test_warmup_reports_devices_and_fails_loudly(self):
        worker = build_worker()
        sd = FakeSd()
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: sd):
            result = worker.warmup({})
        self.assertTrue(result.get("ok"))
        self.assertEqual(result.get("deviceCount"), 2)

        def boom(name):
            raise ImportError(name)

        with mock.patch.object(worker_module.importlib, "import_module", side_effect=boom):
            with self.assertRaises(worker_module.WorkerError):
                worker.warmup({})


if __name__ == "__main__":
    unittest.main()
