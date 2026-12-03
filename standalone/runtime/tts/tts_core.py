#!/usr/bin/env python3
"""无 DSH 依赖的 TTS 核心：SAPI 优先，Edge 在线合成后统一转为 WAV。"""
from __future__ import annotations

import math
import os
import re
import subprocess
import threading
import time
from pathlib import Path

SAPI_RATE_TABLE = ((0.8, -2), (1.0, 0), (1.2, 1), (1.5, 3), (2.0, 5))
EDGE_VOICES = {
    "huihui": "zh-CN-HuihuiNeural",
    "xiaoxiao": "zh-CN-XiaoxiaoNeural",
    "xiaoyi": "zh-CN-XiaoyiNeural",
    "yunjian": "zh-CN-YunjianNeural",
    "yunxi": "zh-CN-YunxiNeural",
    "yunxia": "zh-CN-YunxiaNeural",
    "yunyang": "zh-CN-YunyangNeural",
    "xiaobei": "zh-CN-liaoning-XiaobeiNeural",
    "xiaoni": "zh-CN-shaanxi-XiaoniNeural",
}
VOICE_ALIASES = {
    "晓晓": "xiaoxiao", "晓伊": "xiaoyi", "晓北": "xiaobei", "晓妮": "xiaoni",
    "云健": "yunjian", "云希": "yunxi", "云霞": "yunxia", "云扬": "yunyang",
    "慧慧": "huihui", "娜娜": "nana",
}


def sapi_rate(rate: float) -> int:
    """规划中的实测近似查找表；不是线性换算。"""
    try:
        value = float(rate)
    except (TypeError, ValueError):
        value = 1.0
    if not math.isfinite(value):
        value = 1.0
    return min(SAPI_RATE_TABLE, key=lambda item: abs(item[0] - value))[1]


def edge_rate(rate: float) -> str:
    try:
        value = float(rate)
    except (TypeError, ValueError):
        value = 1.0
    if not math.isfinite(value):
        value = 1.0
    return f"{round((value - 1.0) * 100):+d}%"


def clean_for_speech(text: str) -> str:
    if not text:
        return ""
    text = re.sub(r"(?m)^\s{0,3}#{1,6}\s*", "", text)
    text = text.replace("**", "").replace("__", "").replace("`", "")
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(r"(?m)^\s*[-*+]\s+", "", text)
    text = re.sub(r"(?m)^\s*\d+\.\s+", "", text)
    text = re.sub(r"\n\s*\n+", "。", text)
    text = re.sub(r"(?<!。)\n(?!。)", "，", text)
    text = re.sub(r"[ \t]+", " ", text)
    text = re.sub(r"。{2,}", "。", text)
    return re.sub(r"，{2,}", "，", text).strip()


def _edge_voice(name: str) -> str:
    raw = (name or "").strip()
    token = VOICE_ALIASES.get(raw, raw).lower()
    if token in EDGE_VOICES:
        return EDGE_VOICES[token]
    if re.fullmatch(r"[a-z]{2}-[A-Z]{2}-[A-Za-z]+Neural", raw):
        return raw
    return "zh-CN-XiaoxiaoNeural"


