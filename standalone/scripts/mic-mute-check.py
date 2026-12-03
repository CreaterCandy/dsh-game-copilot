"""读取 Windows 默认录音端点的静音状态与音量（诊断麦克风为何采集到纯静音）。"""
import ctypes
import uuid
from ctypes import wintypes

ole32 = ctypes.WinDLL("ole32.dll")
mmdevapi = ctypes.WinDLL("mmdevapi.dll")


class GUID(ctypes.Structure):
    _fields_ = [("Data1", ctypes.c_uint32), ("Data2", ctypes.c_uint16),
                 ("Data3", ctypes.c_uint16), ("Data4", ctypes.c_ubyte * 8)]


def guid(text):
    return GUID.from_buffer_copy(uuid.UUID(text).bytes_le)


CLSID_ENUMERATOR = guid("BCDE0395-E52F-467C-8E3D-C4579291692E")
IID_ENUMERATOR = guid("A95664D2-9614-4F35-A746-DE8DB63617E6")
IID_ENDPOINT_VOLUME = guid("5CDF2C82-841E-4546-9722-0CF74078229A")

EDataFlow_eRender = 0
EDataFlow_eCapture = 1
ERole_eMultimedia = 1

ole32.CoCreateInstance.argtypes = [ctypes.POINTER(GUID), ctypes.c_void_p, ctypes.c_uint32,
                                   ctypes.POINTER(GUID), ctypes.POINTER(ctypes.c_void_p)]
ole32.CoCreateInstance.restype = ctypes.c_long
try:
    ole32.CoInitializeEx.restype = ctypes.c_long
    ole32.CoInitializeEx(None, 2)  # COINIT_APARTMENTTHREADED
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

endpoint = ctypes.c_void_p()
hr = com_call(device, 3, ctypes.c_long,
              [ctypes.c_void_p, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_void_p],
              ctypes.byref(IID_ENDPOINT_VOLUME), 23, None, ctypes.byref(endpoint))
if hr != 0:
    raise SystemExit(f"Activate 失败 0x{hr & 0xffffffff:08x}")

scalar = ctypes.c_float()
hr = com_call(endpoint, 9, ctypes.c_long, [ctypes.POINTER(ctypes.c_float)],
              ctypes.byref(scalar))
level = scalar.value if hr == 0 else None

mute = ctypes.c_int()
hr = com_call(endpoint, 15, ctypes.c_long, [ctypes.POINTER(ctypes.c_int)], ctypes.byref(mute))
muted = bool(mute.value) if hr == 0 else None

device_id = ctypes.c_void_p()
hr = com_call(device, 5, ctypes.c_long, [ctypes.POINTER(ctypes.c_void_p)], ctypes.byref(device_id))
name = ""
if hr == 0 and device_id.value:
    try:
        ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
        name = ctypes.wstring_at(device_id).value
        ole32.CoTaskMemFree(device_id)
    except Exception:
        name = ""

print(f"默认录音端点：{name or '(未知)'}")
print(f"静音={muted}  主音量={level if level is None else round(level * 100, 1)}%")
print("提示：静音=True 或 音量接近 0% 就是识别一直失败的直接原因，"
      "在「设置 → 系统 → 声音 → 输入」里解除静音并调高音量即可。")
