#!/usr/bin/env python3
"""独立版语音进程：JSONL stdio、唯一 winsound 播放者、录音/ASR/TTS。"""
from __future__ import annotations

import ctypes
import hashlib
import importlib
import json
import math
import os
import sys
import threading
import time
import traceback
from collections import deque
from ctypes import wintypes
from pathlib import Path

MAX_LINE = 8 * 1024 * 1024
SAMPLE_RATE = 16000
MODEL_IDLE_SEC = 600


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def log(event: str, **fields) -> None:
    try:
        print(json.dumps({"ts": now_ms(), "level": "error" if "error" in fields else "info",
                          "module": "voice_worker", "event": event, **fields},
                         ensure_ascii=False), file=sys.stderr, flush=True)
    except Exception:
        pass


def models_dir() -> Path:
    return Path(os.environ.get("APPDATA", os.path.expanduser("~"))) / "GamePetCopilot" / "models"


def tmp_dir() -> Path:
    return Path(os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))) / "GamePetCopilot" / "tmp"


class WorkerError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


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
    def __init__(self, parent_pid: int) -> None:
        self.closed = threading.Event()
        if os.name == "nt" and parent_pid:
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            kernel32.OpenProcess.restype = wintypes.HANDLE
            kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
            kernel32.WaitForSingleObject.restype = wintypes.DWORD
            kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
            handle = kernel32.OpenProcess(0x00100000, False, int(parent_pid))
            if handle:
                self._kernel32 = kernel32
                self._handle = handle
                threading.Thread(target=self._wait, name="parent-monitor", daemon=True).start()
            else:
                log("parent_monitor_unavailable", parentPid=parent_pid,
                    error=ctypes.get_last_error())

    def _wait(self) -> None:
        try:
            while not self.closed.is_set():
                result = self._kernel32.WaitForSingleObject(self._handle, 0xFFFFFFFF)
                if result != 0x102:
                    self.closed.set()
                    return
        finally:
            if self._handle:
                self._kernel32.CloseHandle(self._handle)
                self._handle = None


class AudioPlayer:
    """提示音和 TTS 共用一条队列；只有本类调用 winsound.PlaySound。"""

    def __init__(self, writer: JsonlWriter, sound_dir: Path) -> None:
        self.writer = writer
        self.sound_dir = sound_dir
        self._condition = threading.Condition()
        self._items: deque[dict] = deque()
        self._generation = 0
        self._playing: dict | None = None
        self._closed = False
        self._thread = threading.Thread(target=self._run, name="audio-player", daemon=True)
        self._thread.start()

    def enqueue(self, path: str, kind: str, generation: int) -> bool:
        with self._condition:
            if self._closed:
                return False
            if kind == "tts":
                self._items = deque(item for item in self._items if item["kind"] != "tts")
            if len(self._items) >= 3:
                # 限长 3：优先淘汰最早入队的提示音，不淘汰刚放入的 TTS。
                index = next((i for i, item in enumerate(self._items) if item["kind"] != "tts"), 0)
                self._items.remove(self._items[index])
            self._items.append({"path": path, "kind": kind, "generation": generation})
            self._condition.notify_all()
            return True

    def stop_all(self) -> int:
        with self._condition:
            self._generation += 1
            generation = self._generation
            self._items.clear()
        try:
            import winsound
            winsound.PlaySound(None, 0)
        except Exception:
            pass
        return generation

    def status(self) -> dict:
        with self._condition:
            return {"playing": bool(self._playing), "queued": len(self._items),
                    "currentKind": self._playing["kind"] if self._playing else None}

    def close(self) -> None:
        self.stop_all()
        with self._condition:
            self._closed = True
            self._condition.notify_all()
        self._thread.join(timeout=1.0)

    def _event(self, event_type: str, **payload) -> None:
        self.writer.send({"id": f"evt-audio-{now_ms()}-{threading.get_ident()}",
                          "type": event_type, "ts": now_ms(), "payload": payload})

    def _run(self) -> None:
        try:
            import winsound
        except ImportError:
            self._event("audio.error", code="audio_unavailable", message="当前平台缺少 winsound")
            return
        while True:
            with self._condition:
                while not self._items and not self._closed:
                    self._condition.wait()
                if self._closed:
                    return
                item = self._items.popleft()
                self._playing = item
            path = Path(item["path"])
            if not path.is_file():
                self._event("audio.error", code="audio_file_missing", kind=item["kind"],
                            message="音频文件不存在，无法播放")
            else:
                try:
                    # 同步播放只在本播放线程发生；其他线程可用 PlaySound(None, 0) 打断。
                    winsound.PlaySound(str(path), winsound.SND_FILENAME)
                except Exception as exc:
                    self._event("audio.error", code="playback_failed", kind=item["kind"],
                                message=f"音频播放失败：{exc}")
                finally:
                    # 确保同步返回，停止当前声音后才处理下一段。
                    winsound.PlaySound(None, 0)
            with self._condition:
                self._playing = None
            self._event("audio.finished", kind=item["kind"], generation=item["generation"])


