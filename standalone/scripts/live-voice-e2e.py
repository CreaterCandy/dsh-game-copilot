"""端到端回归：按真实 JSONL 协议驱动 voice_worker，走一遍
warmup → mic.test → record.start/stop → tts.speak。

目的：确认「首按无反馈」「识别中卡死」「没有识别到语音」三处修复
在真实进程、真实麦克风、真实 ASR 下都成立。
"""
import json
import os
import pathlib
import subprocess
import sys
import threading
import time

ROOT = pathlib.Path(__file__).resolve().parents[1]
VENV = pathlib.Path(os.environ["LOCALAPPDATA"]) / "GamePetCopilot" / "runtime" / "venv" / "Scripts" / "python.exe"
if not VENV.exists():
    VENV = pathlib.Path(sys.executable)

proc = subprocess.Popen([str(VENV), str(ROOT / "runtime" / "voice_worker.py")],
                        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                        text=True, encoding="utf-8", bufsize=1, env={**os.environ, "PYTHONUNBUFFERED": "1"})

events = []
lock = threading.Lock()


def reader():
    for line in proc.stdout:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            continue
        with lock:
            events.append(msg)


threading.Thread(target=reader, daemon=True).start()
err_lines = []
threading.Thread(target=lambda: [err_lines.append(l.rstrip()) for l in proc.stderr], daemon=True).start()

seq = [0]


def request(method, params=None, timeout=60):
    seq[0] += 1
    rid = f"test-{seq[0]}"
    proc.stdin.write(json.dumps({"id": rid, "method": method, "params": params or {}}, ensure_ascii=False) + "\n")
    proc.stdin.flush()
    deadline = time.time() + timeout
    while time.time() < deadline:
        with lock:
            for msg in events:
                if msg.get("id") == rid:
                    return msg
        time.sleep(0.05)
    return {"ok": False, "error": {"message": f"{method} 超时"}}


def wait_event(kind, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        with lock:
            for msg in events:
                if msg.get("type") == kind:
                    return msg
        time.sleep(0.05)
    return None


print("== 1. warmup（预热录音依赖）==")
t0 = time.time()
r = request("warmup", timeout=60)
print(f"   耗时 {time.time() - t0:.1f}s  结果={r}")

print("== 2. mic.test（麦克风电平）==")
print("   → 请对着麦克风说话，说什么都行")
r = request("mic.test", {"seconds": 5}, timeout=60)
res = r.get("result") or {}
print(f"   峰值={res.get('peak')}  采样率={res.get('sampleRate')}Hz")
print(f"   电平包络(16 段)={res.get('levels')}")
print(f"   结论：{res.get('message')}")

print("== 3. record.start（按下）==")
print("   → 继续说话，模拟按住 CapsLock")
t0 = time.time()
r = request("record.start", {"maxRecordSec": 10}, timeout=60)
print(f"   应答耗时 {time.time() - t0:.2f}s  {r}")
start_cue = wait_event("audio.finished", timeout=5)
with lock:
    cues = [e for e in events if e.get("type") == "audio.finished"]
print(f"   按下后立刻出现的声音事件数={len(cues)}（>0 说明提示音不再等麦克风就绪）")

print("== 4. record.stop（松开）==")
time.sleep(4)   # 模拟按住说话的几秒
r = request("record.stop", {}, timeout=30)
print(f"   {r}")

print("== 5. 等待转写或错误 ==")
outcome = None
deadline = time.time() + 90
while time.time() < deadline:
    with lock:
        for msg in events:
            if msg.get("type") in {"voice.transcript", "voice.error", "voice.cancelled"}:
                outcome = msg
                break
    if outcome:
        break
    time.sleep(0.2)
print(f"   结果={json.dumps(outcome, ensure_ascii=False) if outcome else '（90 秒内没有任何结果）'}")
if outcome:
    kind = outcome.get("type")
    payload = outcome.get("payload") or {}
    if kind == "voice.transcript":
        print("   ⇒ 判定：整条链路通了（录音 → 重采样 → ASR → 文字）")
    elif kind == "voice.error":
        code = payload.get("code")
        if code == "no_speech_signal":
            print("   ⇒ 判定：链路通，但这段时间没收到人声（正常现象）")
        elif code == "empty_transcript":
            print("   ⇒ 判定：收到了声音但没认出文字")
        else:
            print(f"   ⇒ 判定：真故障 code={code}")
    else:
        print(f"   ⇒ 判定：事件类型 {kind}")

with lock:
    print("== 全部事件 ==")
    for msg in events:
        print("   ", json.dumps(msg, ensure_ascii=False)[:160])

request("shutdown", timeout=10)
time.sleep(0.5)
proc.terminate()
if err_lines:
    print("== stderr ==")
    for line in err_lines[-15:]:
        print("   ", line)
