#!/usr/bin/env python3
"""独立版语音进程：JSONL stdio、唯一 winsound 播放者、录音/ASR/TTS。"""
from __future__ import annotations

import copy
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
import wave
from array import array
from collections import deque
from ctypes import wintypes
from pathlib import Path

MAX_LINE = 8 * 1024 * 1024
SAMPLE_RATE = 16000
MODEL_IDLE_SEC = 600
# 判定「没有收到人声」的峰值阈值。
# 实测本机麦克风底噪恰好是 1 个 int16 最低位（0.0031%），
# 正常说话能到 2.75%。取 0.5%（0.005）作分界：
#   0 < peak < 0.5%  = 设备链路是通的（底噪有微弱抖动，不是全零），只是没人说话；
#   peak == 0        = 设备/驱动层真的没数据，走 empty_audio 分支。
SILENCE_PEAK = 0.005


def now_ms() -> int:
    return time.time_ns() // 1_000_000


def resample_to_16k(samples, src_rate: int):
    """把采样率不是 16k 的音频线性插值重采样到 16k。

    faster-whisper 要求 16k 才能正常工作，而有些 Windows 端点只肯用
    自己的原生率采集。没有 scipy，用 numpy 线性插值：对 16k~48k 的
    语音识别精度足够（faster-whisper 内部还会做 mel 滤波）。

    numpy 不可用时退回标准库做线性插值，保证不因缺依赖整个链路崩掉。
    """
    if src_rate == SAMPLE_RATE or src_rate <= 0:
        return samples
    duration = len(samples) / float(src_rate)
    out_len = max(1, int(round(duration * SAMPLE_RATE)))
    try:
        import numpy as np
        x_old = np.arange(len(samples), dtype=np.float64)
        x_new = np.linspace(0, max(0, len(samples) - 1), out_len, dtype=np.float64)
        return np.interp(x_new, x_old, samples).astype(np.float32)
    except Exception as exc:
        log("resample_numpy_unavailable", error=repr(exc)[:120])
        return _resample_linear_py(samples, out_len)


def _resample_linear_py(samples, out_len: int):
    """纯 Python 线性插值重采样（numpy 不可用时的兜底）。"""
    total = len(samples)
    if total == 0:
        return samples
    result = []
    for i in range(out_len):
        pos = i * (total - 1) / max(1, out_len - 1) if out_len > 1 else 0.0
        lo = int(pos)
        hi = min(total - 1, lo + 1)
        frac = pos - lo
        result.append(samples[lo] * (1.0 - frac) + samples[hi] * frac)
    return result


def _peak_of(audio) -> float:
    """取音频峰值，兼容 numpy 数组和普通列表。"""
    if audio is None or len(audio) == 0:
        return 0.0
    try:
        return float(abs(audio).max())
    except (AttributeError, TypeError):
        return float(max(abs(float(v)) for v in audio))


def _level_envelope(samples, rate: int, buckets: int = 16) -> list[float]:
    """把音频切成若干段，返回每段的峰值。

    自检时把这段画成小柱状图，用户说话时能直接看到某一格跳起来，
    就知道自己有没有对准麦克风——这比一个笼统的「没有声音」有用得多。
    """
    total = len(samples)
    if total <= 0:
        return []
    buckets = max(1, min(buckets, total))
    step = total // buckets
    out: list[float] = []
    for i in range(buckets):
        chunk = samples[i * step:(i + 1) * step] if i < buckets - 1 else samples[i * step:]
        if not chunk:
            out.append(0.0)
            continue
        out.append(round(max(abs(v) for v in chunk) / 32768.0, 6))
    return out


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

    def enqueue(self, path: str, kind: str, generation: int, keep_existing: bool = False) -> bool:
        with self._condition:
            if self._closed:
                return False
            if kind == "tts" and not keep_existing:
                # 新一轮回答到来时，丢弃上一轮还没播的 TTS。
                # 分段朗读时传 keep_existing=True，否则同一次回答的后几段
                # 会把前面几段从队列里挤掉（听众只听到最后一句）。
                self._items = deque(item for item in self._items if item["kind"] != "tts")
            # 限长：只淘汰「提示音」，TTS 一律保留。
            # 原来是无差别限长 3 项，分段朗读时队列里会同时躺着好几段 TTS，
            # 那样会把已经排好的句子挤掉，只剩最后一句能播。
            while len(self._items) >= 12:
                index = next((i for i, item in enumerate(self._items) if item["kind"] != "tts"), None)
                if index is None:
                    break
                self._items.remove(self._items[index])
            self._items.append({"path": path, "kind": kind, "generation": generation})
            self._condition.notify_all()
            return True

    def drop_pending_tts(self) -> None:
        """丢掉队列里还没开始播的 TTS（正在播的那段放它播完）。"""
        with self._condition:
            self._items = deque(item for item in self._items if item["kind"] != "tts")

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
                idle = not self._items
            self._event("audio.finished", kind=item["kind"], generation=item["generation"])
            # 队列空了就是「声音全播完了」。
            # 主进程靠这个事件收起回答气泡：语音没念完时文字不能先消失。
            if idle:
                self._event("audio.idle")