class VoiceWorker:
    def __init__(self, writer: JsonlWriter, parent: ParentMonitor) -> None:
        self.writer = writer
        self.parent = parent
        self.shutdown = threading.Event()
        self.state_lock = threading.RLock()
        self.state = "idle"
        self.round_id = 0
        self.record_generation = 0
        self.record_stop = threading.Event()
        self.record_stop.set()
        self.record_thread: threading.Thread | None = None
        self.model = None
        self.model_name: str | None = None
        self.model_lock = threading.Lock()
        self.model_last_idle = time.monotonic()
        self.model_loading = False
        self.config = {"backend": "auto", "voice": "", "rate": 1.0, "asrModel": "small",
                       "maxRecordSec": 60, "computeType": "int8", "cpuThreads": 4,
                       "language": "zh", "timeoutSec": 30}
        self.player = AudioPlayer(writer, Path(__file__).resolve().parent / "sounds")
        try:
            from tts.tts_core import TTSCore
            self.tts = TTSCore(output_dir=tmp_dir())
        except Exception as exc:
            self.tts = None
            log("tts_import_failed", error=repr(exc))
        self.cleanup_thread = threading.Thread(target=self._cleanup_loop,
                                               name="voice-cleanup", daemon=True)
        self.cleanup_thread.start()

    def event(self, event_type: str, **payload) -> None:
        self.writer.send({"id": f"evt-voice-{now_ms()}-{threading.get_ident()}",
                          "type": event_type, "ts": now_ms(), "payload": payload})

    def set_state(self, state: str) -> None:
        with self.state_lock:
            self.state = state
        self.event("voice.state", state=state)

    def _cleanup_loop(self) -> None:
        while not self.shutdown.wait(5.0):
            with self.state_lock:
                busy = self.state != "idle" or self.model_loading
                active = time.monotonic() - self.model_last_idle < MODEL_IDLE_SEC
            if not busy and not active and self.model is not None:
                with self.model_lock:
                    if self.model is not None:
                        self.model = None
                        self.model_name = None
                        log("model_unloaded", reason="idle_10m")

    def _apply_config(self, params: dict) -> None:
        voice = params.get("voice")
        if isinstance(voice, dict):
            voice = voice.get("voice", voice)
        if isinstance(voice, dict):
            for key in ("backend", "voice", "rate", "asrModel", "maxRecordSec",
                        "computeType", "cpuThreads", "language", "timeoutSec"):
                if key in voice:
                    self.config[key] = voice[key]
        elif voice is not None:
            # 兼容直接传 voice 配置对象，不允许字符串覆盖整个配置。
            if isinstance(voice, str):
                self.config["voice"] = voice
        for key in ("backend", "voice", "rate", "asrModel", "maxRecordSec",
                    "computeType", "cpuThreads", "language", "timeoutSec"):
            if key in params:
                self.config[key] = params[key]
        try:
            self.config["maxRecordSec"] = max(1.0, min(300.0, float(self.config["maxRecordSec"])))
            self.config["rate"] = float(self.config["rate"])
            if not math.isfinite(self.config["rate"]):
                self.config["rate"] = 1.0
            self.config["rate"] = max(0.5, min(2.0, self.config["rate"]))
            self.config["cpuThreads"] = max(1, min(16, int(self.config["cpuThreads"])))
            self.config["timeoutSec"] = max(5.0, min(120.0, float(self.config["timeoutSec"])))
        except (TypeError, ValueError) as exc:
            raise WorkerError("invalid_params", f"语音配置数值无效：{exc}") from exc
        if self.config["backend"] not in {"auto", "sapi", "edge"}:
            raise WorkerError("invalid_params", "TTS backend 必须是 auto/sapi/edge")
        if self.tts is not None:
            self.tts.backend = self.config["backend"]
            self.tts.voice = str(self.config["voice"] or "")
            self.tts.rate = self.config["rate"]
            self.tts.edge_timeout = self.config["timeoutSec"]

    def _resolve_model(self) -> Path:
        name = str(self.config.get("asrModel", "small"))
        if not name or name in {".", ".."} or Path(name).name != name or "/" in name or "\\" in name:
            raise WorkerError("invalid_model", "ASR 模型名必须是 models 下的目录名")
        path = models_dir() / name
        if not path.is_dir():
            raise WorkerError("asr_model_missing",
                              f"未找到 ASR 模型：{path}。请先下载并校验模型。")
        manifest_path = Path(__file__).resolve().parent / "model-manifest.json"
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8")).get(name, {})
        except Exception as exc:
            raise WorkerError("asr_manifest_invalid", f"ASR 模型清单无法读取：{exc}") from exc
        files = manifest.get("files", {})
        if not files or not (path / "model.bin").is_file() or not (path / "config.json").is_file():
            raise WorkerError("asr_model_incomplete",
                              f"ASR 模型不完整：{path}（需要 model.bin 和 config.json）。")
        for filename, expected in files.items():
            candidate = path / filename
            if not candidate.is_file() or candidate.stat().st_size != int(expected["size"]):
                raise WorkerError("asr_model_incomplete", f"ASR 模型文件缺失或大小不符：{filename}")
            digest = hashlib.sha256()
            with candidate.open("rb") as stream:
                for block in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(block)
            if digest.hexdigest() != expected["sha256"]:
                raise WorkerError("asr_model_hash_mismatch", f"ASR 模型哈希不符：{filename}，请重新下载")
        return path

    def _load_model(self):
        with self.state_lock:
            self.model_loading = True
            self.set_state("loading_model")
            self.event("voice.model_loading", model=self.config["asrModel"])
        started = time.monotonic()
        try:
            path = self._resolve_model()
            with self.model_lock:
                if self.model is None or self.model_name != str(path):
                    try:
                        faster_whisper = importlib.import_module("faster_whisper")
                    except ImportError as exc:
                        raise WorkerError("asr_dependency_missing",
                                          "缺少 faster-whisper，请安装 runtime/requirements.txt") from exc
                    try:
                        model = faster_whisper.WhisperModel(
                            str(path), device="cpu", compute_type=str(self.config["computeType"]),
                            cpu_threads=self.config["cpuThreads"], local_files_only=True)
                    except Exception as exc:
                        raise WorkerError("asr_model_load_failed",
                                          f"ASR 模型加载失败：{exc}") from exc
                    self.model = model
                    self.model_name = str(path)
            self.model_last_idle = time.monotonic()
            self.event("voice.model_ready", model=self.model_name,
                       elapsedMs=int((time.monotonic() - started) * 1000))
            return self.model
        finally:
            with self.state_lock:
                self.model_loading = False

    def _record(self, generation: int, max_sec: float) -> None:
        wav_path: Path | None = None
        stream = None
        sound_file = None
        started = False
        try:
            try:
                sd = importlib.import_module("sounddevice")
                sf = importlib.import_module("soundfile")
                numpy = importlib.import_module("numpy")
            except ImportError as exc:
                raise WorkerError("record_dependency_missing",
                                  "录音依赖缺失，请安装 sounddevice/soundfile/numpy") from exc
            if generation != self.record_generation or self.record_stop.is_set():
                self.event("voice.cancelled", reason="released_while_loading", generation=generation)
                return
            if self.shutdown.is_set():
                return
            tmp_dir().mkdir(parents=True, exist_ok=True)
            wav_path = tmp_dir() / f"record-{os.getpid()}-{time.time_ns()}-{generation}.wav"
            try:
                sound_file = sf.SoundFile(str(wav_path), mode="w", samplerate=SAMPLE_RATE,
                                          channels=1, subtype="PCM_16")
                frames: list[bytes] = []

                def callback(indata, frame_count, time_info, status) -> None:
                    if status:
                        log("record_callback_status", status=str(status))
                    if self.record_stop.is_set() or generation != self.record_generation:
                        return
                    try:
                        pcm = (numpy.clip(indata[:, 0], -1.0, 1.0) * 32767).astype("<i2")
                        frames.append(pcm.tobytes())
                    except Exception as exc:
                        log("record_callback_error", error=repr(exc))

                stream = sd.RawInputStream(samplerate=SAMPLE_RATE, blocksize=1024,
                                           dtype="float32", channels=1, callback=callback)
                stream.start()
            except Exception as exc:
                raise WorkerError("mic_unavailable", f"无法启动麦克风：{exc}") from exc
            started = True
            self.record_stop.clear()
            self.set_state("recording")
            self.player.enqueue(str(self._sound_path("start")), "sound", generation)
            self.event("voice.recording", generation=generation, maxRecordSec=max_sec)
            # 事件等待使停止请求立即生效，不需要协议线程 sleep。
            if self.record_stop.wait(max_sec):
                if generation != self.record_generation:
                    return
            else:
                self.event("voice.max_record_time", generation=generation)
                self.record_stop.set()
            try:
                stream.stop()
                stream.close()
                stream = None
                # callback 已返回后写文件，避免 soundfile 跨线程并发写。
                for block in frames:
                    sound_file.write(block)
            except Exception as exc:
                raise WorkerError("record_failed", f"录音结束失败：{exc}") from exc
            finally:
                if sound_file is not None:
                    sound_file.close()
                    sound_file = None
            if generation != self.record_generation or self.shutdown.is_set():
                return
            self.record_stop.set()
            self.set_state("transcribing")
            self.player.enqueue(str(self._sound_path("stop")), "sound", generation)
            model = self._load_model()
            self.model_last_idle = time.monotonic()
            started_at = time.monotonic()
            self.event("voice.transcribing", generation=generation)
            try:
                segments, info = model.transcribe(
                    str(wav_path), language=str(self.config["language"] or None),
                    beam_size=5, vad_filter=True, condition_on_previous_text=False)
                text = "".join(segment.text for segment in segments).strip()
            except Exception as exc:
                raise WorkerError("asr_failed", f"语音识别失败：{exc}") from exc
            self.model_last_idle = time.monotonic()
            if generation != self.record_generation:
                self.event("voice.transcript_discarded", generation=generation, reason="stale")
                return
            self.event("voice.transcript", text=text, generation=generation,
                       language=getattr(info, "language", None),
                       durationSec=round(time.monotonic() - started_at, 3))
            if not text:
                raise WorkerError("empty_transcript", "没有识别到有效语音")
        except WorkerError as exc:
            if generation == self.record_generation:
                self.record_stop.set()
                self.set_state("failed")
                self.event("voice.error", code=exc.code, message=str(exc), generation=generation)
                if exc.code in {"mic_unavailable", "record_dependency_missing", "record_failed"}:
                    self.player.enqueue(str(self._sound_path("error")), "sound", generation)
                    self.player.enqueue(str(self._sound_path("stop")), "sound", generation)
        except Exception as exc:
            log("record_unexpected_error", error=repr(exc), traceback=traceback.format_exc(limit=5))
            if generation == self.record_generation:
                self.record_stop.set()
                self.set_state("failed")
                self.event("voice.error", code="record_failed", message=f"录音处理失败：{exc}",
                           generation=generation)
        finally:
            if stream is not None:
                try:
                    stream.stop()
                    stream.close()
                except Exception:
                    pass
            if sound_file is not None:
                try:
                    sound_file.close()
                except Exception:
                    pass
            if wav_path is not None:
                wav_path.unlink(missing_ok=True)
            if generation == self.record_generation and self.state in {"recording", "transcribing", "loading_model"}:
                self.set_state("idle")

    def _sound_path(self, name: str) -> Path:
        directory = Path(__file__).resolve().parent / "sounds"
        for suffix in (".wav", ".mp3"):
            candidate = directory / f"{name}{suffix}"
            if candidate.is_file():
                return candidate
        # 提示音缺失不应使录音失败；调用方会记录 audio_file_missing 事件。
        return directory / f"{name}.wav"

    def start_record(self, params: dict) -> dict:
        with self.state_lock:
            if self.state == "failed":
                raise WorkerError("mic_unavailable", "本次录音已失败，请先松开 CapsLock 再重试")
            if self.state == "loading_model":
                raise WorkerError("model_loading", "语音模型正在加载，请等待本次按压结束")
            if self.state == "recording":
                raise WorkerError("already_recording", "已经在录音中")
            self._apply_config(params)
            # 新 PTT 立即停止旧 TTS/提示音；旧合成结果通过 generation 丢弃。
            self.player.stop_all()
            if self.tts is not None:
                self.tts.cancel()
            self.record_stop.set()
            self.round_id += 1
            self.record_generation += 1
            generation = self.record_generation
            max_sec = self.config["maxRecordSec"]
            self.record_thread = threading.Thread(target=self._record, args=(generation, max_sec),
                                                  name=f"record-{generation}", daemon=True)
            self.record_thread.start()
            return {"accepted": True, "generation": generation}

    def stop_record(self, params: dict) -> dict:
        with self.state_lock:
            generation = params.get("generation", self.record_generation)
            was_active = self.state in {"loading_model", "recording", "transcribing"}
            self.record_stop.set()
            if not was_active:
                self.set_state("idle")
            return {"stopRequested": True, "generation": generation,
                    "state": self.state, "wasActive": was_active}

    def _speak(self, params: dict, preview: bool) -> dict:
        text = params.get("text")
        if not isinstance(text, str) or not text.strip():
            raise WorkerError("invalid_params", "text 必须是非空字符串")
        if len(text) > 20000:
            raise WorkerError("invalid_params", "TTS 文字不能超过 20000 字符")
        if self.tts is None:
            raise WorkerError("tts_unavailable", "TTS 核心加载失败")
        self._apply_config(params)
        generation = self.record_generation
        self.tts.reset_cancellation()

        def synthesize() -> None:
            path = None
            try:
                path, backend = self.tts.synthesize(text)
                if self.shutdown.is_set() or generation != self.record_generation:
                    return
                if not self.player.enqueue(path, "tts", generation):
                    path.unlink(missing_ok=True)
                    return
                self.event("tts.queued", backend=backend, preview=preview, generation=generation)
            except Exception as exc:
                if path is not None:
                    Path(path).unlink(missing_ok=True)
                if not self.shutdown.is_set() and generation == self.record_generation:
                    self.event("tts.error", message=f"TTS 失败：{exc}",
                               code="tts_failed", preview=preview)

        threading.Thread(target=synthesize, name="tts-synth", daemon=True).start()
        return {"accepted": True, "preview": preview, "generation": generation}

    def status(self) -> dict:
        with self.state_lock:
            tts_status = self.tts.status() if self.tts is not None else {"available": False}
            return {"state": self.state, "recording": self.state == "recording",
                    "modelLoaded": self.model is not None, "modelLoading": self.model_loading,
                    "modelName": self.model_name, "generation": self.record_generation,
                    "audio": self.player.status(), "tts": tts_status,
                    "soundsDir": str(Path(__file__).resolve().parent / "sounds")}

    def close(self) -> None:
        self.shutdown.set()
        self.record_stop.set()
        with self.state_lock:
            self.record_generation += 1
        thread = self.record_thread
        if thread is not None and thread.is_alive():
            thread.join(timeout=1.0)
        if self.tts is not None:
            self.tts.cancel()
        self.player.close()
        with self.model_lock:
            self.model = None


