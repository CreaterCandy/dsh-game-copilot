"""诊断麦克风为什么采到纯静音。

要回答的核心问题：是我们硬编码的 16kHz 采样率导致驱动返回静音，
还是设备本身就没有信号。

做法：把每一个输入端点分别用
  ① 我们实际使用的 16000Hz
  ② 该端点的原生采样率（default_samplerate）
各录一次，对比峰值。
"""
import json
import pathlib
import sys
import time
from array import array

import sounddevice as sd

SECONDS = 1.5


def record(device, rate):
    frames = []
    status = []

    def callback(indata, frame_count, time_info, st):
        if st:
            status.append(str(st))
        frames.append(indata.tobytes() if hasattr(indata, "tobytes") else bytes(indata))

    kwargs = {"samplerate": rate, "blocksize": 1024, "dtype": "int16", "channels": 1,
              "callback": callback}
    if device is not None:
        kwargs["device"] = device
    stream = sd.InputStream(**kwargs)
    stream.start()
    time.sleep(SECONDS)
    stream.stop()
    stream.close()
    raw = b"".join(frames)
    samples = array("h")
    samples.frombytes(raw[:len(raw) - (len(raw) % 2)])
    if not samples:
        return {"peak": 0.0, "rms": 0.0, "bytes": len(raw), "status": status[:2]}
    peak = max(abs(v) for v in samples) / 32768.0
    rms = (sum(v * v for v in samples) / len(samples)) ** 0.5 / 32768.0
    # 统计非零样本比例：纯静音流通常几乎全是 0
    nonzero = sum(1 for v in samples if v != 0)
    return {"peak": round(peak, 6), "rms": round(rms, 6), "bytes": len(raw),
            "nonzeroRatio": round(nonzero / len(samples), 5),
            "status": status[:2]}


def main():
    print("默认 device:", sd.default.device)
    try:
        print("默认输入设备信息:", sd.query_devices(kind="input"))
    except Exception as exc:
        print("查默认设备失败:", exc)

    all_dev = sd.query_devices()
    print(f"\n共 {len(all_dev)} 个端点：")
    rows = []
    for idx, info in enumerate(all_dev):
        nin = info.get("max_input_channels", 0)
        if nin <= 0:
            continue
        rate = int(info.get("default_samplerate") or 0)
        rows.append({"index": idx, "name": info.get("name"), "hostapi": info.get("hostapi"),
                     "in": nin, "defaultRate": rate, "lowLatency": info.get("default_low_input_latency")})
        print(f"  [{idx:2d}] {info.get('name')!r} hostapi={info.get('hostapi')} "
              f"in={nin} 原生率={rate}")

    print("\n=== 逐端点 × 采样率 实测 ===")
    results = []
    for idx, info in enumerate(all_dev):
        if info.get("max_input_channels", 0) <= 0:
            continue
        native = int(info.get("default_samplerate") or 48000)
        for label, rate in (("16k(我们用的)", 16000), (f"原生{native}", native)):
            try:
                r = record(idx, rate)
            except Exception as exc:
                r = {"error": str(exc)}
            line = (f"  [{idx:2d}] {str(info.get('name'))[:34]:34s} {label:12s} "
                    f"peak={r.get('peak', r.get('error'))} rms={r.get('rms')} "
                    f"非零={r.get('nonzeroRatio')}")
            print(line)
            if r.get("status"):
                print(f"        状态: {r['status']}")
            results.append({"index": idx, "name": info.get("name"), "rate": rate,
                            "label": label, **r})

    print("\nRESULT=" + json.dumps(results, ensure_ascii=False))


if __name__ == "__main__":
    main()
