import importlib.util
import pathlib
import tempfile
import threading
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
    """模拟 sounddevice 回调拿到的 16 位小端 PCM 块。"""

    def __init__(self, payload=b"\x01\x00" * 1024):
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
        "soundfile": types.SimpleNamespace(read=lambda *args, **kwargs: ([0.0] * 160, 16000)),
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
        self.assertIsInstance(fake_model.received, list)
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

        # 纯静音必须明确提示「几乎没有声音」，而不是报成正常
        with mock.patch.object(worker_module.importlib, "import_module",
                               side_effect=lambda name: FakeSd(level=0.0001)):
            silent = worker.mic_test({"seconds": 1})
        self.assertLess(silent["peak"], 0.005)
        self.assertIn("几乎没有声音", silent["message"])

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