def dispatch(worker: VoiceWorker, request: dict) -> None:
    request_id = request.get("id")
    method = request.get("method")
    params = request.get("params", {})
    if not isinstance(params, dict):
        worker.writer.send({"id": request_id, "ok": False, "ts": now_ms(), "error": {
            "code": "invalid_params", "message": "params 必须是对象"}})
        return
    try:
        if method == "record.start":
            result = worker.start_record(params)
        elif method == "record.stop":
            result = worker.stop_record(params)
        elif method == "tts.speak":
            result = worker._speak(params, preview=False)
        elif method == "tts.preview":
            result = worker._speak(params, preview=True)
        elif method == "audio.stop":
            generation = worker.player.stop_all()
            if worker.tts is not None:
                worker.tts.cancel()
            result = {"stopped": True, "generation": generation}
        elif method == "status":
            result = worker.status()
        elif method == "shutdown":
            worker.writer.send({"id": request_id, "ok": True, "result": {"shuttingDown": True},
                                "ts": now_ms()})
            worker.shutdown.set()
            return
        else:
            raise WorkerError("unknown_method", f"未知方法：{method}")
        worker.writer.send({"id": request_id, "ok": True, "result": result, "ts": now_ms()})
    except WorkerError as exc:
        worker.writer.send({"id": request_id, "ok": False, "ts": now_ms(),
                            "error": {"code": exc.code, "message": str(exc)}})
    except Exception as exc:
        log("request_error", method=method, error=repr(exc))
        worker.writer.send({"id": request_id, "ok": False, "ts": now_ms(), "error": {
            "code": "internal_error", "message": f"语音请求处理失败：{exc}"}})


