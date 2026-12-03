"""枚举当前活跃的音频会话，看有没有别的程序独占/占用了麦克风。

独占或半独占时，Windows 会给其他应用返回静音数据而不报错——
这正好是「端点状态正常、电平 70%、却全是零」的另一种解释。
"""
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
IID_SESSION_MANAGER = guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F")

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


def read_wstring(ptr):
    if not ptr:
        return ""
    try:
        return ctypes.wstring_at(ptr).value
    except Exception:
        return ""


enumerator = ctypes.c_void_p()
hr = ole32.CoCreateInstance(ctypes.byref(CLSID_ENUMERATOR), None, 1, ctypes.byref(IID_ENUMERATOR),
                             ctypes.byref(enumerator))
if hr != 0:
    raise SystemExit(f"CoCreateInstance 失败 0x{hr & 0xffffffff:08x}")

manager = ctypes.c_void_p()
hr = ole32.CoCreateInstance(ctypes.byref(CLSID_ENUMERATOR), None, 1,
                             ctypes.byref(IID_SESSION_MANAGER), ctypes.byref(manager))
if hr != 0:
    raise SystemExit(f"GetAudioSessionManager 失败 0x{hr & 0xffffffff:08x}")

# IAudioSessionManager2: 3 = GetAudioSessionControl, 6 = GetSessionEnumerator
# IAudioSessionEnumerator: 3 = GetCount, 4 = GetSession
sessions = ctypes.c_void_p()
hr = com_call(manager, 5, ctypes.c_long, [ctypes.POINTER(ctypes.c_void_p)],
              ctypes.byref(sessions))
if hr != 0:
    raise SystemExit(f"GetSessionEnumerator 失败 0x{hr & 0xffffffff:08x}")

count = ctypes.c_int()
hr = com_call(sessions, 3, ctypes.c_long, [ctypes.POINTER(ctypes.c_int)], ctypes.byref(count))
print(f"活跃音频会话数：{count.value}")

# IAudioSessionControl2: 14 = GetState, 15 = GetProcessId
# IAudioSessionControl: 6 = GetDisplayName
states = {0: "Inactive", 1: "Active", 2: "Expired"}
for i in range(count.value):
    ctrl = ctypes.c_void_p()
    hr = com_call(sessions, 4, ctypes.c_long,
                  [ctypes.c_uint32, ctypes.POINTER(ctypes.c_void_p)], i, ctypes.byref(ctrl))
    if hr != 0:
        continue
    name_ptr = ctypes.c_void_p()
    state = ctypes.c_int()
    pid = ctypes.c_uint32()
    hr_name = com_call(ctrl, 4, ctypes.c_long, [ctypes.POINTER(ctypes.c_void_p)],
                       ctypes.byref(name_ptr))
    name = read_wstring(name_ptr) if hr_name == 0 else ""
    try:
        com_call(ctrl, 3, ctypes.c_long, [ctypes.POINTER(ctypes.c_int)], ctypes.byref(state))
    except Exception:
        pass
    try:
        com_call(ctrl, 14, ctypes.c_long, [ctypes.POINTER(ctypes.c_uint32)], ctypes.byref(pid))
    except Exception:
        pass
    exe = ""
    if pid.value:
        try:
            import ctypes.wintypes as wt
            kernel32 = ctypes.WinDLL("kernel32.dll")
            kernel32.OpenProcess.restype = wt.HANDLE
            kernel32.QueryFullProcessImageNameW.argtypes = [wt.HANDLE, wt.DWORD, wt.LPWSTR,
                                                             ctypes.POINTER(wt.DWORD)]
            h = kernel32.OpenProcess(0x1000, False, pid.value)
            if h:
                buf = ctypes.create_unicode_buffer(512)
                size = wt.DWORD(512)
                if kernel32.QueryFullProcessImageNameW(h, 0, buf, ctypes.byref(size)):
                    exe = buf.value
                kernel32.CloseHandle(h)
        except Exception:
            pass
    st = states.get(state.value, state.value)
    print(f"  [{i}] {st:9s} pid={pid.value:<6d} {name[:60]}")
    if exe:
        print(f"        {exe}")
