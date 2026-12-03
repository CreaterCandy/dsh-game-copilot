#!/usr/bin/env python3
"""无 DSH 依赖的 TTS 核心：SAPI 优先，Edge 在线合成后统一转为 WAV。"""
from __future__ import annotations

import concurrent.futures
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


# 句子终止符：切分时标点跟随前一句。
_SENTENCE_END = "。！？；!?;\n"
# 单段最大字符数：没有标点的长句要按长度硬切，
# 否则一段几百字会合成得很慢，首句迟迟等不到。
_MAX_SEGMENT_CHARS = 48
# Edge 单段合成超时下限。
# 实测 Edge 服务端会随机卡住：连续 8 次请求里出现过一次 ~6.8 秒的停顿
# （位置随机，第 1、3、8 次都出现过，与句子内容无关），
# 而正常请求只有 1.2~3.8 秒。
# 所以超时门限定在 8 秒：既能容忍那次 6.8 秒的停顿、用晓晓的音色正常念完，
# 又能真正卡死的请求（超过 8 秒）及时降级到本机 SAPI——
# 宁可换个音色，也不能让一句话把整轮播报卡死。
EDGE_MIN_TIMEOUT = 8.0
# 按字数放宽：长文本本来就需要更久（每 8 个字给 1 秒）。
EDGE_TIMEOUT_PER_CHAR = 8.0