class TTSCore:
    """业务只调用 synthesize()；返回 (实际 WAV 路径, 后端名)。"""

    def __init__(self, config: dict | None = None, output_dir: str | Path | None = None) -> None:
        cfg = config or {}
        self.backend = str(cfg.get("backend", "auto") or "auto")
        self.voice = str(cfg.get("voice", "") or "")
        self.rate = float(cfg.get("rate", 1.0))
        self.volume = max(0, min(100, int(cfg.get("volume", 100))))
        self.edge_timeout = max(5.0, float(cfg.get("timeoutSec", 30)))
        self.output_dir = Path(output_dir) if output_dir else Path(
            os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))) / "GamePetCopilot" / "tmp"
        self._lock = threading.Lock()
        self._seq = 0
        self._cancelled = threading.Event()
        self._sapi_state: bool | None = None
        self._edge_state: bool | None = None

    def cancel(self) -> None:
        """阻止尚未开始的合成；已进入的网络请求由超时/进程退出收尾。"""
        self._cancelled.set()

    def reset_cancellation(self) -> None:
        self._cancelled.clear()

    def _new_path(self, suffix: str) -> Path:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self._seq += 1
        return self.output_dir / f"tts-{os.getpid()}-{time.time_ns()}-{self._seq}{suffix}"

    def _sapi_available(self) -> bool:
        if self._sapi_state is None:
            try:
                import win32com.client  # noqa: F401
                self._sapi_state = True
            except ImportError:
                self._sapi_state = False
        return self._sapi_state

    def _sapi_synthesize(self, text: str) -> str:
        import win32com.client

        voice = win32com.client.Dispatch("SAPI.SpVoice")
        selected = None
        hint = VOICE_ALIASES.get(self.voice, self.voice).lower()
        fallback = None
        for token in voice.GetVoices():
            desc = str(token.GetDescription() or "")
            low = desc.lower()
            if "online" in low or "在线" in desc:
                continue
            if fallback is None:
                fallback = token
            is_cn = ("zh-cn" in low or "chinese" in low or "中文" in desc or
                     any(zh in desc for zh in VOICE_ALIASES))
            if hint and (hint in low or any(zh == self.voice for zh in VOICE_ALIASES)):
                if not is_cn or selected is None:
                    selected = token
                    if is_cn:
                        break
        selected = selected or fallback
        if selected is not None:
            voice.Voice = selected
        voice.Rate = sapi_rate(self.rate)
        voice.Volume = self.volume
        path = self._new_path(".wav")
        stream = win32com.client.Dispatch("SAPI.SpFileStream")
        stream.Open(str(path), 3)  # SSFM_CREATEFORWRITE
        try:
            voice.AudioOutputStream = stream
            voice.Speak(text, 0)  # SVSFDefault，同步生成完整 WAV
        finally:
            voice.AudioOutputStream = None
            stream.Close()
        return str(path)

    def _edge_available(self) -> bool:
        if self._edge_state is None:
            try:
                import edge_tts  # noqa: F401
                self._edge_state = True
            except ImportError:
                self._edge_state = False
        return self._edge_state

    def _edge_synthesize(self, text: str) -> str:
        import asyncio
        import edge_tts

        mp3 = self._new_path(".mp3")
        wav = mp3.with_suffix(".wav")

        async def save() -> None:
            communicate = edge_tts.Communicate(
                text, _edge_voice(self.voice), rate=edge_rate(self.rate),
                volume=f"{self.volume - 100:+d}%")
            await asyncio.wait_for(communicate.save(str(mp3)), timeout=self.edge_timeout)

        asyncio.run(save())
        try:
            import imageio_ffmpeg
            ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
            completed = subprocess.run(
                [ffmpeg, "-y", "-loglevel", "error", "-i", str(mp3), "-ac", "1",
                 "-ar", "24000", "-c:a", "pcm_s16le", str(wav)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                timeout=self.edge_timeout, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
            if completed.returncode != 0:
                raise RuntimeError("ffmpeg 转码失败：" +
                                   completed.stderr.decode("utf-8", errors="replace")[-300:])
            return str(wav)
        finally:
            mp3.unlink(missing_ok=True)

    def synthesize(self, text: str) -> tuple[str, str]:
        text = clean_for_speech(text)
        if not text:
            raise ValueError("没有可朗读的文字")
        if not math.isfinite(self.rate):
            self.rate = 1.0
        if self.backend not in {"auto", "sapi", "edge"}:
            raise ValueError(f"未知 TTS 后端：{self.backend}")
        # SAPI 合成是 COM 调用，串行执行避免同线程/跨线程初始化问题。
        with self._lock:
            if self._cancelled.is_set():
                raise RuntimeError("TTS 已取消")
            errors: list[str] = []
            # auto 与显式 edge 失败都回退 SAPI；显式 sapi 失败不偷偷联网。
            order = ["sapi"] if self.backend == "sapi" else (
                ["edge", "sapi"] if self.backend == "edge" else ["sapi", "edge"])
            for name in order:
                if self._cancelled.is_set():
                    raise RuntimeError("TTS 已取消")
                try:
                    if name == "sapi":
                        if not self._sapi_available():
                            raise RuntimeError("缺少 pywin32，无法使用 SAPI")
                        return self._sapi_synthesize(text), "sapi"
                    if not self._edge_available():
                        raise RuntimeError("缺少 edge-tts 依赖")
                    return self._edge_synthesize(text), "edge"
                except Exception as exc:
                    errors.append(f"{name}: {exc}")
            raise RuntimeError("TTS 合成失败；" + "；".join(errors))

    def status(self) -> dict:
        return {"backend": self.backend, "voice": self.voice, "rate": self.rate,
                "sapiRate": sapi_rate(self.rate), "edgeRate": edge_rate(self.rate),
                # None 表示尚未探测；status 不得为能力探测阻塞协议线程。
                "sapiAvailable": self._sapi_state,
                "edgeAvailable": self._edge_state}