def main() -> int:
    writer = JsonlWriter()
    parent = ParentMonitor(PARENT_PID)
    worker = VoiceWorker(writer, parent)

    def heartbeat() -> None:
        while not worker.shutdown.wait(2.0):
            try:
                writer.send({"id": f"heartbeat-{now_ms()}", "type": "heartbeat", "ts": now_ms(),
                             "payload": {"pid": os.getpid()}})
            except (BrokenPipeError, OSError):
                worker.shutdown.set()
                return

    def stdin_loop() -> None:
        stream = getattr(sys.stdin, "buffer", sys.stdin)
        if stream is None:
            worker.shutdown.set()
            return
        try:
            while not worker.shutdown.is_set():
                raw = stream.readline(MAX_LINE + 1)
                if not raw:
                    worker.shutdown.set()
                    return
                if len(raw) > MAX_LINE:
                    log("protocol_error", reason="message_too_large", lineLength=len(raw))
                    writer.send({"id": None, "ok": False, "ts": now_ms(), "error": {
                        "code": "message_too_large", "message": "单条消息超过 8MB"}})
                    continue
                if not raw.strip():
                    continue
                try:
                    request = json.loads(raw.decode("utf-8"))
                    if not isinstance(request, dict) or not isinstance(request.get("method"), str):
                        raise ValueError("请求必须是带 method 的对象")
                except (ValueError, UnicodeDecodeError, json.JSONDecodeError):
                    log("protocol_error", reason="invalid_json", lineLength=len(raw),
                        preview=raw[:200].decode("utf-8", errors="replace"))
                    writer.send({"id": None, "ok": False, "ts": now_ms(), "error": {
                        "code": "invalid_json", "message": "无效的 JSONL 请求"}})
                    continue
                dispatch(worker, request)
        except (BrokenPipeError, OSError):
            worker.shutdown.set()
        except Exception:
            log("stdin_loop_error", traceback=traceback.format_exc(limit=5))
            worker.shutdown.set()

    def parent_watch() -> None:
        parent.closed.wait()
        worker.shutdown.set()

    threading.Thread(target=heartbeat, name="heartbeat", daemon=True).start()
    threading.Thread(target=stdin_loop, name="stdin", daemon=True).start()
    threading.Thread(target=parent_watch, name="parent-watch", daemon=True).start()
    log("ready", parentPid=PARENT_PID, state="idle")
    try:
        worker.shutdown.wait()
    finally:
        worker.close()
        log("stopped")
    return 0


PARENT_PID = 0
if __name__ == "__main__":
    try:
        PARENT_PID = int(os.environ.get("GAMEPET_PARENT_PID", "0") or os.getppid())
    except ValueError:
        PARENT_PID = 0
    raise SystemExit(main())