class SpeechPipeline:
    """把主进程逐句送来的文字，边到边合成，并按原顺序播放。

    为什么要绕这一圈：
    Edge 合成一句要 1.5~2.4 秒，而模型生成一句通常更久（实测 2~4 秒）。
      · 串行合成：第 N 句要等前 N-1 句都合成完才播，句子越多积压越重；
      · 完全并发：谁先合成完谁先响，会出现「后一句先播」。
    所以这里用三件套：按序编号 → 并发合成（同时最多 2 段）→ 保序播放。
    收到的文字立刻编号入队，后台并发合成，播放时严格按编号出队，
    听到的顺序永远和模型说的一致。

    并发数卡在 2 是实测出来的：并发 3 时 8 段里出现过一次 6.8 秒的尖刺，
    并发 2 的 8 段全在 1.5~3.0 秒之间，没有尖刺。
    再加上模型生成一句本来就要 2~4 秒，2 个并发已经够把等待藏起来。
    每段还有独立超时（见 tts_core.EDGE_MIN_TIMEOUT），
    超时自动降级到本机 SAPI，绝不让一句话卡死整轮播报。
    """

    def __init__(self, tts, player, emit, max_inflight: int = 2) -> None:
        self.tts = tts
        self.player = player
        self.emit = emit
        self.max_inflight = max(1, int(max_inflight))
        self._cond = threading.Condition()
        # 每段存 (text, voice_snapshot)。音色必须随段落一起快照：
        # 以前只存文本，合成时读的是共享 self.tts.voice，用户在回答中途
        # 切换音色后，已入队未合成的段会读到新音色，一轮回答里两个声音混着播。
        self._segments: list[tuple[str, dict]] = []
        self._synth_cursor = 0
        self._play_cursor = 0
        self._ready: dict[int, tuple[str, str, int]] = {}
        self._failed: set[int] = set()
        self._inflight = 0
        self._generation = 0
        self._closed = False
        self._thread = threading.Thread(target=self._loop, name="speech", daemon=True)
        self._thread.start()

    def submit(self, text: str, voice_snapshot: dict | None = None) -> int:
        """提交一段要朗读的文字，返回它在队列里的序号（-1 表示空文本）。

        voice_snapshot 是该段合成时要用的音色配置；没有就沿用 tts 当前值。
        """
        text = (text or "").strip()
        if not text:
            return -1
        with self._cond:
            if self._closed:
                return -1
            self._segments.append((text, dict(voice_snapshot or {})))
            seq = len(self._segments) - 1
            self._cond.notify_all()
            return seq

    def reset(self) -> None:
        """丢掉还没播的段（新一轮提问时调用）。

        已经在合成的那一段不会去打断，但结果回来后会因代次不符被丢弃，
        不会插进新一轮的播报里。
        """
        with self._cond:
            self._generation += 1
            self._segments.clear()
            self._ready.clear()
            self._failed.clear()
            self._synth_cursor = 0
            self._play_cursor = 0
            self._cond.notify_all()

    def close(self) -> None:
        with self._cond:
            self._closed = True
            self._cond.notify_all()
        self._thread.join(timeout=1.0)

    # ---- 内部实现 ----
    def _loop(self) -> None:
        while True:
            with self._cond:
                self._flush_locked()
                can_dispatch = (self._synth_cursor < len(self._segments)
                                and self._inflight < self.max_inflight)
                if not can_dispatch and not self._closed:
                    self._cond.wait(0.2)
                    continue
                if self._closed:
                    return
                seq = self._synth_cursor
                text, voice_snapshot = self._segments[seq]
                self._synth_cursor += 1
                self._inflight += 1
                generation = self._generation
            threading.Thread(target=self._synth,
                             args=(seq, text, generation, voice_snapshot),
                             name=f"tts-{seq}", daemon=True).start()

    def _synth(self, seq: int, text: str, generation: int, voice_snapshot: dict | None = None) -> None:
        try:
            # 用浅拷贝套本段的音色快照：绝不能直接改共享 self.tts 的字段，
            # 否则并发合成的另一段会被本段的音色覆盖（就是「两个角色来回切」）。
            # 锁、Event、计数器等可变状态在浅拷贝里是共享的，序号仍唯一、取消仍生效。
            tts = self.tts
            if voice_snapshot:
                tts = copy.copy(self.tts)
                for key, value in voice_snapshot.items():
                    setattr(tts, key, value)
            path, backend = tts.synthesize(text)
        except Exception as exc:
            with self._cond:
                self._inflight -= 1
                stale = generation != self._generation
                if not stale:
                    self._failed.add(seq)
                self._cond.notify_all()
            if not stale:
                self.emit("tts.error", message=f"TTS 失败：{exc}", code="tts_failed", seq=seq)
            return
        stale = False
        with self._cond:
            self._inflight -= 1
            if generation != self._generation:
                stale = True
            else:
                self._ready[seq] = (path, backend, generation)
            self._cond.notify_all()
        if stale:
            # 这一段属于上一轮，直接丢掉音频文件。
            try:
                Path(path).unlink(missing_ok=True)
            except Exception:
                pass
            return
        with self._cond:
            self._flush_locked()
            self._cond.notify_all()

    def _flush_locked(self) -> None:
        """把已经合成好的段按序号交给播放器（调用方必须持有 _cond）。"""
        while True:
            if self._play_cursor in self._failed:
                self._failed.discard(self._play_cursor)
                self._play_cursor += 1
                continue
            item = self._ready.pop(self._play_cursor, None)
            if item is None:
                return
            path, backend, generation = item
            self._play_cursor += 1
            if not self.player.enqueue(path, "tts", generation, keep_existing=True):
                try:
                    Path(path).unlink(missing_ok=True)
                except Exception:
                    pass
                continue
            self.emit("tts.queued", backend=backend, segments=1, seq=self._play_cursor - 1)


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
                       "language": "zh", "timeoutSec": 30, "inputDevice": ""}
        self.player = AudioPlayer(writer, Path(__file__).resolve().parent / "sounds")
        self.split_for_speech = None
        self.pipeline = None
        try:
            from tts.tts_core import TTSCore, split_for_speech
            self.tts = TTSCore(output_dir=tmp_dir())
            self.split_for_speech = split_for_speech
            # 播报管线：主进程逐句送进来，这里并发合成、按序播放。
            self.pipeline = SpeechPipeline(self.tts, self.player,
                                           lambda event_type, **payload: self.event(event_type, **payload))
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
                        "computeType", "cpuThreads", "language", "timeoutSec", "inputDevice"):
                if key in voice:
                    self.config[key] = voice[key]
        elif voice is not None:
            # 兼容直接传 voice 配置对象，不允许字符串覆盖整个配置。
            if isinstance(voice, str):
                self.config["voice"] = voice
        for key in ("backend", "voice", "rate", "asrModel", "maxRecordSec",
                    "computeType", "cpuThreads", "language", "timeoutSec", "inputDevice"):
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
            self.tts.voice = str(self.config["voice"] or "") or "Xiaoxiao"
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
        wav_file = None
        started = False
        try:
            try:
                sd = importlib.import_module("sounddevice")
                sf = importlib.import_module("soundfile")
            except ImportError as exc:
                raise WorkerError("record_dependency_missing",
                                  "录音依赖缺失，请安装 sounddevice/soundfile") from exc
            if generation != self.record_generation or self.record_stop.is_set():
                self.event("voice.cancelled", reason="released_while_loading", generation=generation)
                return
            if self.shutdown.is_set():
                return
            tmp_dir().mkdir(parents=True, exist_ok=True)
            wav_path = tmp_dir() / f"record-{os.getpid()}-{time.time_ns()}-{generation}.wav"
            try:
                # 用标准库 wave 写 WAV：sf.SoundFile.write() 只接受 numpy 数组，
                # 而录音回调拿到的是 16 位小端原始字节，只有 wave.writeframes 能直接写。
                wav_file = wave.open(str(wav_path), "wb")
                wav_file.setnchannels(1)
                wav_file.setsampwidth(2)
                wav_file.setframerate(SAMPLE_RATE)
                frames: list[bytes] = []
                actual_rate = SAMPLE_RATE

                def callback(indata, frame_count, time_info, status) -> None:
                    if status:
                        log("record_callback_status", status=str(status))
                    if self.record_stop.is_set() or generation != self.record_generation:
                        return
                    try:
                        # InputStream(dtype="int16") 交回来的就是 16 位小端 PCM，
                        # 直接取字节即可。这里绝不能再按 float 数组做 [:, 0] 切片：
                        # RawInputStream 的原始缓冲区不支持 numpy 索引，
                        # 那样写每帧都会抛 TypeError，WAV 最终是空的。
                        frames.append(indata.tobytes() if hasattr(indata, "tobytes") else bytes(indata))
                    except Exception as exc:
                        log("record_callback_error", error=repr(exc))

                stream, actual_rate = self._open_input_stream(sd, callback, self.config.get("inputDevice"))
                # WAV 头里写实际采样率，ASR 阶段再统一重采样到 16k。
                wav_file.setframerate(actual_rate)
                stream.start()
            except WorkerError:
                raise
            except Exception as exc:
                raise WorkerError("mic_unavailable", f"无法启动麦克风：{exc}") from exc
            started = True
            self.set_state("recording")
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
                # callback 已返回后写文件，避免跨线程并发写。
                if not frames:
                    raise WorkerError("empty_audio",
                                      "没有采集到麦克风数据，请检查输入设备是否被占用")
                wav_file.writeframes(b"".join(frames))
            except WorkerError:
                raise
            except Exception as exc:
                raise WorkerError("record_failed", f"录音结束失败：{exc}") from exc
            finally:
                if wav_file is not None:
                    try:
                        wav_file.close()
                    except Exception:
                        pass
                    wav_file = None
            # 电平用「录音时采集到的原始字节」判断，而不是回读 WAV：
            # 回读环节一旦出问题（比如写盘失败），信号就丢了，
            # 那样会被误报成「没听到声音」，掩盖真正的故障。
            raw_bytes = b"".join(frames)
            raw_samples = array("h")
            raw_samples.frombytes(raw_bytes[:len(raw_bytes) - (len(raw_bytes) % 2)])
            raw_peak = (max(abs(v) for v in raw_samples) / 32768.0) if raw_samples else 0.0
            if raw_peak <= 0.0:
                raise WorkerError("empty_audio",
                                  "没有采集到麦克风数据，请检查输入设备是否被占用")
            if raw_peak < SILENCE_PEAK:
                self.event("voice.recording_level", generation=generation, peak=round(raw_peak, 6))
                raise WorkerError(
                    "no_speech_signal",
                    f"没有检测到声音（峰值 {raw_peak * 100:.3f}%）："
                    "请确认对着麦克风说话，并检查 Windows 输入设备的静音开关与音量")
            if generation != self.record_generation or self.shutdown.is_set():
                return
            self.record_stop.set()
            self.set_state("transcribing")
            model = self._load_model()
            if generation != self.record_generation or self.shutdown.is_set():
                self.event("voice.transcript_discarded", generation=generation, reason="superseded")
                return
            self.model_last_idle = time.monotonic()
            started_at = time.monotonic()
            self.event("voice.transcribing", generation=generation)
            try:
                # 自己读 WAV 交给 transcribe：faster-whisper 自带的 av.open 解码
                # 在 PyAV 19 上会因为 metadata_errors 参数被移除而直接抛 TypeError。
                # 录音本身是单声道 PCM，直接转 numpy 最稳，也省掉一次解码。
                audio, file_rate = sf.read(str(wav_path), dtype="float32", always_2d=False)
                # 统一成 numpy 数组：sf.read 正常返回 ndarray，
                # 但 abs().max() 这类写法对 list 不成立，转一下更稳。
                # numpy 缺失时退回纯 Python 列表，后面用 abs() 逐元素算峰值。
                if not hasattr(audio, "max"):
                    try:
                        import numpy as np
                        audio = np.asarray(audio, dtype="float32")
                    except Exception:
                        audio = [float(v) for v in audio]
                # 有些端点只肯用原生率采集（WASAPI 会拒 16k），这里统一重采样到 16k。
                if int(file_rate) != SAMPLE_RATE:
                    audio = resample_to_16k(audio, int(file_rate))
                    log("audio_resampled", fromRate=int(file_rate), toRate=SAMPLE_RATE,
                        samples=len(audio))
                # 录音阶段已经查过电平了，这里只做兜底：
                # 万一重采样把信号抹平了，也不要让用户去面对
                # 「没有识别到有效语音」这种没法排查的提示。
                peak = _peak_of(audio)
                if peak < SILENCE_PEAK / 2:
                    self.event("voice.recording_level", generation=generation,
                               peak=round(peak, 6), sampleRate=int(file_rate))
                    raise WorkerError(
                        "no_speech_signal",
                        f"没有检测到声音（峰值 {peak * 100:.2f}%）："
                        "请确认对着麦克风说话，并检查 Windows 输入设备的静音开关与音量")
                segments, info = model.transcribe(
                    audio, language=str(self.config["language"] or None),
                    beam_size=5, vad_filter=True, condition_on_previous_text=False)
                text = "".join(segment.text for segment in segments).strip()
            except WorkerError:
                raise
            except Exception as exc:
                raise WorkerError("asr_failed", f"语音识别失败：{exc}") from exc
            self.model_last_idle = time.monotonic()
            if generation != self.record_generation:
                self.event("voice.transcript_discarded", generation=generation, reason="stale")
                return
            if not text:
                raise WorkerError("empty_transcript", "没有识别到有效语音")
            self.player.enqueue(str(self._sound_path("complete")), "sound", generation)
            self.event("voice.transcript", text=text, generation=generation,
                       language=getattr(info, "language", None),
                       durationSec=round(time.monotonic() - started_at, 3))
            log("transcript_ready", generation=generation, characters=len(text),
                durationSec=round(time.monotonic() - started_at, 3))
        except WorkerError as exc:
            if generation == self.record_generation:
                self.record_stop.set()
                self.set_state("failed")
                self.event("voice.error", code=exc.code, message=str(exc), generation=generation)
                if exc.code in {"mic_unavailable", "record_dependency_missing", "record_failed"}:
                    self.player.enqueue(str(self._sound_path("error")), "sound", generation)
                elif exc.code == "no_speech_signal":
                    # 「没听到声音」不是设备故障，播「完成」音让用户知道流程走完了，
                    # 不响错误音（错误音会让人误以为软件坏了）。
                    self.player.enqueue(str(self._sound_path("complete")), "sound", generation)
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
            if wav_file is not None:
                try:
                    wav_file.close()
                except Exception:
                    pass
            if wav_path is not None:
                wav_path.unlink(missing_ok=True)
            # 失败态必须复位为 idle：否则一次麦克风失败后，
            # start_record 会一直拒绝，语音功能被永久锁死。
            if generation == self.record_generation and self.state != "idle":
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
                # 上一次失败留下的状态不能锁死语音：这里直接复位后允许重试。
                self.state = "idle"
            if self.state == "recording":
                raise WorkerError("already_recording", "已经在录音中")
            self._apply_config(params)
            # 新 PTT 立即停止旧 TTS/提示音；旧合成结果通过 generation 丢弃。
            self.player.stop_all()
            if self.tts is not None:
                self.tts.cancel()
            if self.pipeline is not None:
                self.pipeline.reset()
            self.record_stop.clear()
            self.round_id += 1
            self.record_generation += 1
            generation = self.record_generation
            max_sec = self.config["maxRecordSec"]
            # 按下音在协议线程里立刻播放：录音线程首次要 import sounddevice，
            # 冷启动可能耗时 1~2 秒，提示音若等线程就绪会让人以为按键没生效。
            self.player.enqueue(str(self._sound_path("start")), "sound", generation)
            self.set_state("starting")
            self.record_thread = threading.Thread(target=self._record, args=(generation, max_sec),
                                                  name=f"record-{generation}", daemon=True)
            self.record_thread.start()
            return {"accepted": True, "generation": generation}

    def stop_record(self, params: dict) -> dict:
        with self.state_lock:
            generation = params.get("generation", self.record_generation)
            was_active = self.state in {"starting", "loading_model", "recording", "transcribing"}
            if was_active:
                # 松开音与旧版三段音语义对齐：按下-咔 / 松开-高低 / 出字-上扬。
                # 先入队再置停止标志，保证顺序是「start → stop → complete」。
                self.player.enqueue(str(self._sound_path("stop")), "sound", generation)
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
        if self.tts is None or self.pipeline is None:
            raise WorkerError("tts_unavailable", "TTS 核心加载失败")
        self._apply_config(params)
        # 取消标记只挡「还没开始的合成」，所以新一轮播报要清掉它。
        self.tts.reset_cancellation()
        # 切句后逐段提交：管线会并发合成、按原顺序播放。
        # 增量模式送来的是模型刚吐出的一句，本来就是完整句子，
        # 再切一次只是防止极长的句子拖慢首段。
        segments = self.split_for_speech(text) if self.split_for_speech else [text]
        if not segments:
            raise WorkerError("invalid_params", "没有可朗读的文字")
        # 提交这一段时就把音色定死（含后端、语速），后续即便用户切音色，
        # 本轮已入队的段也不会被改写。TTSCore 合成只需要这几个字段。
        tts = self.tts
        voice_snapshot = {
            "backend": tts.backend, "voice": tts.voice, "rate": tts.rate,
            "volume": tts.volume, "edge_timeout": tts.edge_timeout,
        }
        seqs = [self.pipeline.submit(segment, voice_snapshot) for segment in segments]
        seqs = [seq for seq in seqs if seq >= 0]
        if not seqs:
            raise WorkerError("invalid_params", "没有可朗读的文字")
        return {"accepted": True, "preview": preview, "segments": len(seqs),
                "firstSeq": seqs[0]}

    def _resolve_input_device(self, sd, device):
        """把配置里的设备标识解析成 sounddevice 设备号；解析不了就用系统默认。"""
        if device in (None, "", "auto"):
            return None
        try:
            index = int(str(device).strip())
        except (TypeError, ValueError):
            index = None
        if index is not None:
            try:
                sd.query_devices(index, "input")
                return index
            except Exception:
                return None
        try:
            wanted = str(device).strip().lower()
            hits = []
            for i, info in enumerate(sd.query_devices()):
                if info.get("max_input_channels", 0) > 0 and wanted in str(info.get("name", "")).lower():
                    hits.append((i, info))
            if hits:
                # 同一个物理麦克风会在多个 Host API 下重复出现（MME/WASAPI/DirectSound），
                # 实测「G733」能命中 3 个。必须挑一个真正能用的：
                # 优先原生率就是 16k 的（省掉重采样、延迟最低），
                # 其次挑 channels 最少的（立体声端点的左右声道可能是不同的源）。
                hits.sort(key=lambda pair: (
                    0 if int(pair[1].get("default_samplerate") or 0) == SAMPLE_RATE else 1,
                    int(pair[1].get("max_input_channels") or 0),
                    pair[0],
                ))
                if len(hits) > 1:
                    log("input_device_name_matched_multiple",
                        wanted=wanted, picked=hits[0][0],
                        candidates=[h[0] for h in hits])
                return hits[0][0]
        except Exception:
            pass
        return None

    def _open_input_stream(self, sd, callback, device=None):
        """打开输入流，返回 (stream, actual_rate)。

        采样率不能写死 16k：Windows 的 WASAPI 端点只接受自己的原生率
        （实测 G733 的 WASAPI 端点报 "Invalid sample rate"），
        直接抛错会让整个语音功能不可用。所以策略是：
          ① 先按 ASR 需要的 16k 试（大多数端点支持，且省掉重采样）；
          ② 失败就用该端点的原生率打开，采完在软件里重采样到 16k。
        """
        resolved = self._resolve_input_device(sd, device)
        kwargs = {"blocksize": 1024, "dtype": "int16",
                  "channels": 1, "callback": callback}
        if resolved is not None:
            kwargs["device"] = resolved
        last_error: Exception | None = None
        for rate in (SAMPLE_RATE, self._native_rate(sd, resolved)):
            if not rate:
                continue
            try:
                return sd.InputStream(samplerate=rate, **kwargs), rate
            except Exception as exc:
                last_error = exc
                log("input_stream_rate_fallback", rate=rate, error=str(exc)[:120])
        raise WorkerError("mic_unavailable", f"无法启动麦克风：{last_error}")

    @staticmethod
    def _native_rate(sd, device) -> int:
        """取该端点的原生采样率（拿不到就回 0，表示没有备选）。

        device 为 None 表示走系统默认输入设备，这时要查默认设备自己的
        原生率——否则 16k 打开失败后就没有备选可退，语音功能直接不可用。
        """
        try:
            index = device
            if index is None:
                index = int(sd.default.device[0])
            info = sd.query_devices(index, "input")
            return int(info.get("default_samplerate") or 0)
        except Exception:
            return 0

    def mic_test(self, params: dict) -> dict:
        """麦克风自检：走和正式录音完全一样的采集链路，回读电平。

        关键在于分清三种情况，不能一律报「没有声音」：
          ① 全零          → 设备/驱动层没数据（端点被占用、驱动异常）
          ② 只有底噪      → 链路是通的，只是这 2 秒没人说话（底噪实测约 0.003%）
          ③ 有明显起伏    → 麦克风正常工作
        所以除了峰值，还要返回按时间分段的电平包络：用户说话时能看到
        某一格跳起来，才知道自己到底有没有对着麦克风。
        """
        try:
            seconds = float(params.get("seconds", 2.0))
        except (TypeError, ValueError):
            seconds = 2.0
        seconds = max(0.5, min(10.0, seconds))
        try:
            sd = importlib.import_module("sounddevice")
        except ImportError as exc:
            raise WorkerError("record_dependency_missing", "缺少 sounddevice 依赖") from exc
        frames = []

        def callback(indata, frame_count, time_info, status) -> None:
            frames.append(indata.tobytes() if hasattr(indata, "tobytes") else bytes(indata))

        try:
            stream, actual_rate = self._open_input_stream(sd, callback, self.config.get("inputDevice"))
            stream.start()
            time.sleep(seconds)
            stream.stop()
            stream.close()
        except WorkerError:
            raise
        except Exception as exc:
            raise WorkerError("mic_unavailable", f"无法启动麦克风：{exc}") from exc
        raw = b"".join(frames)
        if not raw:
            return {"ok": False, "peak": 0.0, "rms": 0.0, "bytes": 0, "levels": [],
                    "message": "没有采集到任何音频数据：输入设备可能被其他程序占用"}
        samples = array("h")
        samples.frombytes(raw[:len(raw) - (len(raw) % 2)])
        if not samples:
            return {"ok": False, "peak": 0.0, "rms": 0.0, "bytes": len(raw), "levels": [],
                    "message": "采集到的音频为空"}
        peak = max(abs(v) for v in samples) / 32768.0
        rms = (sum(v * v for v in samples) / len(samples)) ** 0.5 / 32768.0
        levels = _level_envelope(samples, actual_rate, buckets=16)
        if peak <= 0.0:
            message = ("采集到的全是 0：输入端点没有数据。"
                       "请在「设置 → 系统 → 声音 → 输入」里确认选对了设备，"
                       "并关闭正在占用麦克风的程序（游戏/语音/录屏）。")
            ok = False
        elif peak < SILENCE_PEAK:
            # 底噪有微弱抖动 = 采集链路是通的，只是没收到人声。
            message = (f"设备链路正常，但没收到声音（峰值 {peak * 100:.3f}%，"
                       "只有底噪）：请在录音期间对着麦克风说话，"
                       "并检查 Windows 输入设备是否静音、输入音量是否太低。")
            ok = True
        elif peak < 0.03:
            message = (f"声音偏小（峰值 {peak * 100:.2f}%）：说话离麦克风近一点，"
                       "或把 Windows 的输入音量调高。")
            ok = True
        else:
            message = f"麦克风正常（峰值 {peak * 100:.1f}%，均方根 {rms * 100:.2f}%）"
            ok = True
        return {"ok": ok, "peak": peak, "rms": rms, "bytes": len(raw),
                "sampleRate": actual_rate, "levels": levels,
                "durationSec": round(len(raw) / 2 / actual_rate, 2), "message": message}

    def mic_devices(self, params: dict) -> dict:
        """列出所有输入设备并逐个实测电平。

        必须和正式录音走完全一样的采样策略（16k 优先、失败回退原生率），
        否则会出现「扫描说这个设备有信号、实际用它录音却打不开」的错位。
        另外标出哪个是系统默认设备、每个设备属于哪个 Host API，
        免得用户在十几个重复条目里猜。
        """
        try:
            sd = importlib.import_module("sounddevice")
        except ImportError as exc:
            raise WorkerError("record_dependency_missing", "缺少 sounddevice 依赖") from exc
        try:
            seconds = float(params.get("seconds", 0.8))
        except (TypeError, ValueError):
            seconds = 0.8
        seconds = max(0.3, min(3.0, seconds))
        devices = []
        try:
            infos = list(sd.query_devices())
        except Exception as exc:
            raise WorkerError("mic_unavailable", f"无法枚举音频设备：{exc}") from exc
        api_names = {}
        try:
            for api in sd.query_hostapis():
                api_names[int(api.get("index", -1))] = str(api.get("name", ""))
        except Exception:
            pass
        try:
            default_in = int(sd.default.device[0])
        except Exception:
            default_in = -1
        for index, info in enumerate(infos):
            if int(info.get("max_input_channels", 0)) <= 0:
                continue
            entry = {"index": index, "name": str(info.get("name", "")),
                     "api": api_names.get(int(info.get("hostapi", -1)), ""),
                     "isDefault": index == default_in,
                     "nativeRate": int(info.get("default_samplerate") or 0),
                     "peak": None, "rate": None, "error": None}
            frames = []

            def callback(indata, frame_count, time_info, status, sink=frames) -> None:
                sink.append(indata.tobytes() if hasattr(indata, "tobytes") else bytes(indata))

            try:
                # 与正式录音一致：先试 16k，再退到该端点的原生率。
                stream, rate = self._open_input_stream(sd, callback, str(index))
                entry["rate"] = rate
                stream.start()
                time.sleep(seconds)
                stream.stop()
                stream.close()
                raw = b"".join(frames)
                samples = array("h")
                samples.frombytes(raw[:len(raw) - (len(raw) % 2)])
                entry["peak"] = (max(abs(v) for v in samples) / 32768.0) if samples else 0.0
            except Exception as exc:
                entry["error"] = str(exc)[:140]
            devices.append(entry)
        return {"devices": devices, "defaultIndex": default_in}

    def warmup(self, params: dict) -> dict:
        """提前把录音依赖 import 进来：首次按键不必等 1~2 秒的 portaudio 加载。

        同时预热 TTS：edge_tts 首次 import 要 687ms，ffmpeg 首次定位也要几十毫秒。
        不预热的话，用户第一次听到回答时会额外干等将近一秒。

        Edge 连接预热放在后台线程里做：它要发一次真实网络请求（最慢 7 秒），
        不能把协议线程堵住——按键提问的请求还排在后面。
        """
        try:
            sd = importlib.import_module("sounddevice")
            importlib.import_module("soundfile")
        except Exception as exc:
            raise WorkerError("warmup_failed", f"录音依赖预热失败：{exc}") from exc
        # 主进程会把当前语音配置带过来：预热要用用户实际选的后端，
        # 选了本机 SAPI 就不该去联网握手。
        try:
            self._apply_config(params)
        except WorkerError:
            pass
        devices = []
        try:
            devices = [str(d.get("name", "")) for d in sd.query_devices()]
        except Exception:
            devices = []
        tts_warmed = False
        if self.tts is not None:
            try:
                importlib.import_module("edge_tts")
                importlib.import_module("imageio_ffmpeg")
                importlib.import_module("imageio_ffmpeg").get_ffmpeg_exe()
                tts_warmed = True
            except Exception as exc:
                log("tts_warmup_failed", error=repr(exc))
            if tts_warmed and self.tts.backend != "sapi":
                def warm_edge() -> None:
                    try:
                        ok = self.tts.warm_connection(self.tts.backend)
                        log("tts_connection_warmed", ok=ok)
                    except Exception as exc:
                        log("tts_connection_warm_failed", error=repr(exc))
                threading.Thread(target=warm_edge, name="tts-warm", daemon=True).start()
        return {"ok": True, "deviceCount": len(devices), "ttsWarmed": tts_warmed}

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
        if self.pipeline is not None:
            self.pipeline.close()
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
        elif method == "warmup":
            result = worker.warmup(params)
        elif method == "mic.test":
            result = worker.mic_test(params)
        elif method == "mic.devices":
            result = worker.mic_devices(params)
        elif method == "tts.speak":
            result = worker._speak(params, preview=False)
        elif method == "tts.preview":
            result = worker._speak(params, preview=True)
        elif method == "audio.stop":
            generation = worker.player.stop_all()
            if worker.tts is not None:
                worker.tts.cancel()
            if worker.pipeline is not None:
                worker.pipeline.reset()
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
