using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace AirDeskWinHelper
{
    class Program
    {
        private static readonly IntPtr AIRDESK_MAGIC = new IntPtr(0x41495244);

        private const int INPUT_MOUSE = 0;
        private const int INPUT_KEYBOARD = 1;

        private const uint MOUSEEVENTF_MOVE = 0x0001;
        private const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        private const uint MOUSEEVENTF_LEFTUP = 0x0004;
        private const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        private const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        private const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        private const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        private const uint MOUSEEVENTF_XDOWN = 0x0080;
        private const uint MOUSEEVENTF_XUP = 0x0100;
        private const uint MOUSEEVENTF_WHEEL = 0x0800;
        private const uint MOUSEEVENTF_HWHEEL = 0x1000;
        private const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        private const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        private const uint XBUTTON1 = 0x0001;
        private const uint XBUTTON2 = 0x0002;

        private const int ENUM_CURRENT_SETTINGS = -1;
        private const uint MONITORINFOF_PRIMARY = 0x00000001;
        private const int DISP_CHANGE_SUCCESSFUL = 0;
        private const uint DM_BITSPERPEL = 0x00040000;
        private const uint DM_PELSWIDTH = 0x00080000;
        private const uint DM_PELSHEIGHT = 0x00100000;
        private const uint DM_DISPLAYFREQUENCY = 0x00400000;

        private const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        private const uint KEYEVENTF_KEYUP = 0x0002;
        private const uint KEYEVENTF_UNICODE = 0x0004;

        private const int SM_XVIRTUALSCREEN = 76;
        private const int SM_YVIRTUALSCREEN = 77;
        private const int SM_CXVIRTUALSCREEN = 78;
        private const int SM_CYVIRTUALSCREEN = 79;

        private const int WH_MOUSE_LL = 14;
        private const uint LLMHF_INJECTED = 0x00000001;
        private const int WM_MOUSEMOVE = 0x0200;
        private const uint MAPVK_VK_TO_VSC = 0;
        private static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

        private const uint SPI_GETANIMATION = 0x0048;
        private const uint SPI_SETANIMATION = 0x0049;
        private const uint DESKTOP_READOBJECTS = 0x0001;
        private const int UOI_NAME = 2;
        private const int ERROR_ACCESS_DENIED = 5;

        private const uint WM_NCHITTEST = 0x0084;
        private const uint WM_GETTITLEBARINFOEX = 0x033F;
        private const uint WM_SYSCOMMAND = 0x0112;
        private const uint WM_CLOSE = 0x0010;
        private const int SC_MINIMIZE = 0xF020;
        private const int SC_MAXIMIZE = 0xF030;
        private const int SC_RESTORE = 0xF120;
        private const uint GA_ROOT = 2;
        private const uint SMTO_ABORTIFHUNG = 0x0002;
        private const int HTCAPTION = 2;
        private const int HTSYSMENU = 3;
        private const int HTMINBUTTON = 8;
        private const int HTMAXBUTTON = 9;
        private const int HTLEFT = 10;
        private const int HTBOTTOMRIGHT = 17;
        private const int HTCLOSE = 20;

        [StructLayout(LayoutKind.Sequential)]
        struct POINT { public int X; public int Y; }

        [StructLayout(LayoutKind.Sequential)]
        struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        struct TITLEBARINFOEX
        {
            public uint cbSize;
            public RECT rcTitleBar;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)]
            public uint[] rgstate;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)]
            public RECT[] rgrect;
        }

        static bool PointInRect(RECT r, POINT pt)
        {
            return r.Right > r.Left && r.Bottom > r.Top &&
                   pt.X >= r.Left && pt.X < r.Right &&
                   pt.Y >= r.Top && pt.Y < r.Bottom;
        }

        // On Windows 10/11 Electron/Chromium native frames, WM_NCHITTEST returns HTCAPTION (2)
        // in normal state and shifts caption hitboxes right by ~45px when maximized (causing
        // Restore center to report HTMINBUTTON). Always prefer WM_GETTITLEBARINFOEX rgrect
        // first and fall back to fallbackHt only if rgrect is unavailable or unhit.
        static int ResolveCaptionButtonHit(IntPtr root, POINT pt, int fallbackHt)
        {
            IntPtr buf = IntPtr.Zero;
            try
            {
                int size = Marshal.SizeOf(typeof(TITLEBARINFOEX));
                TITLEBARINFOEX tb = new TITLEBARINFOEX();
                tb.cbSize = (uint)size;
                tb.rgstate = new uint[6];
                tb.rgrect = new RECT[6];
                buf = Marshal.AllocHGlobal(size);
                Marshal.StructureToPtr(tb, buf, false);
                IntPtr res;
                if (SendMessageTimeout(root, WM_GETTITLEBARINFOEX, IntPtr.Zero, buf, SMTO_ABORTIFHUNG, 50, out res) != IntPtr.Zero)
                {
                    tb = (TITLEBARINFOEX)Marshal.PtrToStructure(buf, typeof(TITLEBARINFOEX));
                    if (tb.rgrect != null && tb.rgrect.Length >= 6)
                    {
                        if (PointInRect(tb.rgrect[2], pt)) return HTMINBUTTON;
                        if (PointInRect(tb.rgrect[3], pt)) return HTMAXBUTTON;
                        if (PointInRect(tb.rgrect[5], pt)) return HTCLOSE;
                    }
                }
            }
            catch { }
            finally
            {
                if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf);
            }
            return fallbackHt;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct ANIMATIONINFO
        {
            public uint cbSize;
            public int iMinAnimate;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct INPUT { public int type; public InputUnion u; }

        [StructLayout(LayoutKind.Explicit)]
        struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct HARDWAREINPUT
        {
            public uint uMsg; public ushort wParamL; public ushort wParamH;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct MOUSEINPUT
        {
            public int dx; public int dy; public uint mouseData;
            public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct KEYBDINPUT
        {
            public ushort wVk; public ushort wScan; public uint dwFlags;
            public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct MSLLHOOKSTRUCT
        {
            public int ptX; public int ptY; public uint mouseData;
            public uint flags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct MSG
        {
            public IntPtr hwnd; public uint message; public IntPtr wParam;
            public IntPtr lParam; public uint time; public int ptX; public int ptY;
        }

        delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll")]
        static extern void SetLastError(uint dwErrCode);

        [DllImport("user32.dll", SetLastError = true)]
        static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", SetLastError = true)]
        static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        static extern uint MapVirtualKey(uint uCode, uint uMapType);

        [DllImport("user32.dll", SetLastError = true)]
        static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll")]
        static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        static extern bool GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

        [DllImport("user32.dll", SetLastError = true)]
        static extern bool SystemParametersInfo(uint uiAction, uint uiParam, ref ANIMATIONINFO pvParam, uint fWinIni);

        [DllImport("user32.dll", SetLastError = true)]
        static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        static extern bool CloseDesktop(IntPtr hDesktop);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        static extern bool GetUserObjectInformationW(
            IntPtr hObj,
            int nIndex,
            byte[] pvInfo,
            int nLength,
            out int lpnLengthNeeded
        );

        [DllImport("user32.dll")]
        static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        static extern IntPtr WindowFromPoint(POINT point);

        [DllImport("user32.dll")]
        static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);

        [DllImport("user32.dll")]
        static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", SetLastError = true)]
        static extern IntPtr SendMessageTimeout(
            IntPtr hWnd,
            uint Msg,
            IntPtr wParam,
            IntPtr lParam,
            uint fuFlags,
            uint uTimeout,
            out IntPtr lpdwResult
        );

        [DllImport("user32.dll", SetLastError = true)]
        static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        static extern bool IsZoomed(IntPtr hWnd);

        private static uint _hostPid = 0;
        private static bool _swallowedOwnNcLeftDown = false;

        // Clicking AirDesk Host's own native titlebar/border via SendInput(LEFTDOWN)
        // forces Electron's main thread into DefWindowProc's synchronous Win32 modal
        // loop, freezing Node/IPC so the follow-up m:up can never be delivered (deadlock).
        // Handle own-host non-client clicks asynchronously via PostMessage instead.
        static bool TryHandleOwnHostNonClientLeftClick(bool down)
        {
            if (!down)
            {
                if (_swallowedOwnNcLeftDown)
                {
                    _swallowedOwnNcLeftDown = false;
                    return true;
                }
                return false;
            }
            if (_hostPid == 0) return false;
            try
            {
                POINT pt;
                if (!GetCursorPos(out pt)) return false;
                IntPtr hwnd = WindowFromPoint(pt);
                if (hwnd == IntPtr.Zero) return false;
                IntPtr root = GetAncestor(hwnd, GA_ROOT);
                if (root == IntPtr.Zero) root = hwnd;
                uint winPid = 0;
                GetWindowThreadProcessId(root, out winPid);
                if (winPid != _hostPid) return false;
                IntPtr lParam = (IntPtr)(((pt.Y & 0xFFFF) << 16) | (pt.X & 0xFFFF));
                IntPtr hitResult;
                if (SendMessageTimeout(root, WM_NCHITTEST, IntPtr.Zero, lParam, SMTO_ABORTIFHUNG, 50, out hitResult) == IntPtr.Zero)
                {
                    return false;
                }
                int ht = ResolveCaptionButtonHit(root, pt, hitResult.ToInt32());
                if (ht == HTMINBUTTON)
                {
                    PostMessage(root, WM_SYSCOMMAND, (IntPtr)SC_MINIMIZE, IntPtr.Zero);
                    _swallowedOwnNcLeftDown = true;
                    return true;
                }
                if (ht == HTMAXBUTTON)
                {
                    PostMessage(root, WM_SYSCOMMAND, (IntPtr)(IsZoomed(root) ? SC_RESTORE : SC_MAXIMIZE), IntPtr.Zero);
                    _swallowedOwnNcLeftDown = true;
                    return true;
                }
                if (ht == HTCLOSE)
                {
                    PostMessage(root, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                    _swallowedOwnNcLeftDown = true;
                    return true;
                }
                if (ht == HTCAPTION || ht == HTSYSMENU || (ht >= HTLEFT && ht <= HTBOTTOMRIGHT))
                {
                    _swallowedOwnNcLeftDown = true;
                    return true;
                }
            }
            catch { }
            return false;
        }

        private static readonly object _stdoutLock = new object();
        private static readonly object _monitorLock = new object();
        private static bool _sessionActive = false;
        private static LowLevelMouseProc _mouseProc;
        private static IntPtr _mouseHookHandle = IntPtr.Zero;
        private static uint _hookThreadId = 0;
        private static Thread _hookThread = null;
        private static Thread _notifyThread = null;
        private static Thread _secureDesktopThread = null;
        private static long _lastPhysicalNotifyMs = 0;
        private static int _physicalMousePending = 0;
        private static readonly AutoResetEvent _physicalMouseSignal = new AutoResetEvent(false);
        private static volatile bool _hookStopping = false;
        private static volatile bool _secureDesktopStopping = false;
        private static readonly ManualResetEvent _secureDesktopStopEvent = new ManualResetEvent(false);
        private static long _lastSendErrorLogMs = 0;
        private static long _lastSendErrorEmitMs = 0;
        private static long _sendInputFailCount = 0;
        private static int _lastSendInputError = 0;

        private static int _cachedVx = 0;
        private static int _cachedVy = 0;
        private static int _cachedVw = 1920;
        private static int _cachedVh = 1080;
        private static long _lastMetricsRefreshMs = 0;

        [DllImport("kernel32.dll")]
        static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        struct CURSORPOINT
        {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential)]
        struct CURSORINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hCursor;
            public CURSORPOINT ptScreenPos;
        }

        [DllImport("user32.dll")]
        static extern bool GetCursorInfo(ref CURSORINFO pci);

        [DllImport("user32.dll")]
        static extern IntPtr LoadCursor(IntPtr hInstance, int lpCursorName);

        private static Dictionary<IntPtr, string> _stdCursorMap = null;

        static string SampleCursorShape()
        {
            try
            {
                if (_stdCursorMap == null)
                {
                    Dictionary<IntPtr, string> m = new Dictionary<IntPtr, string>();
                    int[] ids = new int[] { 32512, 32513, 32514, 32515, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650 };
                    string[] names = new string[] { "default", "text", "wait", "crosshair", "nwse-resize", "nesw-resize", "ew-resize", "ns-resize", "move", "not-allowed", "pointer", "progress" };
                    for (int i = 0; i < ids.Length; i++)
                    {
                        IntPtr h = LoadCursor(IntPtr.Zero, ids[i]);
                        if (h != IntPtr.Zero && !m.ContainsKey(h)) m[h] = names[i];
                    }
                    _stdCursorMap = m;
                }
                CURSORINFO ci = new CURSORINFO();
                ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
                if (!GetCursorInfo(ref ci)) return "default";
                if ((ci.flags & 0x00000001) == 0 || ci.hCursor == IntPtr.Zero) return "none";
                string mapped;
                if (_stdCursorMap.TryGetValue(ci.hCursor, out mapped)) return mapped;
                return "default";
            }
            catch
            {
                return "default";
            }
        }

        private const uint WM_QUIT = 0x0012;
        private static readonly Dictionary<ushort, bool> _activeKeys = new Dictionary<ushort, bool>();
        private static bool _leftDown = false;
        private static bool _rightDown = false;
        private static bool _middleDown = false;
        private static bool _x1Down = false;
        private static bool _x2Down = false;
        private static bool _winAnimSuppressed = false;
        private static int _savedMinAnimate = 0;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct MONITORINFOEXW
        {
            public int cbSize;
            public RECT rcMonitor;
            public RECT rcWork;
            public uint dwFlags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string szDevice;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct DEVMODEW
        {
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string dmDeviceName;
            public ushort dmSpecVersion;
            public ushort dmDriverVersion;
            public ushort dmSize;
            public ushort dmDriverExtra;
            public uint dmFields;
            public int dmPositionX;
            public int dmPositionY;
            public uint dmDisplayOrientation;
            public uint dmDisplayFixedOutput;
            public short dmColor;
            public short dmDuplex;
            public short dmYResolution;
            public short dmTTOption;
            public short dmCollate;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
            public string dmFormName;
            public ushort dmLogPixels;
            public uint dmBitsPerPel;
            public uint dmPelsWidth;
            public uint dmPelsHeight;
            public uint dmDisplayFlags;
            public uint dmDisplayFrequency;
            public uint dmICMMethod;
            public uint dmICMIntent;
            public uint dmMediaType;
            public uint dmDitherType;
            public uint dmReserved1;
            public uint dmReserved2;
            public uint dmPanningWidth;
            public uint dmPanningHeight;
        }

        delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

        [DllImport("user32.dll")]
        static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "GetMonitorInfoW")]
        static extern bool GetMonitorInfoExW(IntPtr hMonitor, ref MONITORINFOEXW lpmi);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "EnumDisplaySettingsExW")]
        static extern bool EnumDisplaySettingsExW(string lpszDeviceName, int iModeNum, ref DEVMODEW lpDevMode, uint dwFlags);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "ChangeDisplaySettingsExW")]
        static extern int ChangeDisplaySettingsExW(string lpszDeviceName, ref DEVMODEW lpDevMode, IntPtr hwnd, uint dwflags, IntPtr lParam);

        [DllImport("powrprof.dll", SetLastError = true)]
        static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent);

        class DisplayMonitorRecord
        {
            public string DeviceName;
            public RECT Bounds;
            public bool Primary;
        }

        private static readonly object _displayModeLock = new object();
        private static readonly Dictionary<string, DEVMODEW> _savedDisplayModes = new Dictionary<string, DEVMODEW>(StringComparer.OrdinalIgnoreCase);

        static List<DisplayMonitorRecord> EnumeratePhysicalMonitors()
        {
            List<DisplayMonitorRecord> list = new List<DisplayMonitorRecord>();
            try
            {
                EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr hMon, IntPtr hdc, ref RECT rc, IntPtr data)
                {
                    MONITORINFOEXW mi = new MONITORINFOEXW();
                    mi.cbSize = Marshal.SizeOf(typeof(MONITORINFOEXW));
                    if (GetMonitorInfoExW(hMon, ref mi) && !string.IsNullOrEmpty(mi.szDevice))
                    {
                        list.Add(new DisplayMonitorRecord
                        {
                            DeviceName = mi.szDevice,
                            Bounds = mi.rcMonitor,
                            Primary = (mi.dwFlags & MONITORINFOF_PRIMARY) != 0
                        });
                    }
                    return true;
                }, IntPtr.Zero);
            }
            catch { }
            return list;
        }

        static string ResolveDisplayDeviceName(Dictionary<string, object> obj)
        {
            string explicitDev = GetStr(obj, "deviceName");
            if (!string.IsNullOrEmpty(explicitDev))
            {
                DEVMODEW check = new DEVMODEW();
                check.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODEW));
                if (EnumDisplaySettingsExW(explicitDev, ENUM_CURRENT_SETTINGS, ref check, 0))
                {
                    return explicitDev;
                }
            }

            List<DisplayMonitorRecord> monitors = EnumeratePhysicalMonitors();
            if (monitors.Count == 0) return "";

            double px = 0, py = 0, pw = 0, ph = 0;
            bool hasBounds = TryGetDouble(obj, "px", out px) && TryGetDouble(obj, "py", out py)
                && TryGetDouble(obj, "pw", out pw) && TryGetDouble(obj, "ph", out ph)
                && pw > 0 && ph > 0;
            if (hasBounds)
            {
                DisplayMonitorRecord best = null;
                double bestScore = double.MaxValue;
                foreach (DisplayMonitorRecord m in monitors)
                {
                    int mw = m.Bounds.Right - m.Bounds.Left;
                    int mh = m.Bounds.Bottom - m.Bounds.Top;
                    double score = Math.Abs(m.Bounds.Left - px) + Math.Abs(m.Bounds.Top - py)
                        + Math.Abs(mw - pw) + Math.Abs(mh - ph);
                    if (score < bestScore)
                    {
                        bestScore = score;
                        best = m;
                    }
                }
                if (best != null) return best.DeviceName;
            }

            foreach (DisplayMonitorRecord m in monitors)
            {
                if (m.Primary) return m.DeviceName;
            }
            return monitors[0].DeviceName;
        }

        static Dictionary<string, object> DevModeToDict(DEVMODEW dm)
        {
            Dictionary<string, object> d = new Dictionary<string, object>();
            d["width"] = (int)dm.dmPelsWidth;
            d["height"] = (int)dm.dmPelsHeight;
            d["refreshRate"] = (int)dm.dmDisplayFrequency;
            d["bitsPerPel"] = (int)dm.dmBitsPerPel;
            return d;
        }

        static void HandleDisplayModes(Dictionary<string, object> obj, JavaScriptSerializer serializer)
        {
            string reqId = GetStr(obj, "reqId");
            string deviceName = ResolveDisplayDeviceName(obj);
            Dictionary<string, object> res = new Dictionary<string, object>();
            res["event"] = "display_modes_result";
            res["reqId"] = reqId;
            if (string.IsNullOrEmpty(deviceName))
            {
                res["ok"] = false;
                res["error"] = "monitor_not_found";
                EmitJsonLine(serializer.Serialize(res));
                return;
            }

            DEVMODEW curDm = new DEVMODEW();
            curDm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODEW));
            if (!EnumDisplaySettingsExW(deviceName, ENUM_CURRENT_SETTINGS, ref curDm, 0))
            {
                res["ok"] = false;
                res["deviceName"] = deviceName;
                res["error"] = "enum_current_failed";
                EmitJsonLine(serializer.Serialize(res));
                return;
            }

            Dictionary<string, List<int>> ratesByRes = new Dictionary<string, List<int>>();
            Dictionary<string, int[]> dimsByRes = new Dictionary<string, int[]>();
            int modeIdx = 0;
            while (true)
            {
                DEVMODEW dm = new DEVMODEW();
                dm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODEW));
                if (!EnumDisplaySettingsExW(deviceName, modeIdx, ref dm, 0)) break;
                modeIdx++;
                if (dm.dmPelsWidth < 800 || dm.dmPelsHeight < 600 || dm.dmBitsPerPel < 32) continue;
                string key = dm.dmPelsWidth.ToString(CultureInfo.InvariantCulture) + "x" + dm.dmPelsHeight.ToString(CultureInfo.InvariantCulture);
                List<int> rates;
                if (!ratesByRes.TryGetValue(key, out rates))
                {
                    rates = new List<int>();
                    ratesByRes[key] = rates;
                    dimsByRes[key] = new int[] { (int)dm.dmPelsWidth, (int)dm.dmPelsHeight };
                }
                int hz = (int)dm.dmDisplayFrequency;
                if (hz > 0 && !rates.Contains(hz)) rates.Add(hz);
            }

            List<Dictionary<string, object>> modes = new List<Dictionary<string, object>>();
            foreach (KeyValuePair<string, List<int>> kv in ratesByRes)
            {
                int[] dims = dimsByRes[kv.Key];
                List<int> rates = kv.Value;
                if (rates.Count == 0) continue;
                rates.Sort();
                int maxHz = rates[rates.Count - 1];
                List<int> picked = new List<int>();
                picked.Add(maxHz);
                int hz60 = rates.Contains(60) ? 60 : (rates.Contains(59) ? 59 : 0);
                if (hz60 > 0 && hz60 != maxHz) picked.Add(hz60);
                foreach (int hz in picked)
                {
                    Dictionary<string, object> m = new Dictionary<string, object>();
                    m["width"] = dims[0];
                    m["height"] = dims[1];
                    m["refreshRate"] = hz;
                    modes.Add(m);
                }
            }

            modes.Sort(delegate(Dictionary<string, object> a, Dictionary<string, object> b)
            {
                long areaA = (long)(int)a["width"] * (long)(int)a["height"];
                long areaB = (long)(int)b["width"] * (long)(int)b["height"];
                if (areaB != areaA) return areaB.CompareTo(areaA);
                int wCmp = ((int)b["width"]).CompareTo((int)a["width"]);
                if (wCmp != 0) return wCmp;
                return ((int)b["refreshRate"]).CompareTo((int)a["refreshRate"]);
            });

            res["ok"] = true;
            res["deviceName"] = deviceName;
            res["current"] = DevModeToDict(curDm);
            res["modes"] = modes;
            EmitJsonLine(serializer.Serialize(res));
        }

        static void HandleDisplaySetMode(Dictionary<string, object> obj, JavaScriptSerializer serializer)
        {
            string reqId = GetStr(obj, "reqId");
            string deviceName = ResolveDisplayDeviceName(obj);
            double wVal, hVal, hzVal;
            int width = TryGetDouble(obj, "width", out wVal) ? (int)Math.Round(wVal) : 0;
            int height = TryGetDouble(obj, "height", out hVal) ? (int)Math.Round(hVal) : 0;
            int reqHz = TryGetDouble(obj, "refreshRate", out hzVal) ? (int)Math.Round(hzVal) : 0;

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["event"] = "display_mode_changed";
            res["reqId"] = reqId;
            res["action"] = "set";
            res["deviceName"] = deviceName;

            if (string.IsNullOrEmpty(deviceName) || width < 800 || height < 600)
            {
                res["ok"] = false;
                res["error"] = "invalid_mode_request";
                EmitJsonLine(serializer.Serialize(res));
                return;
            }

            bool found = false;
            DEVMODEW bestDm = new DEVMODEW();
            int bestScore = -1;
            int modeIdx = 0;
            while (true)
            {
                DEVMODEW dm = new DEVMODEW();
                dm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODEW));
                if (!EnumDisplaySettingsExW(deviceName, modeIdx, ref dm, 0)) break;
                modeIdx++;
                if ((int)dm.dmPelsWidth != width || (int)dm.dmPelsHeight != height || dm.dmBitsPerPel < 32) continue;
                int hz = (int)dm.dmDisplayFrequency;
                int score = hz;
                if (reqHz > 0)
                {
                    if (hz == reqHz) score = 100000 + hz;
                    else if (Math.Abs(hz - reqHz) <= 1) score = 50000 + hz;
                }
                if (!found || score > bestScore)
                {
                    found = true;
                    bestScore = score;
                    bestDm = dm;
                }
            }

            if (!found)
            {
                res["ok"] = false;
                res["error"] = "mode_not_supported";
                EmitJsonLine(serializer.Serialize(res));
                return;
            }

            DEVMODEW origDm = new DEVMODEW();
            origDm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODEW));
            lock (_displayModeLock)
            {
                bool addedToSaved = false;
                if (!_savedDisplayModes.TryGetValue(deviceName, out origDm))
                {
                    DEVMODEW curDm = new DEVMODEW();
                    curDm.dmSize = (ushort)Marshal.SizeOf(typeof(DEVMODEW));
                    if (!EnumDisplaySettingsExW(deviceName, ENUM_CURRENT_SETTINGS, ref curDm, 0))
                    {
                        res["ok"] = false;
                        res["error"] = "enum_current_failed";
                        EmitJsonLine(serializer.Serialize(res));
                        return;
                    }
                    _savedDisplayModes[deviceName] = curDm;
                    origDm = curDm;
                    addedToSaved = true;
                }

                bestDm.dmFields = DM_BITSPERPEL | DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
                // Temporary mode change ONLY (dwflags = 0; NEVER CDS_UPDATEREGISTRY)
                int rc = ChangeDisplaySettingsExW(deviceName, ref bestDm, IntPtr.Zero, 0, IntPtr.Zero);
                if (rc != DISP_CHANGE_SUCCESSFUL)
                {
                    if (addedToSaved) _savedDisplayModes.Remove(deviceName);
                    res["ok"] = false;
                    res["error"] = "change_failed_" + rc.ToString(CultureInfo.InvariantCulture);
                    res["code"] = rc;
                    EmitJsonLine(serializer.Serialize(res));
                    return;
                }
            }

            RefreshVirtualScreenBounds(true);
            res["ok"] = true;
            res["mode"] = DevModeToDict(bestDm);
            res["original"] = DevModeToDict(origDm);
            EmitJsonLine(serializer.Serialize(res));
        }

        static int RevertAllSavedDisplayModes()
        {
            int count = 0;
            lock (_displayModeLock)
            {
                if (_savedDisplayModes.Count == 0) return 0;
                List<KeyValuePair<string, DEVMODEW>> entries = new List<KeyValuePair<string, DEVMODEW>>(_savedDisplayModes);
                _savedDisplayModes.Clear();
                foreach (KeyValuePair<string, DEVMODEW> kv in entries)
                {
                    try
                    {
                        DEVMODEW orig = kv.Value;
                        orig.dmFields = DM_BITSPERPEL | DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
                        ChangeDisplaySettingsExW(kv.Key, ref orig, IntPtr.Zero, 0, IntPtr.Zero);
                        count++;
                    }
                    catch { }
                }
            }
            if (count > 0) RefreshVirtualScreenBounds(true);
            return count;
        }

        static void HandleDisplayRevertMode(Dictionary<string, object> obj, JavaScriptSerializer serializer)
        {
            string reqId = GetStr(obj, "reqId");
            string deviceName = GetStr(obj, "deviceName");
            int revertedCount = 0;
            DEVMODEW restoredDm = new DEVMODEW();
            bool hasRestored = false;

            if (!string.IsNullOrEmpty(deviceName))
            {
                lock (_displayModeLock)
                {
                    DEVMODEW orig;
                    if (_savedDisplayModes.TryGetValue(deviceName, out orig))
                    {
                        _savedDisplayModes.Remove(deviceName);
                        orig.dmFields = DM_BITSPERPEL | DM_PELSWIDTH | DM_PELSHEIGHT | DM_DISPLAYFREQUENCY;
                        ChangeDisplaySettingsExW(deviceName, ref orig, IntPtr.Zero, 0, IntPtr.Zero);
                        restoredDm = orig;
                        hasRestored = true;
                        revertedCount = 1;
                    }
                }
                if (revertedCount > 0) RefreshVirtualScreenBounds(true);
            }
            else
            {
                revertedCount = RevertAllSavedDisplayModes();
            }

            Dictionary<string, object> res = new Dictionary<string, object>();
            res["event"] = "display_mode_changed";
            res["reqId"] = reqId;
            res["action"] = "revert";
            res["deviceName"] = deviceName;
            res["ok"] = true;
            res["revertedCount"] = revertedCount;
            if (hasRestored) res["mode"] = DevModeToDict(restoredDm);
            EmitJsonLine(serializer.Serialize(res));
        }

        static void SetWindowAnimationSuppressed(bool suppress)
        {
            try
            {
                if (suppress)
                {
                    if (_winAnimSuppressed) return;
                    ANIMATIONINFO ai = new ANIMATIONINFO { cbSize = (uint)Marshal.SizeOf(typeof(ANIMATIONINFO)), iMinAnimate = 0 };
                    if (SystemParametersInfo(SPI_GETANIMATION, ai.cbSize, ref ai, 0))
                    {
                        _savedMinAnimate = ai.iMinAnimate;
                        _winAnimSuppressed = true;
                        if (ai.iMinAnimate != 0)
                        {
                            ai.iMinAnimate = 0;
                            SystemParametersInfo(SPI_SETANIMATION, ai.cbSize, ref ai, 0);
                        }
                    }
                }
                else
                {
                    if (!_winAnimSuppressed) return;
                    _winAnimSuppressed = false;
                    if (_savedMinAnimate != 0)
                    {
                        ANIMATIONINFO ai = new ANIMATIONINFO { cbSize = (uint)Marshal.SizeOf(typeof(ANIMATIONINFO)), iMinAnimate = _savedMinAnimate };
                        SystemParametersInfo(SPI_SETANIMATION, ai.cbSize, ref ai, 0);
                        _savedMinAnimate = 0;
                    }
                }
            }
            catch { }
        }

        static void ReleaseAllKeysAndMouse()
        {
            _swallowedOwnNcLeftDown = false;
            foreach (KeyValuePair<ushort, bool> kv in new List<KeyValuePair<ushort, bool>>(_activeKeys))
            {
                SendVirtualKey(kv.Key, kv.Value, true);
            }
            _activeKeys.Clear();

            // Always force-release standard Windows modifiers in case host & helper went out of sync
            ushort[] nonExtMods = { 0xA0, 0xA1, 0x10, 0xA2, 0x11, 0xA4, 0x12 };
            foreach (ushort vk in nonExtMods) SendVirtualKey(vk, false, true);
            ushort[] extMods = { 0xA3, 0xA5, 0x5B, 0x5C };
            foreach (ushort vk in extMods) SendVirtualKey(vk, true, true);

            if (_leftDown) { SendMouse(0, 0, MOUSEEVENTF_LEFTUP); _leftDown = false; }
            if (_rightDown) { SendMouse(0, 0, MOUSEEVENTF_RIGHTUP); _rightDown = false; }
            if (_middleDown) { SendMouse(0, 0, MOUSEEVENTF_MIDDLEUP); _middleDown = false; }
            if (_x1Down) { SendMouse(0, 0, MOUSEEVENTF_XUP, XBUTTON1); _x1Down = false; }
            if (_x2Down) { SendMouse(0, 0, MOUSEEVENTF_XUP, XBUTTON2); _x2Down = false; }
        }

        static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && wParam == (IntPtr)WM_MOUSEMOVE)
            {
                MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                bool isInjected = (info.flags & LLMHF_INJECTED) != 0 || info.dwExtraInfo == AIRDESK_MAGIC;
                if (!isInjected)
                {
                    long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                    long prev = Interlocked.Read(ref _lastPhysicalNotifyMs);
                    if (now - prev > 600 && Interlocked.CompareExchange(ref _lastPhysicalNotifyMs, now, prev) == prev)
                    {
                        Interlocked.Exchange(ref _physicalMousePending, 1);
                        _physicalMouseSignal.Set();
                    }
                }
            }
            return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
        }

        static void EmitJsonLine(string json)
        {
            lock (_stdoutLock)
            {
                try { Console.WriteLine(json); } catch { }
            }
        }

        static string GetDesktopName(IntPtr hDesk)
        {
            if (hDesk == IntPtr.Zero) return "";
            int needed = 0;
            GetUserObjectInformationW(hDesk, UOI_NAME, null, 0, out needed);
            if (needed <= 0) return "";
            byte[] buf = new byte[needed];
            if (!GetUserObjectInformationW(hDesk, UOI_NAME, buf, needed, out needed))
            {
                return "";
            }
            return Encoding.Unicode.GetString(buf).TrimEnd('\0');
        }

        static bool? SampleSecureDesktop()
        {
            bool? sampleSecure = null;
            IntPtr hDesk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
            if (hDesk == IntPtr.Zero)
            {
                int err = Marshal.GetLastWin32Error();
                if (err == ERROR_ACCESS_DENIED)
                {
                    sampleSecure = true;
                }
            }
            else
            {
                try
                {
                    string name = GetDesktopName(hDesk);
                    if (!string.IsNullOrEmpty(name))
                    {
                        sampleSecure = !string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase);
                    }
                }
                finally
                {
                    CloseDesktop(hDesk);
                }
            }
            return sampleSecure;
        }

        static void StartSecureDesktopMonitor()
        {
            _secureDesktopStopping = false;
            Thread monitorThread = new Thread(() =>
            {
                bool reportedSecure = false;
                bool? initSecure = SampleSecureDesktop();
                if (initSecure.HasValue)
                {
                    reportedSecure = initSecure.Value;
                    EmitJsonLine("{\"event\":\"secure_desktop\",\"active\":" + (reportedSecure ? "true" : "false") + "}");
                }

                bool? pendingSecure = null;
                int pendingCount = 0;
                string lastCursorShape = "";
                int tickCount = 0;
                while (!_secureDesktopStopping)
                {
                    if (_secureDesktopStopEvent.WaitOne(80) || _secureDesktopStopping) break;
                    string curShape = SampleCursorShape();
                    if (curShape != lastCursorShape)
                    {
                        lastCursorShape = curShape;
                        EmitJsonLine("{\"event\":\"cursor_shape\",\"shape\":\"" + curShape + "\"}");
                    }
                    tickCount++;
                    if (tickCount < 5) continue;
                    tickCount = 0;
                    bool? sampleSecure = SampleSecureDesktop();

                    if (!sampleSecure.HasValue) continue;
                    bool nowSecure = sampleSecure.Value;
                    if (nowSecure == reportedSecure)
                    {
                        pendingSecure = null;
                        pendingCount = 0;
                        continue;
                    }
                    if (pendingSecure.HasValue && pendingSecure.Value == nowSecure)
                    {
                        pendingCount++;
                    }
                    else
                    {
                        pendingSecure = nowSecure;
                        pendingCount = 1;
                    }
                    if (pendingCount >= 2)
                    {
                        reportedSecure = nowSecure;
                        pendingSecure = null;
                        pendingCount = 0;
                        EmitJsonLine("{\"event\":\"secure_desktop\",\"active\":" + (reportedSecure ? "true" : "false") + "}");
                    }
                }
            });
            monitorThread.IsBackground = true;
            _secureDesktopThread = monitorThread;
            monitorThread.Start();
        }

        static void StopSecureDesktopMonitor()
        {
            _secureDesktopStopping = true;
            _secureDesktopStopEvent.Set();
            Thread t = _secureDesktopThread;
            _secureDesktopThread = null;
            if (t != null && t.IsAlive && Thread.CurrentThread != t)
            {
                try { t.Join(400); } catch { }
            }
        }

        static void StartPhysicalMouseMonitor()
        {
            _hookStopping = false;
            Thread notifyThread = new Thread(() =>
            {
                while (!_hookStopping)
                {
                    _physicalMouseSignal.WaitOne();
                    if (_hookStopping) break;
                    if (Interlocked.Exchange(ref _physicalMousePending, 0) == 1)
                    {
                        EmitJsonLine("{\"event\":\"physical_mouse_override\"}");
                    }
                }
            });
            notifyThread.IsBackground = true;
            _notifyThread = notifyThread;
            notifyThread.Start();

            Thread hookThread = new Thread(() =>
            {
                _hookThreadId = GetCurrentThreadId();
                _mouseProc = HookCallback;
                _mouseHookHandle = SetWindowsHookEx(WH_MOUSE_LL, _mouseProc, IntPtr.Zero, 0);
                MSG msg;
                while (GetMessage(out msg, IntPtr.Zero, 0, 0)) { }
                IntPtr h = Interlocked.Exchange(ref _mouseHookHandle, IntPtr.Zero);
                if (h != IntPtr.Zero) UnhookWindowsHookEx(h);
            });
            hookThread.IsBackground = true;
            _hookThread = hookThread;
            hookThread.Start();
        }

        static void StopPhysicalMouseMonitor()
        {
            _hookStopping = true;
            _physicalMouseSignal.Set();
            IntPtr h = Interlocked.Exchange(ref _mouseHookHandle, IntPtr.Zero);
            if (h != IntPtr.Zero)
            {
                try { UnhookWindowsHookEx(h); } catch { }
            }
            if (_hookThreadId != 0)
            {
                try { PostThreadMessage(_hookThreadId, WM_QUIT, IntPtr.Zero, IntPtr.Zero); } catch { }
            }
            Thread ht = _hookThread;
            _hookThread = null;
            if (ht != null && ht.IsAlive && Thread.CurrentThread != ht)
            {
                try { ht.Join(400); } catch { }
            }
            Thread nt = _notifyThread;
            _notifyThread = null;
            if (nt != null && nt.IsAlive && Thread.CurrentThread != nt)
            {
                try { nt.Join(400); } catch { }
            }
            _hookThreadId = 0;
        }

        static void SetSessionActive(bool active)
        {
            lock (_monitorLock)
            {
                if (active == _sessionActive) return;
                if (active)
                {
                    _sessionActive = true;
                    _hookStopping = false;
                    _secureDesktopStopping = false;
                    Interlocked.Exchange(ref _physicalMousePending, 0);
                    Interlocked.Exchange(ref _lastPhysicalNotifyMs, 0);
                    _physicalMouseSignal.Reset();
                    _secureDesktopStopEvent.Reset();
                    StartPhysicalMouseMonitor();
                    StartSecureDesktopMonitor();
                }
                else
                {
                    _sessionActive = false;
                    StopSecureDesktopMonitor();
                    StopPhysicalMouseMonitor();
                }
            }
        }

        static readonly bool _isProcessElevated = DetectIsProcessElevated();

        static bool DetectIsProcessElevated()
        {
            try
            {
                using (var id = System.Security.Principal.WindowsIdentity.GetCurrent())
                {
                    var principal = new System.Security.Principal.WindowsPrincipal(id);
                    return principal.IsInRole(System.Security.Principal.WindowsBuiltInRole.Administrator);
                }
            }
            catch
            {
                return false;
            }
        }

        static string EscapeJsonSimple(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        static string QueryCurrentInputDesktopName()
        {
            IntPtr hDesk = IntPtr.Zero;
            try
            {
                hDesk = OpenInputDesktop(0, false, DESKTOP_READOBJECTS);
                if (hDesk == IntPtr.Zero) return "";
                return GetDesktopName(hDesk) ?? "";
            }
            catch
            {
                return "";
            }
            finally
            {
                if (hDesk != IntPtr.Zero) CloseDesktop(hDesk);
            }
        }

        static void InvokeSendInput(INPUT[] inputs, string opTag = "unknown")
        {
            if (inputs == null || inputs.Length == 0) return;
            int cbSize = Marshal.SizeOf(typeof(INPUT));
            SetLastError(0);
            uint sent = SendInput((uint)inputs.Length, inputs, cbSize);
            if (sent < inputs.Length)
            {
                int err = Marshal.GetLastWin32Error();
                long failCount = Interlocked.Increment(ref _sendInputFailCount);
                _lastSendInputError = err;
                long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                long prevEmit = Interlocked.Read(ref _lastSendErrorEmitMs);
                if (now - prevEmit >= 2000 && Interlocked.CompareExchange(ref _lastSendErrorEmitMs, now, prevEmit) == prevEmit)
                {
                    string deskName = QueryCurrentInputDesktopName();
                    EmitJsonLine(
                        "{\"event\":\"send_input_error\",\"failedCount\":" + failCount +
                        ",\"lastError\":" + err +
                        ",\"sent\":" + sent +
                        ",\"expected\":" + inputs.Length +
                        ",\"op\":\"" + EscapeJsonSimple(opTag) + "\"" +
                        ",\"cbSize\":" + cbSize +
                        ",\"is64\":" + (IntPtr.Size == 8 ? "true" : "false") +
                        ",\"elevated\":" + (_isProcessElevated ? "true" : "false") +
                        ",\"desktop\":\"" + EscapeJsonSimple(deskName) + "\"}"
                    );
                }
                long prev = Interlocked.Read(ref _lastSendErrorLogMs);
                if (now - prev >= 5000 && Interlocked.CompareExchange(ref _lastSendErrorLogMs, now, prev) == prev)
                {
                    try
                    {
                        Console.Error.WriteLine("[AirDeskWinHelper] SendInput incomplete: op=" + opTag + " sent=" + sent + "/" + inputs.Length + " err=" + err + " cbSize=" + cbSize);
                    }
                    catch { }
                }
            }
        }

        static void RefreshVirtualScreenBounds(bool force)
        {
            long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (!force && now - _lastMetricsRefreshMs < 2000) return;
            _lastMetricsRefreshMs = now;
            _cachedVx = GetSystemMetrics(SM_XVIRTUALSCREEN);
            _cachedVy = GetSystemMetrics(SM_YVIRTUALSCREEN);
            _cachedVw = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
            _cachedVh = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        }

        static void SendMouse(int dx, int dy, uint flags, uint mouseData = 0)
        {
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_MOUSE;
            inputs[0].u.mi = new MOUSEINPUT
            {
                dx = dx, dy = dy, mouseData = mouseData,
                dwFlags = flags, time = 0, dwExtraInfo = AIRDESK_MAGIC
            };
            string opTag = (flags & MOUSEEVENTF_ABSOLUTE) != 0 ? "m:abs"
                : ((flags & (MOUSEEVENTF_WHEEL | MOUSEEVENTF_HWHEEL)) != 0 ? "m:whl"
                : ((flags & MOUSEEVENTF_MOVE) != 0 ? "m:rel" : "m:btn"));
            InvokeSendInput(inputs, opTag);
        }

        // Split large batched relative mouse deltas into <= 4px sub-steps within a single
        // atomic SendInput batch so Windows "Enhance Pointer Precision" stays in its linear
        // 1:1 zone instead of multiplying batched 8ms deltas by 2x-4x ("slingshot/float").
        static void SendRelativeMouseSmooth(int totalDx, int totalDy)
        {
            if (totalDx == 0 && totalDy == 0) return;
            int maxAxis = Math.Max(Math.Abs(totalDx), Math.Abs(totalDy));
            const int maxStep = 4;
            int steps = maxAxis <= maxStep ? 1 : Math.Min(64, (maxAxis + maxStep - 1) / maxStep);
            if (steps <= 1)
            {
                SendMouse(totalDx, totalDy, MOUSEEVENTF_MOVE);
                return;
            }
            INPUT[] inputs = new INPUT[steps];
            int accX = 0;
            int accY = 0;
            for (int i = 1; i <= steps; i++)
            {
                int nextX = (int)Math.Round((double)totalDx * i / steps);
                int nextY = (int)Math.Round((double)totalDy * i / steps);
                int sx = nextX - accX;
                int sy = nextY - accY;
                accX = nextX;
                accY = nextY;
                inputs[i - 1].type = INPUT_MOUSE;
                inputs[i - 1].u.mi = new MOUSEINPUT
                {
                    dx = sx, dy = sy, mouseData = 0,
                    dwFlags = MOUSEEVENTF_MOVE, time = 0, dwExtraInfo = AIRDESK_MAGIC
                };
            }
            InvokeSendInput(inputs, "m:rel");
        }

        static void SendVirtualKey(ushort vk, bool isExtended, bool keyUp)
        {
            uint flags = (isExtended ? KEYEVENTF_EXTENDEDKEY : 0u) | (keyUp ? KEYEVENTF_KEYUP : 0u);
            ushort scan = (ushort)(MapVirtualKey(vk, MAPVK_VK_TO_VSC) & 0xFF);
            INPUT[] inputs = new INPUT[1];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].u.ki = new KEYBDINPUT
            {
                wVk = vk, wScan = scan, dwFlags = flags,
                time = 0, dwExtraInfo = AIRDESK_MAGIC
            };
            InvokeSendInput(inputs, keyUp ? "k:up" : "k:down");
        }

        static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            List<INPUT> list = new List<INPUT>(text.Length * 2);
            foreach (char ch in text)
            {
                list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = KEYEVENTF_UNICODE, dwExtraInfo = AIRDESK_MAGIC } } });
                list.Add(new INPUT { type = INPUT_KEYBOARD, u = new InputUnion { ki = new KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, dwExtraInfo = AIRDESK_MAGIC } } });
            }
            InvokeSendInput(list.ToArray(), "text:unicode");
        }

        static bool TryMapCodeToVk(string code, out ushort vk, out bool isExtended)
        {
            vk = 0;
            isExtended = false;
            if (string.IsNullOrEmpty(code)) return false;

            switch (code)
            {
                case "Escape": vk = 0x1B; return true;
                case "Tab": vk = 0x09; return true;
                case "Enter": vk = 0x0D; return true;
                case "NumpadEnter": vk = 0x0D; isExtended = true; return true;
                case "Backspace": vk = 0x08; return true;
                case "Space": vk = 0x20; return true;
                case "CapsLock": vk = 0x14; return true;
                case "PrintScreen": vk = 0x2C; isExtended = true; return true;

                // Extended navigation & editing keys (require KEYEVENTF_EXTENDEDKEY for terminals/games)
                case "Insert": vk = 0x2D; isExtended = true; return true;
                case "Delete": vk = 0x2E; isExtended = true; return true;
                case "Home": vk = 0x24; isExtended = true; return true;
                case "End": vk = 0x23; isExtended = true; return true;
                case "PageUp": vk = 0x21; isExtended = true; return true;
                case "PageDown": vk = 0x22; isExtended = true; return true;
                case "ArrowLeft": vk = 0x25; isExtended = true; return true;
                case "ArrowUp": vk = 0x26; isExtended = true; return true;
                case "ArrowRight": vk = 0x27; isExtended = true; return true;
                case "ArrowDown": vk = 0x28; isExtended = true; return true;

                // Modifiers
                case "ControlLeft": vk = 0xA2; return true;
                case "ControlRight": vk = 0xA3; isExtended = true; return true;
                case "AltLeft": vk = 0xA4; return true;
                case "AltRight": vk = 0xA5; isExtended = true; return true;
                case "ShiftLeft": vk = 0xA0; return true;
                case "ShiftRight": vk = 0xA1; return true;
                case "MetaLeft": vk = 0x5B; isExtended = true; return true;
                case "MetaRight": vk = 0x5C; isExtended = true; return true;

                // Punctuation (OEM US layout VKs)
                case "Minus": vk = 0xBD; return true;
                case "Equal": vk = 0xBB; return true;
                case "BracketLeft": vk = 0xDB; return true;
                case "BracketRight": vk = 0xDD; return true;
                case "Backslash": vk = 0xDC; return true;
                case "Semicolon": vk = 0xBA; return true;
                case "Quote": vk = 0xDE; return true;
                case "Backquote": vk = 0xC0; return true;
                case "Comma": vk = 0xBC; return true;
                case "Period": vk = 0xBE; return true;
                case "Slash": vk = 0xBF; return true;

                // Numpad operators
                case "NumpadMultiply": vk = 0x6A; return true;
                case "NumpadAdd": vk = 0x6B; return true;
                case "NumpadSubtract": vk = 0x6D; return true;
                case "NumpadDecimal": vk = 0x6E; return true;
                case "NumpadDivide": vk = 0x6F; isExtended = true; return true;
            }

            if (code.StartsWith("Key") && code.Length == 4) { vk = (ushort)char.ToUpper(code[3]); return true; }
            if (code.StartsWith("Digit") && code.Length == 6) { vk = (ushort)code[5]; return true; }
            if (code.StartsWith("Numpad") && code.Length == 7 && char.IsDigit(code[6]))
            {
                vk = (ushort)(0x60 + (code[6] - '0'));
                return true;
            }
            if (code == "Pause") { vk = 0x13; return true; }
            if (code == "ContextMenu") { vk = 0x5D; isExtended = true; return true; }
            if (code == "NumLock") { vk = 0x90; isExtended = true; return true; }
            if (code == "ScrollLock") { vk = 0x91; return true; }
            if (code == "IntlBackslash") { vk = 0xE2; return true; }
            if (code.StartsWith("F") && code.Length <= 3)
            {
                int fn;
                if (int.TryParse(code.Substring(1), out fn) && fn >= 1 && fn <= 24)
                {
                    vk = (ushort)(0x6F + fn);
                    return true;
                }
            }
            return false;
        }

        static string GetStr(Dictionary<string, object> obj, string key)
        {
            object val;
            return obj.TryGetValue(key, out val) && val != null ? Convert.ToString(val) : "";
        }

        static bool TryGetDouble(Dictionary<string, object> obj, string key, out double result)
        {
            object val;
            if (obj.TryGetValue(key, out val) && val != null)
            {
                try { result = Convert.ToDouble(val); return !double.IsNaN(result) && !double.IsInfinity(result); }
                catch { }
            }
            result = 0;
            return false;
        }

        static bool TryParseTwoDoubles(string line, out double a, out double b)
        {
            a = 0;
            b = 0;
            int sp = line.IndexOf(' ', 2);
            if (sp <= 2 || sp + 1 >= line.Length) return false;
            string s1 = line.Substring(2, sp - 2);
            string s2 = line.Substring(sp + 1);
            return double.TryParse(s1, NumberStyles.Float, CultureInfo.InvariantCulture, out a) &&
                   double.TryParse(s2, NumberStyles.Float, CultureInfo.InvariantCulture, out b) &&
                   !double.IsNaN(a) && !double.IsInfinity(a) &&
                   !double.IsNaN(b) && !double.IsInfinity(b);
        }

        static bool TryHandleCompactCommand(string line)
        {
            if (string.IsNullOrEmpty(line) || line.Length < 4 || line[1] != ' ') return false;
            char cmd = line[0];
            if (cmd == 'R')
            {
                double dx, dy;
                if (!TryParseTwoDoubles(line, out dx, out dy)) return false;
                SendRelativeMouseSmooth((int)Math.Round(dx), (int)Math.Round(dy));
                return true;
            }
            if (cmd == 'A')
            {
                double px, py;
                if (!TryParseTwoDoubles(line, out px, out py)) return false;
                RefreshVirtualScreenBounds(false);
                int normX = (int)Math.Round(((px - _cachedVx) * 65535.0) / Math.Max(1, _cachedVw - 1));
                int normY = (int)Math.Round(((py - _cachedVy) * 65535.0) / Math.Max(1, _cachedVh - 1));
                normX = Math.Max(0, Math.Min(65535, normX));
                normY = Math.Max(0, Math.Min(65535, normY));
                SendMouse(normX, normY, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                return true;
            }
            if (cmd == 'W')
            {
                double dx, dy;
                if (!TryParseTwoDoubles(line, out dx, out dy)) return false;
                int wheel = (int)Math.Round(-dy * 120.0);
                if (wheel != 0) SendMouse(0, 0, MOUSEEVENTF_WHEEL, unchecked((uint)wheel));
                int hwheel = (int)Math.Round(dx * 120.0);
                if (hwheel != 0) SendMouse(0, 0, MOUSEEVENTF_HWHEEL, unchecked((uint)hwheel));
                return true;
            }
            return false;
        }

        static string ReadLineBounded(TextReader reader, int maxChars = 32768)
        {
            StringBuilder sb = new StringBuilder(256);
            int ch;
            while ((ch = reader.Read()) != -1)
            {
                if (ch == '\r') continue;
                if (ch == '\n') return sb.ToString();
                sb.Append((char)ch);
                if (sb.Length > maxChars)
                {
                    throw new InvalidDataException("Input line exceeded maximum allowed length");
                }
            }
            return sb.Length > 0 ? sb.ToString() : null;
        }

        [STAThread]
        static void Main(string[] args)
        {
            Console.InputEncoding = Encoding.UTF8;
            Console.OutputEncoding = Encoding.UTF8;
            if (args != null && args.Length > 0)
            {
                if (string.Equals(args[0], "--audio-list", StringComparison.OrdinalIgnoreCase))
                {
                    AudioRouter.PrintAudioListJson();
                    return;
                }
                if (string.Equals(args[0], "--audio-set", StringComparison.OrdinalIgnoreCase))
                {
                    string devId = args.Length > 1 ? args[1] : "";
                    AudioRouter.SetDefaultDeviceJson(devId);
                    return;
                }
                if (string.Equals(args[0], "--power-sleep", StringComparison.OrdinalIgnoreCase))
                {
                    try
                    {
                        bool ok = SetSuspendState(false, false, false);
                        if (ok)
                        {
                            Console.WriteLine("{\"ok\":true}");
                        }
                        else
                        {
                            int err = Marshal.GetLastWin32Error();
                            Console.WriteLine("{\"ok\":false,\"error\":\"win32_" + err.ToString(CultureInfo.InvariantCulture) + "\"}");
                        }
                    }
                    catch (Exception ex)
                    {
                        JavaScriptSerializer errJson = new JavaScriptSerializer();
                        Dictionary<string, object> errObj = new Dictionary<string, object>();
                        errObj["ok"] = false;
                        errObj["error"] = ex.Message;
                        Console.WriteLine(errJson.Serialize(errObj));
                    }
                    return;
                }
            }
            try
            {
                if (!SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2))
                {
                    SetProcessDPIAware();
                }
            }
            catch
            {
                try { SetProcessDPIAware(); } catch { }
            }
            RefreshVirtualScreenBounds(true);

            JavaScriptSerializer serializer = new JavaScriptSerializer { MaxJsonLength = 2000000 };

            string line;
            try
            {
                while ((line = ReadLineBounded(Console.In, 32768)) != null)
                {
                    if (string.IsNullOrWhiteSpace(line)) continue;
                    try
                    {
                        if (line.Length >= 2 && line[0] != '{' && TryHandleCompactCommand(line))
                        {
                            continue;
                        }
                        Dictionary<string, object> obj = serializer.Deserialize<Dictionary<string, object>>(line);
                        if (obj == null) continue;
                        string t = GetStr(obj, "t");

                        if (t == "m:rel")
                        {
                            double dx, dy;
                            TryGetDouble(obj, "dx", out dx);
                            TryGetDouble(obj, "dy", out dy);
                            SendRelativeMouseSmooth((int)Math.Round(dx), (int)Math.Round(dy));
                        }
                        else if (t == "m:abs")
                        {
                            double px, py;
                            if (TryGetDouble(obj, "px", out px) && TryGetDouble(obj, "py", out py))
                            {
                                RefreshVirtualScreenBounds(false);
                                int normX = (int)Math.Round(((px - _cachedVx) * 65535.0) / Math.Max(1, _cachedVw - 1));
                                int normY = (int)Math.Round(((py - _cachedVy) * 65535.0) / Math.Max(1, _cachedVh - 1));
                                normX = Math.Max(0, Math.Min(65535, normX));
                                normY = Math.Max(0, Math.Min(65535, normY));
                                SendMouse(normX, normY, MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK);
                            }
                        }
                        else if (t == "m:btn")
                        {
                            string btn = GetStr(obj, "button");
                            bool down = GetStr(obj, "state") == "down";
                            if (btn == "left")
                            {
                                if (TryHandleOwnHostNonClientLeftClick(down))
                                {
                                    _leftDown = false;
                                    continue;
                                }
                                _leftDown = down;
                                SendMouse(0, 0, down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP);
                            }
                            else if (btn == "right")
                            {
                                _rightDown = down;
                                SendMouse(0, 0, down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP);
                            }
                            else if (btn == "middle")
                            {
                                _middleDown = down;
                                SendMouse(0, 0, down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP);
                            }
                            else if (btn == "x1")
                            {
                                _x1Down = down;
                                SendMouse(0, 0, down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP, XBUTTON1);
                            }
                            else if (btn == "x2")
                            {
                                _x2Down = down;
                                SendMouse(0, 0, down ? MOUSEEVENTF_XDOWN : MOUSEEVENTF_XUP, XBUTTON2);
                            }
                        }
                        else if (t == "m:whl")
                        {
                            double dx, dy;
                            if (TryGetDouble(obj, "dy", out dy))
                            {
                                int wheel = (int)Math.Round(-dy * 120.0);
                                if (wheel != 0) SendMouse(0, 0, MOUSEEVENTF_WHEEL, unchecked((uint)wheel));
                            }
                            if (TryGetDouble(obj, "dx", out dx))
                            {
                                int hwheel = (int)Math.Round(dx * 120.0);
                                if (hwheel != 0) SendMouse(0, 0, MOUSEEVENTF_HWHEEL, unchecked((uint)hwheel));
                            }
                        }
                        else if (t == "k:down" || t == "k:up")
                        {
                            ushort vk;
                            bool ext;
                            if (TryMapCodeToVk(GetStr(obj, "code"), out vk, out ext))
                            {
                                if (t == "k:down") _activeKeys[vk] = ext;
                                else _activeKeys.Remove(vk);
                                SendVirtualKey(vk, ext, t == "k:up");
                            }
                        }
                        else if (t == "k:release_all")
                        {
                            ReleaseAllKeysAndMouse();
                        }
                        else if (t == "text:unicode")
                        {
                            SendUnicodeText(GetStr(obj, "text"));
                        }
                        else if (t == "sys:fast_win_anim")
                        {
                            object enVal;
                            bool en = obj.TryGetValue("enabled", out enVal) && enVal is bool && (bool)enVal;
                            SetWindowAnimationSuppressed(en);
                        }
                        else if (t == "sys:session_state")
                        {
                            double hp;
                            if (TryGetDouble(obj, "hostPid", out hp) && hp > 0) _hostPid = (uint)hp;
                            object actVal;
                            bool act = obj.TryGetValue("active", out actVal) && actVal is bool && (bool)actVal;
                            SetSessionActive(act);
                        }
                        else if (t == "sys:display_modes")
                        {
                            HandleDisplayModes(obj, serializer);
                        }
                        else if (t == "sys:display_set_mode")
                        {
                            HandleDisplaySetMode(obj, serializer);
                        }
                        else if (t == "sys:display_revert_mode")
                        {
                            HandleDisplayRevertMode(obj, serializer);
                        }
                    }
                    catch
                    {
                        // Never crash helper loop on malformed input lines
                    }
                }
            }
            finally
            {
                RevertAllSavedDisplayModes();
                SetSessionActive(false);
                SetWindowAnimationSuppressed(false);
                ReleaseAllKeysAndMouse();
            }
        }
    }

    static class AudioRouter
    {
        private const int eRender = 0;
        private const uint DEVICE_STATE_ACTIVE = 0x00000001;
        private const int STGM_READ = 0;
        private const ushort VT_LPWSTR = 31;

        private enum ERole : uint
        {
            eConsole = 0,
            eMultimedia = 1,
            eCommunications = 2
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROPERTYKEY
        {
            public Guid fmtid;
            public uint pid;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROPVARIANT
        {
            public ushort vt;
            public ushort wReserved1;
            public ushort wReserved2;
            public ushort wReserved3;
            public IntPtr p;
            public IntPtr p2;
        }

        [DllImport("ole32.dll")]
        private static extern int PropVariantClear(ref PROPVARIANT pvar);

        [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
        private class MMDeviceEnumerator { }

        [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceEnumerator
        {
            [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint dwStateMask, out IMMDeviceCollection ppDevices);
            [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
            [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string pwstrId, out IMMDevice ppDevice);
            [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr pClient);
            [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr pClient);
        }

        [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDeviceCollection
        {
            [PreserveSig] int GetCount(out uint pcDevices);
            [PreserveSig] int Item(uint nDevice, out IMMDevice ppDevice);
        }

        [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IMMDevice
        {
            [PreserveSig] int Activate(ref Guid iid, uint dwClsCtx, IntPtr pActivationParams, [MarshalAs(UnmanagedType.IUnknown)] out object ppInterface);
            [PreserveSig] int OpenPropertyStore(int stgmAccess, out IPropertyStore ppProperties);
            [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string ppstrId);
            [PreserveSig] int GetState(out uint pdwState);
        }

        [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IPropertyStore
        {
            [PreserveSig] int GetCount(out uint cProps);
            [PreserveSig] int GetAt(uint iProp, out PROPERTYKEY pkey);
            [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT pv);
            [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT propvar);
            [PreserveSig] int Commit();
        }

        [ComImport, Guid("870AF99C-171D-4F9E-AF0D-E63DF40C2BC9")]
        private class CPolicyConfigClient { }

        [ComImport, Guid("F8679F50-850A-41CF-9C72-430F290290C8")]
        [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
        private interface IPolicyConfig
        {
            [PreserveSig] int GetMixFormat();
            [PreserveSig] int GetDeviceFormat();
            [PreserveSig] int ResetDeviceFormat();
            [PreserveSig] int SetDeviceFormat();
            [PreserveSig] int GetProcessingPeriod();
            [PreserveSig] int SetProcessingPeriod();
            [PreserveSig] int GetShareMode();
            [PreserveSig] int SetShareMode();
            [PreserveSig] int GetPropertyValue();
            [PreserveSig] int SetPropertyValue();
            [PreserveSig] int SetDefaultEndpoint([In, MarshalAs(UnmanagedType.LPWStr)] string wszDeviceId, [In, MarshalAs(UnmanagedType.U4)] ERole role);
            [PreserveSig] int SetEndpointVisibility();
        }

        private static readonly PROPERTYKEY PKEY_Device_FriendlyName = new PROPERTYKEY
        {
            fmtid = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"),
            pid = 14
        };

        private static string GetFriendlyName(IMMDevice dev)
        {
            if (dev == null) return "";
            IPropertyStore store = null;
            try
            {
                if (dev.OpenPropertyStore(STGM_READ, out store) != 0 || store == null) return "";
                PROPERTYKEY key = PKEY_Device_FriendlyName;
                PROPVARIANT pv;
                if (store.GetValue(ref key, out pv) != 0) return "";
                try
                {
                    if (pv.vt == VT_LPWSTR && pv.p != IntPtr.Zero)
                    {
                        return Marshal.PtrToStringUni(pv.p) ?? "";
                    }
                    return "";
                }
                finally
                {
                    PropVariantClear(ref pv);
                }
            }
            catch
            {
                return "";
            }
            finally
            {
                if (store != null) Marshal.ReleaseComObject(store);
            }
        }

        public static void PrintAudioListJson()
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            IMMDeviceEnumerator enumerator = null;
            IMMDeviceCollection col = null;
            IMMDevice defDev = null;
            try
            {
                enumerator = (IMMDeviceEnumerator)new MMDeviceEnumerator();
                string defaultId = "";
                if (enumerator.GetDefaultAudioEndpoint(eRender, (int)ERole.eMultimedia, out defDev) == 0 && defDev != null)
                {
                    defDev.GetId(out defaultId);
                }
                else if (enumerator.GetDefaultAudioEndpoint(eRender, (int)ERole.eConsole, out defDev) == 0 && defDev != null)
                {
                    defDev.GetId(out defaultId);
                }

                List<Dictionary<string, string>> devices = new List<Dictionary<string, string>>();
                if (enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, out col) == 0 && col != null)
                {
                    uint count = 0;
                    col.GetCount(out count);
                    for (uint i = 0; i < count; i++)
                    {
                        IMMDevice dev = null;
                        try
                        {
                            if (col.Item(i, out dev) == 0 && dev != null)
                            {
                                string id = "";
                                dev.GetId(out id);
                                string name = GetFriendlyName(dev);
                                if (!string.IsNullOrEmpty(id))
                                {
                                    Dictionary<string, string> item = new Dictionary<string, string>();
                                    item["id"] = id;
                                    item["name"] = string.IsNullOrEmpty(name) ? id : name;
                                    devices.Add(item);
                                }
                            }
                        }
                        finally
                        {
                            if (dev != null) Marshal.ReleaseComObject(dev);
                        }
                    }
                }

                Dictionary<string, object> result = new Dictionary<string, object>();
                result["ok"] = true;
                result["defaultId"] = defaultId ?? "";
                result["devices"] = devices;
                Console.WriteLine(ser.Serialize(result));
            }
            catch (Exception ex)
            {
                Dictionary<string, object> err = new Dictionary<string, object>();
                err["ok"] = false;
                err["error"] = ex.Message;
                Console.WriteLine(ser.Serialize(err));
            }
            finally
            {
                if (defDev != null) Marshal.ReleaseComObject(defDev);
                if (col != null) Marshal.ReleaseComObject(col);
                if (enumerator != null) Marshal.ReleaseComObject(enumerator);
            }
        }

        public static void SetDefaultDeviceJson(string deviceId)
        {
            JavaScriptSerializer ser = new JavaScriptSerializer();
            IPolicyConfig policy = null;
            try
            {
                if (string.IsNullOrWhiteSpace(deviceId))
                {
                    throw new ArgumentException("Missing deviceId");
                }
                policy = (IPolicyConfig)new CPolicyConfigClient();
                int hrConsole = policy.SetDefaultEndpoint(deviceId, ERole.eConsole);
                int hrMedia = policy.SetDefaultEndpoint(deviceId, ERole.eMultimedia);
                policy.SetDefaultEndpoint(deviceId, ERole.eCommunications);
                if (hrConsole != 0 && hrMedia != 0)
                {
                    Marshal.ThrowExceptionForHR(hrMedia != 0 ? hrMedia : hrConsole);
                }
                Dictionary<string, object> ok = new Dictionary<string, object>();
                ok["ok"] = true;
                Console.WriteLine(ser.Serialize(ok));
            }
            catch (Exception ex)
            {
                Dictionary<string, object> err = new Dictionary<string, object>();
                err["ok"] = false;
                err["error"] = ex.Message;
                Console.WriteLine(ser.Serialize(err));
            }
            finally
            {
                if (policy != null) Marshal.ReleaseComObject(policy);
            }
        }
    }
}
