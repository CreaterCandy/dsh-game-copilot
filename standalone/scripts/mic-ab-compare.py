"""同步对照实验：PortAudio 录音 vs Windows 原生电平。

同一个进程里同时开两条路，逐段打印：
  P  = PortAudio(sounddevice) 采到的峰值
  M  = Windows 原生 IAudioMeterInformation 读到的峰值

判定表：
  P 平、M 有信号  -> PortAudio 链路问题（设备是好的）
  P 有、M 平      -> meter 读错了端点
  两边都平        -> 设备真的没信号
"""
import ctypes
import sys
import threading
import time
import uuid
from array import array

import sounddevice as sd

ole32 = ctypes.WinDLL("ole32.dll")


class GUID(ctypes.Structure):
    _fields_ = [("Data1", ctypes.c_uint32), ("Data2", ctypes.c_uint16),
                 ("Data3", ctypes.c_uint16), ("Data4", ctypes.c_ubyte * 8)]


def guid(text):
    return GUID.from_buffer_copy(uuid.UUID(text).bytes_le)


CLSID_ENUMERATOR = guid("BCDE0395-E52F-467C-8E3D-C4579291692E")
IID_ENUMERATOR = guid("A95664D2-9614-4F35-A746-DE8DB63617E6")
IID_METER = guid("C02216F6-8C67-4B5B-9D00-D008E73E0064")

ole32.CoCreateInstance.argtypes = [ctypes.POINTER(GUID), ctypes.c_void_p, ctypes.c_uint32,
                                   ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
ole32.CoCreateInstance.restype = ctypes.c_long
try:
    ole32.CoInitializeEx.restype = ctypes.c_long
    ole32.CoInitializeEx(None, 2)
except Exception:
    pass


def vtable(obj, index):
    address = obj.value if hasattr(obj, "value") else obj
    return ctypes.POINTER(ctypes.c_void_p).from_address(address)[index]


def com_call(obj, index, restype, argtypes, *args):
    fn = ctypes.WINFUNCTYPE(restype, ctypes.c_void_p, *argtypes)(vtable(obj, index))
    return fn(obj, *args)


def make_meter():
    enumerator = ctypes.c_void_p()
    if ole32.CoCreateInstance(ctypes.byref(CLSID_ENUMERATOR), None, 1, ctypes.byref(IID_ENUMERATOR),
                              ctypes.byref(enumerator)) != 0:
        return None
    device = ctypes.c_void_p()
    if com_call(enumerator, 4, ctypes.c_long,
                [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)],
                1, 1, ctypes.byref(device)) != 0:
        return None
    meter = ctypes.c_void_p()
    if com_call(device, 3, ctypes.c_long,
                [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p],
                ctypes.byref(IID_METER), 23, None, ctypes.byref(meter)) != 0:
        return None
    return meter


meter = make_meter()
meter_samples = []
meter_stop = threading.Event()


def meter_loop():
    if meter is None:
        return
    while not meter_stop.is_set():
        peak = ctypes.c_float()
        if com_call(meter, 3, ctypes.c_long, [ctypes.POINTER(ctypes.c_float)],
                    ctypes.byref(peak)) == 0:
            meter_samples.append(peak.value)
        time.sleep(0.05)


print("Host API 列表：")
for i, api in enumerate(sd.query_hostapis()):
    print(f"  hostapi={i} {api.get('name')} default_in={api.get('default_input_device')}")

target = int(sys.argv[1]) if len(sys.argv) > 1 else int(sd.default.device[0])
rate = int(sys.argv[2]) if len(sys.argv) > 2 else 16000
duration = float(sys.argv[3]) if len(sys.argv) > 3 else 8.0
print(f"\n目标设备 index={target} rate={rate} 时长={duration}s"
      f"  → {sd.query_devices(target)['name']}")

frames = []
lock = threading.Lock()


def callback(indata, frame_count, time_info, status):
    with lock:
        frames.append(indata.tobytes() if hasattr(indata, "tobytes") else bytes(indata))


t = threading.Thread(target=meter_loop, daemon=True)
t.start()
time.sleep(0.3)

stream = sd.InputStream(device=target, samplerate=rate, blocksize=1024, dtype="int16",
                        channels=1, callback=callback)
stream.start()
print("\n请对着麦克风说话（接下来 %ds）：" % duration)
print("  时间    PortAudio峰值   Windows原生峰值")
start = time.time()
next_print = 0.5
while time.time() - start < duration:
    time.sleep(0.05)
    if time.time() - start >= next_print:
        next_print += 0.5
        with lock:
            raw = b"".join(frames)
        samples = array("h")
        samples.frombytes(raw[:len(raw) - (len(raw) % 2)])
        peak = (max(abs(v) for v in samples) / 32768.0) if samples else 0.0
        mpeak = max(meter_samples[-10:]) if meter_samples else 0.0
        print(f"  {time.time() - start:5.1f}s   {peak * 100:9.4f}%      {mpeak * 100:9.4f}%")

stream.stop()
stream.close()
meter_stop.set()
time.sleep(0.2)

with lock:
    raw = b"".join(frames)
samples = array("h")
samples.frombytes(raw[:len(raw) - (len(raw) % 2)])
overall = max(abs(v) for v in samples) / 32768.0 if samples else 0.0
print(f"\nPortAudio 全程峰值 = {overall * 100:.4f}%")
print(f"Windows  原生峰值 = {max(meter_samples) * 100:.4f}%" if meter_samples else "meter 无数据")
print("\n判定：")
if overall < 0.005 and meter_samples and max(meter_samples) > 0.01:
    print("  → PortAudio 采不到、Windows 能采到 = 【PortAudio/WASAPI 链路问题】")
elif overall < 0.005:
    print("  → 两边都平：设备真的没有输入信号")
else:
    print("  → PortAudio 采到了正常信号")
