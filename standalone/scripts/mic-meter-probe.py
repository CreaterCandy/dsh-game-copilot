"""用 Windows 原生 IAudioMeterInformation 读录音端点电平。

这条路径完全绕开 PortAudio / sounddevice，直接问 Windows 音频引擎
「这个端点现在有没有信号」。用来判定：
  电平也是平的  -> 设备/驱动层面就没有信号（硬件或系统侧）
  电平有起伏    -> 设备是好的，问题在我们的采集链路
"""
import ctypes
import time
import uuid

ole32 = ctypes.WinDLL("ole32.dll")


class GUID(ctypes.Structure):
    _fields_ = [("Data1", ctypes.c_uint32), ("Data2", ctypes.c_uint16),
                 ("Data3", ctypes.c_uint16), ("Data4", ctypes.c_ubyte * 8)]


def guid(text):
    return GUID.from_buffer_copy(uuid.UUID(text).bytes_le)


CLSID_ENUMERATOR = guid("BCDE0395-E52F-467C-8E3D-C4579291692E")
IID_ENUMERATOR = guid("A95664D2-9614-4F35-A746-DE8DB63617E6")
IID_METER = guid("C02216F6-8C67-4B5B-9D00-D008E73E0064")

EDataFlow_eCapture = 1
ERole_eMultimedia = 1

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


enumerator = ctypes.c_void_p()
hr = ole32.CoCreateInstance(ctypes.byref(CLSID_ENUMERATOR), None, 1, ctypes.byref(IID_ENUMERATOR),
                             ctypes.byref(enumerator))
if hr != 0:
    raise SystemExit(f"CoCreateInstance 失败 0x{hr & 0xffffffff:08x}")

device = ctypes.c_void_p()
hr = com_call(enumerator, 4, ctypes.c_long,
              [ctypes.c_int, ctypes.c_int, ctypes.POINTER(ctypes.c_void_p)],
              EDataFlow_eCapture, ERole_eMultimedia, ctypes.byref(device))
if hr != 0:
    raise SystemExit(f"GetDefaultAudioEndpoint 失败 0x{hr & 0xffffffff:08x}")

meter = ctypes.c_void_p()
hr = com_call(device, 3, ctypes.c_long,
              [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p],
              ctypes.byref(IID_METER), 23, None, ctypes.byref(meter))
if hr != 0:
    raise SystemExit(f"Activate(IAudioMeterInformation) 失败 0x{hr & 0xffffffff:08x}")

channels = ctypes.c_int()
com_call(meter, 1, ctypes.c_long, [ctypes.POINTER(ctypes.c_int)], ctypes.byref(channels))
print(f"默认录音端点声道数：{channels.value}")

peaks = (ctypes.c_float * max(1, channels.value))()
print("采样 Windows 原生端点电平（8 秒）——请对着麦克风说话：")
best = 0.0
for i in range(80):
    peak = ctypes.c_float()
    hr = com_call(meter, 3, ctypes.c_long, [ctypes.POINTER(ctypes.c_float)], ctypes.byref(peak))
    if hr == 0:
        best = max(best, peak.value)
        bar = "#" * int(peak.value * 60)
        print(f"  {peak.value * 100:6.2f}%  {bar}")
    time.sleep(0.1)
print(f"\n最高峰值 = {best * 100:.3f}%")
if best < 0.01:
    print("→ Windows 音频引擎看到的也是平信号：设备/驱动层面就没有输入，"
          "与本软件无关。请检查 G733 麦克风臂是否插好、臂上静音开关、Windows "
          "「设置 → 系统 → 声音 → 输入」的输入音量与设备选择。")
else:
    print("→ Windows 音频引擎能看到信号：设备是好的，问题在我们的采集链路。")
