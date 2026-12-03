"""真机录音回归：验证 InputStream(int16) + wave 写入能产出非空 WAV 并被 ASR 识别。

用真实麦克风录 2 秒，落盘后回读，再跑一遍 faster-whisper 的转写入口。
"""
import json
import pathlib
import sys
import threading
import time
import wave

ROOT = pathlib.Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "runtime"))

import importlib.util

spec = importlib.util.spec_from_file_location("voice_worker", ROOT / "runtime" / "voice_worker.py")
vw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vw)

import numpy
import sounddevice as sd
import soundfile as sf

SAMPLE_RATE = vw.SAMPLE_RATE
out = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else (ROOT / "tmp" / "live-record.wav"))
out.parent.mkdir(parents=True, exist_ok=True)

frames = []
status_log = []


def callback(indata, frame_count, time_info, status):
    if status:
        status_log.append(str(status))
    frames.append(indata.tobytes() if hasattr(indata, "tobytes") else bytes(indata))


print("默认输入设备:", sd.default.device)
stream = sd.InputStream(samplerate=SAMPLE_RATE, blocksize=1024, dtype="int16", channels=1, callback=callback)
stream.start()
time.sleep(2.0)
stream.stop()
stream.close()

raw = b"".join(frames)
print(f"采集块数={len(frames)} 字节数={len(raw)}")
assert raw, "回调没有拿到任何音频"

with wave.open(str(out), "wb") as w:
    w.setnchannels(1)
    w.setsampwidth(2)
    w.setframerate(SAMPLE_RATE)
    w.writeframes(raw)

audio, rate = sf.read(str(out), dtype="float32", always_2d=False)
print(f"WAV 回读: {len(audio)} 帧 @ {rate}Hz  文件大小={out.stat().st_size}B")
print(f"峰值={float(abs(audio).max()):.5f} 均值={float(abs(audio).mean()):.5f}")

# 跑一遍 faster-whisper 的真实入口，确认 PyAV 19 下没有 metadata_errors 问题
from faster_whisper import WhisperModel

model_dir = pathlib.Path(
    __import__("os").environ.get("APPDATA", ".")) / "GamePetCopilot" / "models" / "small"
model = WhisperModel(str(model_dir), device="cpu", compute_type="int8", cpu_threads=4, local_files_only=True)
segments, info = model.transcribe(audio, language="zh", beam_size=5, vad_filter=True, condition_on_previous_text=False)
text = "".join(s.text for s in segments).strip()
print(f"ASR 结果: {text!r}  语言={info.language} 时长={info.duration:.2f}s")
print("RESULT=" + json.dumps({
    "blocks": len(frames), "bytes": len(raw), "frames": len(audio),
    "peak": float(abs(audio).max()), "rms": float(abs(audio).mean()),
    "transcript": text, "statusWarnings": status_log[:3],
}, ensure_ascii=False))