def split_for_speech(text: str, max_chars: int = _MAX_SEGMENT_CHARS) -> list[str]:
    """把回答切成适合逐句朗读的片段。

    为什么切：Edge 合成一整段文本必须等整段音频下载完（实测 1.5~2.4 秒），
    切成句子并发合成后，第一句约 1.7 秒就能开始播，用户不用干等整段。
    """
    text = (text or "").strip()
    if not text:
        return []
    segments: list[str] = []
    buf = ""
    for ch in text:
        buf += ch
        if ch in _SENTENCE_END:
            piece = buf.strip()
            if piece:
                segments.append(piece)
            buf = ""
    tail = buf.strip()
    if tail:
        segments.append(tail)
    # 补切过长的片段：按 max_chars 硬切，避免一段几百字拖慢首句。
    result: list[str] = []
    for seg in segments:
        while len(seg) > max_chars:
            result.append(seg[:max_chars])
            seg = seg[max_chars:]
        if seg:
            result.append(seg)
    return result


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
        self.voice = str(cfg.get("voice", "") or "") or "Xiaoxiao"
        self.rate = float(cfg.get("rate", 1.0))
        self.volume = max(0, min(100, int(cfg.get("volume", 100))))
        self.edge_timeout = max(5.0, float(cfg.get("timeoutSec", 30)))
        self.output_dir = Path(output_dir) if output_dir else Path(
            os.environ.get("LOCALAPPDATA", os.path.expanduser("~"))) / "GamePetCopilot" / "tmp"
        self._lock = threading.Lock()
        self._seq = 0
        self._seq_lock = threading.Lock()
        self._sapi_lock = threading.Lock()
        self._cancelled = threading.Event()
        self._sapi_state: bool | None = None
        self._edge_state: bool | None = None

    def cancel(self) -> None:
        """阻止尚未开始的合成；已进入的网络请求由超时/进程退出收尾。"""
        self._cancelled.set()

    def reset_cancellation(self) -> None:
        self._cancelled.clear()

    def warm_connection(self, backend: str | None = None) -> bool:
        """预热 Edge 连接：先发一个极短的合成请求。

        为什么值得做：Edge 的第一次请求要建 TLS、走一遍服务端路由，
        实测最慢一次到 7.4 秒。放在启动后台做掉，
        用户第一次提问就不用替这次握手买单。
        失败不算错误——离线时降级到本机 SAPI 即可。
        """
        if backend and str(backend).lower() == "sapi":
            return False
        if not self._edge_available():
            return False
        try:
            path, _ = self.synthesize("嗯")
        except Exception:
            return False
        try:
            Path(path).unlink(missing_ok=True)
        except Exception:
            pass
        return True

    def _new_path(self, suffix: str) -> Path:
        self.output_dir.mkdir(parents=True, exist_ok=True)
        with self._seq_lock:
            self._seq += 1
            seq = self._seq
        return self.output_dir / f"tts-{os.getpid()}-{time.time_ns()}-{seq}{suffix}"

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

        # COM 的 SpVoice 不是线程安全的：并发调用会互相踩。
        # Edge 是网络请求不受此限，所以只有这一段需要加锁。
        with self._sapi_lock:
            voice = win32com.client.Dispatch("SAPI.SpVoice")
            hint = VOICE_ALIASES.get(self.voice, self.voice).lower()
            best = None
            best_score = -1
            for token in voice.GetVoices():
                desc = str(token.GetDescription() or "")
                low = desc.lower()
                # 在线音色归 Edge 通道；SAPI 只用本机可用的离线音色。
                if "online" in low or "在线" in desc:
                    continue
                score = 0
                if "zh-cn" in low or "chinese" in low or "中文" in desc:
                    score += 1
                if any(zh in desc for zh in VOICE_ALIASES):
                    score += 1
                if "natural" in low:
                    score += 2
                if hint and hint in low:
                    score += 4
                if score > best_score:
                    best, best_score = token, score
            if best is not None:
                voice.Voice = best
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
        # 单段最多等 6 秒（长文本按字数放宽）。超过就放弃 Edge，
        # 让 synthesize() 落到 SAPI：一句话迟到十几秒比换音色糟糕得多。
        timeout = min(self.edge_timeout,
                      max(EDGE_MIN_TIMEOUT, len(text) / EDGE_TIMEOUT_PER_CHAR))

        async def save() -> None:
            communicate = edge_tts.Communicate(
                text, _edge_voice(self.voice), rate=edge_rate(self.rate),
                volume=f"{self.volume - 100:+d}%")
            await asyncio.wait_for(communicate.save(str(mp3)), timeout=timeout)

        asyncio.run(save())
        try:
            import imageio_ffmpeg
            ffmpeg = imageio_ffmpeg.get_ffmpeg_exe()
            completed = subprocess.run(
                [ffmpeg, "-y", "-loglevel", "error", "-i", str(mp3), "-ac", "1",
                 "-ar", "24000", "-c:a", "pcm_s16le", str(wav)],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE,
                timeout=max(10.0, self.edge_timeout),
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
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
        errors: list[str] = []
        # auto 与显式 edge 都先试 Edge 再回退 SAPI；显式 sapi 失败不偷偷联网。
        # 顺序必须 Edge 在前：SAPI 只有系统本地音色，音质明显差于微软晓晓。
        order = ["sapi"] if self.backend == "sapi" else ["edge", "sapi"]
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

    def synthesize_segments(self, segments: list[str]) -> list[tuple[str, str]]:
        """并发合成多段，返回 [(路径, 后端), ...]，顺序与输入一致。

        Edge 是网络请求，可以并发；SAPI 走 COM，必须串行（_sapi_lock 保护）。
        这里刻意不加全局锁：加了等于退化成串行，首句延迟又回来了。
        """
        if not segments:
            return []
        if len(segments) == 1:
            return [self.synthesize(segments[0])]
        results: list[tuple[str, str] | None] = [None] * len(segments)
        errors: list[str] = []

        def run(index: int, text: str) -> None:
            try:
                results[index] = self.synthesize(text)
            except Exception as exc:
                errors.append(f"第{index + 1}段: {exc}")

        workers = min(len(segments), 4)
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            futures = [pool.submit(run, i, seg) for i, seg in enumerate(segments)]
            for fut in futures:
                fut.result()
        if errors:
            # 任何一段失败就整批放弃：宁可不出声，也不要只念半截。
            for path, _ in [r for r in results if r]:
                try:
                    Path(path).unlink(missing_ok=True)
                except Exception:
                    pass
            raise RuntimeError("分段合成失败；" + "；".join(errors))
        return [r for r in results if r]

    def status(self) -> dict:
        return {"backend": self.backend, "voice": self.voice, "rate": self.rate,
                "sapiRate": sapi_rate(self.rate), "edgeRate": edge_rate(self.rate),
                # None 表示尚未探测；status 不得为能力探测阻塞协议线程。
                "sapiAvailable": self._sapi_state,
                "edgeAvailable": self._edge_state}
