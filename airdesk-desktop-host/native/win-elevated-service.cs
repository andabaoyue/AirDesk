using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.ServiceProcess;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace AirDeskElevatedService
{
    static class NativeApi
    {
        public static readonly IntPtr AIRDESK_MAGIC = new IntPtr(0x41495244);

        public const int INPUT_MOUSE = 0;
        public const int INPUT_KEYBOARD = 1;

        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
        public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
        public const uint MOUSEEVENTF_XDOWN = 0x0080;
        public const uint MOUSEEVENTF_XUP = 0x0100;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_HWHEEL = 0x1000;
        public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
        public const uint XBUTTON1 = 0x0001;
        public const uint XBUTTON2 = 0x0002;

        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;

        public const int SM_XVIRTUALSCREEN = 76;
        public const int SM_YVIRTUALSCREEN = 77;
        public const int SM_CXVIRTUALSCREEN = 78;
        public const int SM_CYVIRTUALSCREEN = 79;

        public const int WH_MOUSE_LL = 14;
        public const uint LLMHF_INJECTED = 0x00000001;
        public const int WM_MOUSEMOVE = 0x0200;

        public const uint SPI_GETANIMATION = 0x0048;
        public const uint SPI_SETANIMATION = 0x0049;
        public const uint WM_QUIT = 0x0012;

        [StructLayout(LayoutKind.Sequential)]
        public struct ANIMATIONINFO
        {
            public uint cbSize;
            public int iMinAnimate;
        }

        public const uint DESKTOP_READOBJECTS = 0x0001;
        public const uint DESKTOP_CREATEWINDOW = 0x0002;
        public const uint DESKTOP_CREATEMENU = 0x0004;
        public const uint DESKTOP_HOOKCONTROL = 0x0008;
        public const uint DESKTOP_JOURNALRECORD = 0x0010;
        public const uint DESKTOP_JOURNALPLAYBACK = 0x0020;
        public const uint DESKTOP_ENUMERATE = 0x0040;
        public const uint DESKTOP_WRITEOBJECTS = 0x0080;
        public const uint DESKTOP_SWITCHDESKTOP = 0x0100;
        public const uint DESKTOP_ALL_ACCESS = 0x01FF;
        public const int UOI_NAME = 2;

        public const uint TOKEN_ALL_ACCESS = 0xF01FF;
        public const int SecurityImpersonation = 2;
        public const int TokenPrimary = 1;
        public const int TokenSessionId = 12;
        public const uint CREATE_NO_WINDOW = 0x08000000;
        public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
        public const PipeOptions PipeOptionFirstInstance = (PipeOptions)0x00080000;
        public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
        public const uint MAPVK_VK_TO_VSC = 0;
        public const uint WM_GETTITLEBARINFOEX = 0x033F;
        public static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT { public int Left, Top, Right, Bottom; }

        [StructLayout(LayoutKind.Sequential)]
        public struct TITLEBARINFOEX
        {
            public uint cbSize;
            public RECT rcTitleBar;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)]
            public uint[] rgstate;
            [MarshalAs(UnmanagedType.ByValArray, SizeConst = 6)]
            public RECT[] rgrect;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT { public int type; public InputUnion u; }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT
        {
            public uint uMsg; public ushort wParamL; public ushort wParamH;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx; public int dy; public uint mouseData;
            public uint dwFlags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk; public ushort wScan; public uint dwFlags;
            public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MSLLHOOKSTRUCT
        {
            public int ptX; public int ptY; public uint mouseData;
            public uint flags; public uint time; public IntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MSG
        {
            public IntPtr hwnd; public uint message; public IntPtr wParam;
            public IntPtr lParam; public uint time; public int ptX; public int ptY;
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        public struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX;
            public int dwY;
            public int dwXSize;
            public int dwYSize;
            public int dwXCountChars;
            public int dwYCountChars;
            public int dwFillAttribute;
            public int dwFlags;
            public short wShowWindow;
            public short cbReserved2;
            public IntPtr lpReserved2;
            public IntPtr hStdInput;
            public IntPtr hStdOutput;
            public IntPtr hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct PROCESS_INFORMATION
        {
            public IntPtr hProcess;
            public IntPtr hThread;
            public uint dwProcessId;
            public uint dwThreadId;
        }

        public delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll")]
        public static extern void SetLastError(uint dwErrCode);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

        [DllImport("user32.dll")]
        public static extern int GetSystemMetrics(int nIndex);

        [DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll")]
        public static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetThreadDesktop(IntPtr hDesktop);

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT { public int X; public int Y; }

        public const uint WM_NCHITTEST = 0x0084;
        public const uint WM_SYSCOMMAND = 0x0112;
        public const uint WM_CLOSE = 0x0010;
        public const int SC_MINIMIZE = 0xF020;
        public const int SC_MAXIMIZE = 0xF030;
        public const int SC_RESTORE = 0xF120;
        public const uint GA_ROOT = 2;
        public const uint SMTO_ABORTIFHUNG = 0x0002;
        public const int HTCAPTION = 2;
        public const int HTSYSMENU = 3;
        public const int HTMINBUTTON = 8;
        public const int HTMAXBUTTON = 9;
        public const int HTLEFT = 10;
        public const int HTBOTTOMRIGHT = 17;
        public const int HTCLOSE = 20;

        [DllImport("user32.dll")]
        public static extern bool GetCursorPos(out POINT lpPoint);

        [DllImport("user32.dll")]
        public static extern IntPtr WindowFromPoint(POINT point);

        [DllImport("user32.dll")]
        public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);

        [DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern IntPtr SendMessageTimeout(
            IntPtr hWnd,
            uint Msg,
            IntPtr wParam,
            IntPtr lParam,
            uint fuFlags,
            uint uTimeout,
            out IntPtr lpdwResult
        );

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        public static extern bool IsZoomed(IntPtr hWnd);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool CloseDesktop(IntPtr hDesktop);

        [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool GetUserObjectInformationW(
            IntPtr hObj,
            int nIndex,
            byte[] pvInfo,
            int nLength,
            out int lpnLengthNeeded
        );

        [DllImport("kernel32.dll")]
        public static extern uint WTSGetActiveConsoleSessionId();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr hObject);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool GetNamedPipeClientProcessId(IntPtr Pipe, out uint ClientProcessId);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool DuplicateTokenEx(
            IntPtr hExistingToken,
            uint dwDesiredAccess,
            IntPtr lpTokenAttributes,
            int ImpersonationLevel,
            int TokenType,
            out IntPtr phNewToken
        );

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool SetTokenInformation(
            IntPtr TokenHandle,
            int TokenInformationClass,
            ref uint TokenInformation,
            int TokenInformationLength
        );

        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool CreateProcessAsUserW(
            IntPtr hToken,
            string lpApplicationName,
            string lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation
        );

        [DllImport("sas.dll", SetLastError = true)]
        public static extern void SendSAS(bool asUser);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

        [DllImport("user32.dll")]
        public static extern uint MapVirtualKey(uint uCode, uint uMapType);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, uint dwProcessId);

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);

        [DllImport("user32.dll", SetLastError = true)]
        public static extern bool SystemParametersInfo(uint uiAction, uint uiParam, ref ANIMATIONINFO pvParam, uint fWinIni);

        [DllImport("kernel32.dll")]
        public static extern uint GetCurrentThreadId();

        [DllImport("user32.dll")]
        public static extern bool PostThreadMessage(uint idThread, uint Msg, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct CURSORPOINT
        {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct CURSORINFO
        {
            public int cbSize;
            public int flags;
            public IntPtr hCursor;
            public CURSORPOINT ptScreenPos;
        }

        [DllImport("user32.dll")]
        public static extern bool GetCursorInfo(ref CURSORINFO pci);

        [DllImport("user32.dll")]
        public static extern IntPtr LoadCursor(IntPtr hInstance, int lpCursorName);
    }

    sealed class AirDeskSessionService : ServiceBase
    {
        private volatile bool _stopping = false;
        private Thread _supervisorThread;
        private Process _workerProcess;
        private uint _workerSessionId = 0xFFFFFFFF;
        private readonly object _procLock = new object();

        public AirDeskSessionService()
        {
            ServiceName = "AirDeskElevatedInput";
            CanStop = true;
            CanShutdown = true;
        }

        protected override void OnStart(string[] args)
        {
            _stopping = false;
            _supervisorThread = new Thread(SupervisorLoop);
            _supervisorThread.IsBackground = true;
            _supervisorThread.Start();
        }

        protected override void OnStop()
        {
            _stopping = true;
            KillWorker();
            if (_supervisorThread != null && _supervisorThread.IsAlive)
            {
                _supervisorThread.Join(2000);
            }
        }

        protected override void OnShutdown()
        {
            OnStop();
        }

        private void KillWorker()
        {
            lock (_procLock)
            {
                if (_workerProcess != null)
                {
                    try
                    {
                        if (!_workerProcess.HasExited) _workerProcess.Kill();
                    }
                    catch { }
                    try { _workerProcess.Dispose(); } catch { }
                    _workerProcess = null;
                    _workerSessionId = 0xFFFFFFFF;
                }
            }
        }

        private void LogServiceError(string msg)
        {
            try
            {
                string logPath = @"C:\ProgramData\AirDesk\service.log";
                string dir = Path.GetDirectoryName(logPath);
                if (!Directory.Exists(dir)) Directory.CreateDirectory(dir);
                if (File.Exists(logPath) && new FileInfo(logPath).Length > 131072)
                {
                    File.WriteAllText(logPath, "", Encoding.UTF8);
                }
                File.AppendAllText(logPath, DateTime.UtcNow.ToString("o") + " " + msg + Environment.NewLine, Encoding.UTF8);
            }
            catch { }
        }

        private void SupervisorLoop()
        {
            int errorBackoffMs = 1200;
            long lastLogTicks = 0;
            while (!_stopping)
            {
                try
                {
                    uint activeSession = NativeApi.WTSGetActiveConsoleSessionId();
                    bool needRestart = false;

                    lock (_procLock)
                    {
                        if (activeSession == 0xFFFFFFFF)
                        {
                            if (_workerProcess != null) KillWorker();
                        }
                        else if (_workerProcess == null || _workerProcess.HasExited || _workerSessionId != activeSession)
                        {
                            needRestart = true;
                        }
                    }

                    if (needRestart && activeSession != 0xFFFFFFFF)
                    {
                        KillWorker();
                        SpawnWorkerInSession(activeSession);
                    }
                    errorBackoffMs = 1200;
                }
                catch (Exception ex)
                {
                    long nowTicks = DateTime.UtcNow.Ticks;
                    if (nowTicks - lastLogTicks > TimeSpan.FromSeconds(30).Ticks)
                    {
                        lastLogTicks = nowTicks;
                        LogServiceError("SupervisorLoop error: " + ex.Message);
                    }
                    errorBackoffMs = Math.Min(5000, errorBackoffMs * 2);
                }
                Thread.Sleep(errorBackoffMs);
            }
        }

        private void SpawnWorkerInSession(uint sessionId)
        {
            IntPtr currentToken = IntPtr.Zero;
            IntPtr dupToken = IntPtr.Zero;
            try
            {
                if (!NativeApi.OpenProcessToken(Process.GetCurrentProcess().Handle, NativeApi.TOKEN_ALL_ACCESS, out currentToken))
                {
                    return;
                }
                if (!NativeApi.DuplicateTokenEx(
                    currentToken,
                    NativeApi.TOKEN_ALL_ACCESS,
                    IntPtr.Zero,
                    NativeApi.SecurityImpersonation,
                    NativeApi.TokenPrimary,
                    out dupToken))
                {
                    return;
                }
                uint sid = sessionId;
                if (!NativeApi.SetTokenInformation(dupToken, NativeApi.TokenSessionId, ref sid, sizeof(uint)))
                {
                    return;
                }

                string exePath = Process.GetCurrentProcess().MainModule.FileName;
                string cmdLine = "\"" + exePath + "\" --worker";

                NativeApi.STARTUPINFO si = new NativeApi.STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(NativeApi.STARTUPINFO));
                si.lpDesktop = "winsta0\\default";

                NativeApi.PROCESS_INFORMATION pi;
                bool ok = NativeApi.CreateProcessAsUserW(
                    dupToken,
                    exePath,
                    cmdLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    false,
                    NativeApi.CREATE_NO_WINDOW | NativeApi.CREATE_UNICODE_ENVIRONMENT,
                    IntPtr.Zero,
                    Path.GetDirectoryName(exePath),
                    ref si,
                    out pi);

                if (ok)
                {
                    NativeApi.CloseHandle(pi.hThread);
                    NativeApi.CloseHandle(pi.hProcess);
                    lock (_procLock)
                    {
                        try
                        {
                            _workerProcess = Process.GetProcessById((int)pi.dwProcessId);
                            _workerSessionId = sessionId;
                        }
                        catch
                        {
                            _workerProcess = null;
                            _workerSessionId = 0xFFFFFFFF;
                        }
                    }
                }
            }
            finally
            {
                if (dupToken != IntPtr.Zero) NativeApi.CloseHandle(dupToken);
                if (currentToken != IntPtr.Zero) NativeApi.CloseHandle(currentToken);
            }
        }
    }

    static class ElevatedInputWorker
    {
        private const string PipeName = "AirDeskElevatedInput";
        private const string SecretFilePath = @"C:\ProgramData\AirDesk\pipe.secret";

        private static readonly object _monitorLock = new object();
        private static bool _sessionActive = false;
        private static NativeApi.LowLevelMouseProc _mouseProc;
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
        private static readonly Dictionary<ushort, bool> _activeKeys = new Dictionary<ushort, bool>();
        private static bool _leftDown = false;
        private static bool _rightDown = false;
        private static bool _middleDown = false;
        private static bool _x1Down = false;
        private static bool _x2Down = false;
        private static bool _winAnimSuppressed = false;
        private static int _savedMinAnimate = 0;

        private static void SetWindowAnimationSuppressed(bool suppress)
        {
            try
            {
                if (suppress)
                {
                    if (_winAnimSuppressed) return;
                    NativeApi.ANIMATIONINFO ai = new NativeApi.ANIMATIONINFO
                    {
                        cbSize = (uint)Marshal.SizeOf(typeof(NativeApi.ANIMATIONINFO)),
                        iMinAnimate = 0
                    };
                    if (NativeApi.SystemParametersInfo(NativeApi.SPI_GETANIMATION, ai.cbSize, ref ai, 0))
                    {
                        _savedMinAnimate = ai.iMinAnimate;
                        _winAnimSuppressed = true;
                        if (ai.iMinAnimate != 0)
                        {
                            ai.iMinAnimate = 0;
                            NativeApi.SystemParametersInfo(NativeApi.SPI_SETANIMATION, ai.cbSize, ref ai, 0);
                        }
                    }
                }
                else
                {
                    if (!_winAnimSuppressed) return;
                    _winAnimSuppressed = false;
                    if (_savedMinAnimate != 0)
                    {
                        NativeApi.ANIMATIONINFO ai = new NativeApi.ANIMATIONINFO
                        {
                            cbSize = (uint)Marshal.SizeOf(typeof(NativeApi.ANIMATIONINFO)),
                            iMinAnimate = _savedMinAnimate
                        };
                        NativeApi.SystemParametersInfo(NativeApi.SPI_SETANIMATION, ai.cbSize, ref ai, 0);
                        _savedMinAnimate = 0;
                    }
                }
            }
            catch { }
        }

        private static IntPtr _currentDesktopHandle = IntPtr.Zero;
        private static string _currentDesktopName = "";
        private static volatile bool _reportedSecureDesktop = false;
        private static string _reportedSecureDesktopName = "Default";

        private static readonly object _pipeWriteLock = new object();
        private static StreamWriter _activeWriter = null;

        private static string ReadLineBounded(TextReader reader, int maxChars = 32768)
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
                    throw new InvalidDataException("Pipe input line exceeded maximum allowed length");
                }
            }
            return sb.Length > 0 ? sb.ToString() : null;
        }

        private static string LoadPipeSecret()
        {
            try
            {
                if (File.Exists(SecretFilePath))
                {
                    return File.ReadAllText(SecretFilePath, Encoding.UTF8).Trim();
                }
            }
            catch { }
            return "";
        }

        private static bool FixedTimeEquals(string a, string b)
        {
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return false;
            byte[] ba = Encoding.UTF8.GetBytes(a);
            byte[] bb = Encoding.UTF8.GetBytes(b);
            int diff = ba.Length ^ bb.Length;
            int minLen = Math.Min(ba.Length, bb.Length);
            for (int i = 0; i < minLen; i++)
            {
                diff |= ba[i] ^ bb[i];
            }
            return diff == 0;
        }

        private static string GetProcessImagePath(uint pid, Process fallbackProc)
        {
            IntPtr hProc = NativeApi.OpenProcess(NativeApi.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
            if (hProc != IntPtr.Zero)
            {
                try
                {
                    StringBuilder sb = new StringBuilder(1024);
                    uint size = (uint)sb.Capacity;
                    if (NativeApi.QueryFullProcessImageNameW(hProc, 0, sb, ref size) && size > 0)
                    {
                        return sb.ToString();
                    }
                }
                finally
                {
                    NativeApi.CloseHandle(hProc);
                }
            }
            try
            {
                return fallbackProc != null && fallbackProc.MainModule != null ? fallbackProc.MainModule.FileName : "";
            }
            catch
            {
                return "";
            }
        }

        private static string TryLoadConfiguredHostDir()
        {
            string[] candidates = new string[]
            {
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "host-dir.txt"),
                @"C:\ProgramData\AirDesk\host-dir.txt"
            };
            foreach (string p in candidates)
            {
                try
                {
                    if (!File.Exists(p)) continue;
                    string raw = File.ReadAllText(p, Encoding.UTF8).Trim();
                    if (!string.IsNullOrEmpty(raw) && Path.IsPathRooted(raw))
                    {
                        return Path.GetFullPath(raw).TrimEnd('\\').ToLowerInvariant();
                    }
                }
                catch { }
            }
            return "";
        }

        private static bool IsPathUnderDirectory(string fullFilePath, string fullDirPath)
        {
            if (string.IsNullOrEmpty(fullFilePath) || string.IsNullOrEmpty(fullDirPath)) return false;
            string normFile = fullFilePath.TrimEnd('\\').ToLowerInvariant();
            string normDir = fullDirPath.TrimEnd('\\').ToLowerInvariant();
            return normFile.StartsWith(normDir + "\\");
        }

        private static bool IsAllowedHostBinary(string exePath)
        {
            if (string.IsNullOrEmpty(exePath)) return false;
            if (exePath.StartsWith("\\\\") || !Path.IsPathRooted(exePath)) return false;
            string fullPath;
            try
            {
                fullPath = Path.GetFullPath(exePath);
            }
            catch
            {
                return false;
            }
            string lowerPath = fullPath.ToLowerInvariant();
            // Reject staging / temp / public download locations to prevent binary-name spoofing (B6-5).
            if (lowerPath.Contains("\\appdata\\local\\temp\\") ||
                lowerPath.Contains("\\windows\\temp\\") ||
                lowerPath.Contains("\\users\\public\\") ||
                lowerPath.Contains("\\downloads\\"))
            {
                return false;
            }

            string fileName = Path.GetFileName(lowerPath);
            bool nameAllowed =
                fileName == "airdesk host.exe" ||
                fileName == "airdesk.exe" ||
                (fileName.StartsWith("airdesk") && fileName.EndsWith(".exe")) ||
                (fileName == "electron.exe" && lowerPath.Contains("airdesk"));
            if (!nameAllowed) return false;

            string configuredDir = TryLoadConfiguredHostDir();
            if (!string.IsNullOrEmpty(configuredDir))
            {
                if (IsPathUnderDirectory(fullPath, configuredDir)) return true;
            }

            string programFiles = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string programFilesX86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (!string.IsNullOrEmpty(programFiles) && IsPathUnderDirectory(fullPath, programFiles)) return true;
            if (!string.IsNullOrEmpty(programFilesX86) && IsPathUnderDirectory(fullPath, programFilesX86)) return true;
            if (!string.IsNullOrEmpty(localAppData) && IsPathUnderDirectory(fullPath, Path.Combine(localAppData, "Programs"))) return true;
            if (IsPathUnderDirectory(fullPath, @"C:\ProgramData\AirDesk")) return true;
            if (lowerPath.Contains("\\airdesk-desktop-host\\") || lowerPath.Contains("\\airdesk\\")) return true;
            return false;
        }

        private static bool VerifyPipeClientSession(NamedPipeServerStream pipe)
        {
            try
            {
                uint clientPid = 0;
                if (!NativeApi.GetNamedPipeClientProcessId(pipe.SafePipeHandle.DangerousGetHandle(), out clientPid) || clientPid == 0)
                {
                    return false;
                }
                using (Process proc = Process.GetProcessById((int)clientPid))
                {
                    uint activeSession = NativeApi.WTSGetActiveConsoleSessionId();
                    if (activeSession == 0xFFFFFFFF || (uint)proc.SessionId != activeSession)
                    {
                        return false;
                    }
                    string exePath = GetProcessImagePath(clientPid, proc);
                    return IsAllowedHostBinary(exePath);
                }
            }
            catch
            {
                return false;
            }
        }

        public static void Run()
        {
            try
            {
                if (!NativeApi.SetProcessDpiAwarenessContext(NativeApi.DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2))
                {
                    NativeApi.SetProcessDPIAware();
                }
            }
            catch
            {
                try { NativeApi.SetProcessDPIAware(); } catch { }
            }

            JavaScriptSerializer serializer = new JavaScriptSerializer { MaxJsonLength = 2000000 };

            while (true)
            {
                NamedPipeServerStream server = null;
                try
                {
                    PipeSecurity ps = new PipeSecurity();
                    ps.AddAccessRule(new PipeAccessRule(
                        new SecurityIdentifier(WellKnownSidType.LocalSystemSid, null),
                        PipeAccessRights.FullControl,
                        AccessControlType.Allow));
                    ps.AddAccessRule(new PipeAccessRule(
                        new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null),
                        PipeAccessRights.FullControl,
                        AccessControlType.Allow));
                    SecurityIdentifier ownerSid = TryLoadConfiguredOwnerSid();
                    if (ownerSid != null)
                    {
                        ps.AddAccessRule(new PipeAccessRule(
                            ownerSid,
                            PipeAccessRights.ReadWrite,
                            AccessControlType.Allow));
                    }
                    else
                    {
                        // Preserve compatibility for legacy installations without owner.sid
                        ps.AddAccessRule(new PipeAccessRule(
                            new SecurityIdentifier(WellKnownSidType.AuthenticatedUserSid, null),
                            PipeAccessRights.ReadWrite,
                            AccessControlType.Allow));
                    }
                    ps.AddAccessRule(new PipeAccessRule(
                        new SecurityIdentifier(WellKnownSidType.NetworkSid, null),
                        PipeAccessRights.FullControl,
                        AccessControlType.Deny));

                    server = new NamedPipeServerStream(
                        PipeName,
                        PipeDirection.InOut,
                        1,
                        PipeTransmissionMode.Byte,
                        PipeOptions.Asynchronous | NativeApi.PipeOptionFirstInstance,
                        4096,
                        4096,
                        ps);

                    server.WaitForConnection();

                    if (!VerifyPipeClientSession(server))
                    {
                        continue;
                    }

                    string expectedSecret = LoadPipeSecret();
                    if (string.IsNullOrEmpty(expectedSecret) || expectedSecret.Length < 16)
                    {
                        // Fail-Closed: never allow unauthenticated connections when pipe.secret is missing/empty
                        continue;
                    }

                    using (StreamReader reader = new StreamReader(server, Encoding.UTF8, false, 4096, true))
                    using (StreamWriter writer = new StreamWriter(server, new UTF8Encoding(false), 4096, true))
                    {
                        writer.AutoFlush = true;

                        string authLine = null;
                        using (System.Threading.Timer authTimer = new System.Threading.Timer(_ =>
                        {
                            try { server.Close(); } catch { }
                        }, null, 3000, Timeout.Infinite))
                        {
                            authLine = ReadLineBounded(reader, 2048);
                            authTimer.Change(Timeout.Infinite, Timeout.Infinite);
                        }
                        if (string.IsNullOrWhiteSpace(authLine)) continue;
                        Dictionary<string, object> authObj = serializer.Deserialize<Dictionary<string, object>>(authLine);
                        if (authObj == null || GetStr(authObj, "t") != "auth" || !FixedTimeEquals(GetStr(authObj, "secret"), expectedSecret))
                        {
                            continue;
                        }

                        lock (_pipeWriteLock)
                        {
                            _activeWriter = writer;
                        }

                        EnsureCurrentInputDesktop(true);
                        EmitPipeEvent("{\"event\":\"elevated_ready\",\"compactProto\":true}");
                        if (_reportedSecureDesktop)
                        {
                            EmitPipeEvent("{\"event\":\"secure_desktop\",\"active\":true,\"desktop\":\"" + EscapeJson(_reportedSecureDesktopName) + "\"}");
                        }

                        string line;
                        while ((line = ReadLineBounded(reader, 32768)) != null)
                        {
                            if (string.IsNullOrWhiteSpace(line)) continue;
                            EnsureCurrentInputDesktop(false);
                            HandleCommandLine(serializer, line);
                        }
                    }
                }
                catch
                {
                    // Re-listen cleanly on pipe disconnect or transient error
                }
                finally
                {
                    lock (_pipeWriteLock)
                    {
                        _activeWriter = null;
                    }
                    SetSessionActive(false);
                    _reportedSecureDesktop = false;
                    _reportedSecureDesktopName = "Default";
                    SetWindowAnimationSuppressed(false);
                    ReleaseAllKeysAndMouse();
                    if (server != null)
                    {
                        try { server.Dispose(); } catch { }
                    }
                }
                Thread.Sleep(150);
            }
        }

        private static void EmitPipeEvent(string jsonLine)
        {
            lock (_pipeWriteLock)
            {
                if (_activeWriter == null) return;
                try
                {
                    _activeWriter.WriteLine(jsonLine);
                }
                catch
                {
                    _activeWriter = null;
                }
            }
        }

        private static string GetDesktopName(IntPtr hDesk)
        {
            if (hDesk == IntPtr.Zero) return "";
            int needed = 0;
            NativeApi.GetUserObjectInformationW(hDesk, NativeApi.UOI_NAME, null, 0, out needed);
            if (needed <= 0) return "";
            byte[] buf = new byte[needed];
            if (!NativeApi.GetUserObjectInformationW(hDesk, NativeApi.UOI_NAME, buf, needed, out needed))
            {
                return "";
            }
            return Encoding.Unicode.GetString(buf).TrimEnd('\0');
        }

        private static long _lastDesktopCheckMs = 0;

        private static void EnsureCurrentInputDesktop(bool forceNotify)
        {
            long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            if (!forceNotify && _currentDesktopHandle != IntPtr.Zero && now - _lastDesktopCheckMs < 250)
            {
                return;
            }
            _lastDesktopCheckMs = now;
            IntPtr hDesk = NativeApi.OpenInputDesktop(0, false, NativeApi.DESKTOP_ALL_ACCESS);
            if (hDesk == IntPtr.Zero) return;
            string name = GetDesktopName(hDesk);
            if (!string.IsNullOrEmpty(name) && (forceNotify || !string.Equals(name, _currentDesktopName, StringComparison.OrdinalIgnoreCase)))
            {
                if (NativeApi.SetThreadDesktop(hDesk))
                {
                    if (_currentDesktopHandle != IntPtr.Zero && _currentDesktopHandle != hDesk)
                    {
                        NativeApi.CloseDesktop(_currentDesktopHandle);
                    }
                    _currentDesktopHandle = hDesk;
                    _currentDesktopName = name;
                    EmitPipeEvent("{\"event\":\"desktop_changed\",\"desktop\":\"" + EscapeJson(name) + "\"}");
                    return;
                }
                else
                {
                    int err = Marshal.GetLastWin32Error();
                    EmitPipeEvent("{\"event\":\"desktop_switch_failed\",\"desktop\":\"" + EscapeJson(name) + "\",\"lastError\":" + err + "}");
                }
            }
            NativeApi.CloseDesktop(hDesk);
        }

        private static string EscapeJson(string s)
        {
            if (string.IsNullOrEmpty(s)) return "";
            return s.Replace("\\", "\\\\").Replace("\"", "\\\"");
        }

        private static bool? SampleSecureDesktop(out string sampleName)
        {
            bool? sampleSecure = null;
            sampleName = "";
            IntPtr hDesk = NativeApi.OpenInputDesktop(0, false, NativeApi.DESKTOP_READOBJECTS);
            if (hDesk == IntPtr.Zero)
            {
                if (Marshal.GetLastWin32Error() == 5)
                {
                    sampleSecure = true;
                    sampleName = "Winlogon";
                }
            }
            else
            {
                try
                {
                    sampleName = GetDesktopName(hDesk);
                    if (!string.IsNullOrEmpty(sampleName))
                    {
                        sampleSecure = !string.Equals(sampleName, "Default", StringComparison.OrdinalIgnoreCase);
                    }
                }
                finally
                {
                    NativeApi.CloseDesktop(hDesk);
                }
            }
            return sampleSecure;
        }

        private static void StartSecureDesktopMonitor()
        {
            _secureDesktopStopping = false;
            Thread monitorThread = new Thread(() =>
            {
                string initName;
                bool? initSecure = SampleSecureDesktop(out initName);
                if (initSecure.HasValue)
                {
                    _reportedSecureDesktop = initSecure.Value;
                    _reportedSecureDesktopName = string.IsNullOrEmpty(initName) ? (_reportedSecureDesktop ? "Winlogon" : "Default") : initName;
                    EmitPipeEvent(
                        "{\"event\":\"secure_desktop\",\"active\":" +
                        (_reportedSecureDesktop ? "true" : "false") +
                        ",\"desktop\":\"" +
                        EscapeJson(_reportedSecureDesktopName) +
                        "\"}"
                    );
                }

                bool? pendingSecure = null;
                int pendingCount = 0;
                Dictionary<IntPtr, string> stdCursorMap = new Dictionary<IntPtr, string>();
                try
                {
                    int[] ids = new int[] { 32512, 32513, 32514, 32515, 32642, 32643, 32644, 32645, 32646, 32648, 32649, 32650 };
                    string[] names = new string[] { "default", "text", "wait", "crosshair", "nwse-resize", "nesw-resize", "ew-resize", "ns-resize", "move", "not-allowed", "pointer", "progress" };
                    for (int i = 0; i < ids.Length; i++)
                    {
                        IntPtr h = NativeApi.LoadCursor(IntPtr.Zero, ids[i]);
                        if (h != IntPtr.Zero && !stdCursorMap.ContainsKey(h)) stdCursorMap[h] = names[i];
                    }
                }
                catch { }
                string lastCursorShape = "";
                int tickCount = 0;
                while (!_secureDesktopStopping)
                {
                    if (_secureDesktopStopEvent.WaitOne(80) || _secureDesktopStopping) break;
                    try
                    {
                        NativeApi.CURSORINFO ci = new NativeApi.CURSORINFO();
                        ci.cbSize = Marshal.SizeOf(typeof(NativeApi.CURSORINFO));
                        string curShape = "default";
                        if (NativeApi.GetCursorInfo(ref ci))
                        {
                            if ((ci.flags & 0x00000001) == 0 || ci.hCursor == IntPtr.Zero) curShape = "none";
                            else
                            {
                                string mapped;
                                if (stdCursorMap.TryGetValue(ci.hCursor, out mapped)) curShape = mapped;
                            }
                        }
                        if (curShape != lastCursorShape)
                        {
                            lastCursorShape = curShape;
                            EmitPipeEvent("{\"event\":\"cursor_shape\",\"shape\":\"" + curShape + "\"}");
                        }
                    }
                    catch { }
                    tickCount++;
                    if (tickCount < 5) continue;
                    tickCount = 0;
                    string sampleName;
                    bool? sampleSecure = SampleSecureDesktop(out sampleName);

                    if (!sampleSecure.HasValue) continue;
                    bool nowSecure = sampleSecure.Value;
                    if (nowSecure == _reportedSecureDesktop)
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
                        _reportedSecureDesktop = nowSecure;
                        _reportedSecureDesktopName = string.IsNullOrEmpty(sampleName) ? (nowSecure ? "Winlogon" : "Default") : sampleName;
                        pendingSecure = null;
                        pendingCount = 0;
                        EmitPipeEvent(
                            "{\"event\":\"secure_desktop\",\"active\":" +
                            (_reportedSecureDesktop ? "true" : "false") +
                            ",\"desktop\":\"" +
                            EscapeJson(_reportedSecureDesktopName) +
                            "\"}"
                        );
                    }
                }
            });
            monitorThread.IsBackground = true;
            _secureDesktopThread = monitorThread;
            monitorThread.Start();
        }

        private static void StopSecureDesktopMonitor()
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

        private static bool TryParseTwoDoubles(string line, out double a, out double b)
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

        private static bool TryHandleCompactCommand(string line)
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
                int vx = NativeApi.GetSystemMetrics(NativeApi.SM_XVIRTUALSCREEN);
                int vy = NativeApi.GetSystemMetrics(NativeApi.SM_YVIRTUALSCREEN);
                int vw = Math.Max(1, NativeApi.GetSystemMetrics(NativeApi.SM_CXVIRTUALSCREEN));
                int vh = Math.Max(1, NativeApi.GetSystemMetrics(NativeApi.SM_CYVIRTUALSCREEN));
                int normX = (int)Math.Round(((px - vx) * 65535.0) / Math.Max(1, vw - 1));
                int normY = (int)Math.Round(((py - vy) * 65535.0) / Math.Max(1, vh - 1));
                normX = Math.Max(0, Math.Min(65535, normX));
                normY = Math.Max(0, Math.Min(65535, normY));
                SendMouse(normX, normY, NativeApi.MOUSEEVENTF_MOVE | NativeApi.MOUSEEVENTF_ABSOLUTE | NativeApi.MOUSEEVENTF_VIRTUALDESK);
                return true;
            }
            if (cmd == 'W')
            {
                double dx, dy;
                if (!TryParseTwoDoubles(line, out dx, out dy)) return false;
                int wheel = (int)Math.Round(-dy * 120.0);
                if (wheel != 0) SendMouse(0, 0, NativeApi.MOUSEEVENTF_WHEEL, unchecked((uint)wheel));
                int hwheel = (int)Math.Round(dx * 120.0);
                if (hwheel != 0) SendMouse(0, 0, NativeApi.MOUSEEVENTF_HWHEEL, unchecked((uint)hwheel));
                return true;
            }
            return false;
        }

        private static void HandleCommandLine(JavaScriptSerializer serializer, string line)
        {
            try
            {
                if (line.Length >= 2 && line[0] != '{' && TryHandleCompactCommand(line))
                {
                    return;
                }
                Dictionary<string, object> obj = serializer.Deserialize<Dictionary<string, object>>(line);
                if (obj == null) return;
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
                        int vx = NativeApi.GetSystemMetrics(NativeApi.SM_XVIRTUALSCREEN);
                        int vy = NativeApi.GetSystemMetrics(NativeApi.SM_YVIRTUALSCREEN);
                        int vw = Math.Max(1, NativeApi.GetSystemMetrics(NativeApi.SM_CXVIRTUALSCREEN));
                        int vh = Math.Max(1, NativeApi.GetSystemMetrics(NativeApi.SM_CYVIRTUALSCREEN));
                        int normX = (int)Math.Round(((px - vx) * 65535.0) / Math.Max(1, vw - 1));
                        int normY = (int)Math.Round(((py - vy) * 65535.0) / Math.Max(1, vh - 1));
                        normX = Math.Max(0, Math.Min(65535, normX));
                        normY = Math.Max(0, Math.Min(65535, normY));
                        SendMouse(normX, normY, NativeApi.MOUSEEVENTF_MOVE | NativeApi.MOUSEEVENTF_ABSOLUTE | NativeApi.MOUSEEVENTF_VIRTUALDESK);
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
                            return;
                        }
                        _leftDown = down;
                        SendMouse(0, 0, down ? NativeApi.MOUSEEVENTF_LEFTDOWN : NativeApi.MOUSEEVENTF_LEFTUP);
                    }
                    else if (btn == "right")
                    {
                        _rightDown = down;
                        SendMouse(0, 0, down ? NativeApi.MOUSEEVENTF_RIGHTDOWN : NativeApi.MOUSEEVENTF_RIGHTUP);
                    }
                    else if (btn == "middle")
                    {
                        _middleDown = down;
                        SendMouse(0, 0, down ? NativeApi.MOUSEEVENTF_MIDDLEDOWN : NativeApi.MOUSEEVENTF_MIDDLEUP);
                    }
                    else if (btn == "x1")
                    {
                        _x1Down = down;
                        SendMouse(0, 0, down ? NativeApi.MOUSEEVENTF_XDOWN : NativeApi.MOUSEEVENTF_XUP, NativeApi.XBUTTON1);
                    }
                    else if (btn == "x2")
                    {
                        _x2Down = down;
                        SendMouse(0, 0, down ? NativeApi.MOUSEEVENTF_XDOWN : NativeApi.MOUSEEVENTF_XUP, NativeApi.XBUTTON2);
                    }
                }
                else if (t == "m:whl")
                {
                    double dx, dy;
                    if (TryGetDouble(obj, "dy", out dy))
                    {
                        int wheel = (int)Math.Round(-dy * 120.0);
                        if (wheel != 0) SendMouse(0, 0, NativeApi.MOUSEEVENTF_WHEEL, unchecked((uint)wheel));
                    }
                    if (TryGetDouble(obj, "dx", out dx))
                    {
                        int hwheel = (int)Math.Round(dx * 120.0);
                        if (hwheel != 0) SendMouse(0, 0, NativeApi.MOUSEEVENTF_HWHEEL, unchecked((uint)hwheel));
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
                else if (t == "sys:sas")
                {
                    try { NativeApi.SendSAS(false); } catch { }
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
            }
            catch
            {
                // Never crash worker loop on malformed line
            }
        }

        private static uint _hostPid = 0;
        private static bool _swallowedOwnNcLeftDown = false;

        private static bool TryHandleOwnHostNonClientLeftClick(bool down)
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
                NativeApi.POINT pt;
                if (!NativeApi.GetCursorPos(out pt)) return false;
                IntPtr hwnd = NativeApi.WindowFromPoint(pt);
                if (hwnd == IntPtr.Zero) return false;
                IntPtr root = NativeApi.GetAncestor(hwnd, NativeApi.GA_ROOT);
                if (root == IntPtr.Zero) root = hwnd;
                uint winPid = 0;
                NativeApi.GetWindowThreadProcessId(root, out winPid);
                if (winPid != _hostPid) return false;
                IntPtr lParam = (IntPtr)(((pt.Y & 0xFFFF) << 16) | (pt.X & 0xFFFF));
                IntPtr hitResult;
                if (NativeApi.SendMessageTimeout(root, NativeApi.WM_NCHITTEST, IntPtr.Zero, lParam, NativeApi.SMTO_ABORTIFHUNG, 50, out hitResult) == IntPtr.Zero)
                {
                    return false;
                }
                int ht = ResolveCaptionButtonHit(root, pt, hitResult.ToInt32());
                if (ht == NativeApi.HTMINBUTTON)
                {
                    NativeApi.PostMessage(root, NativeApi.WM_SYSCOMMAND, (IntPtr)NativeApi.SC_MINIMIZE, IntPtr.Zero);
                    _swallowedOwnNcLeftDown = true;
                    return true;
                }
                if (ht == NativeApi.HTMAXBUTTON)
                {
                    NativeApi.PostMessage(root, NativeApi.WM_SYSCOMMAND, (IntPtr)(NativeApi.IsZoomed(root) ? NativeApi.SC_RESTORE : NativeApi.SC_MAXIMIZE), IntPtr.Zero);
                    _swallowedOwnNcLeftDown = true;
                    return true;
                }
                if (ht == NativeApi.HTCLOSE)
                {
                    NativeApi.PostMessage(root, NativeApi.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
                    _swallowedOwnNcLeftDown = true;
                    return true;
                }
                if (ht == NativeApi.HTCAPTION || ht == NativeApi.HTSYSMENU || (ht >= NativeApi.HTLEFT && ht <= NativeApi.HTBOTTOMRIGHT))
                {
                    _swallowedOwnNcLeftDown = true;
                    return true;
                }
            }
            catch { }
            return false;
        }

        private static SecurityIdentifier TryLoadConfiguredOwnerSid()
        {
            string[] candidates = new string[]
            {
                Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "owner.sid"),
                @"C:\ProgramData\AirDesk\owner.sid"
            };
            foreach (string path in candidates)
            {
                try
                {
                    if (!File.Exists(path)) continue;
                    string raw = File.ReadAllText(path, Encoding.UTF8).Trim();
                    if (!string.IsNullOrEmpty(raw))
                    {
                        SecurityIdentifier sid = new SecurityIdentifier(raw);
                        if (sid.IsAccountSid()) return sid;
                    }
                }
                catch { }
            }
            return null;
        }

        private static bool PointInRect(NativeApi.RECT r, NativeApi.POINT pt)
        {
            return r.Right > r.Left && r.Bottom > r.Top &&
                   pt.X >= r.Left && pt.X < r.Right &&
                   pt.Y >= r.Top && pt.Y < r.Bottom;
        }

        // B4-8: Port WM_GETTITLEBARINFOEX rgrect resolution from win-input-helper.cs
        // so elevated title-bar clicks never miss Restore/Min/Close buttons on Win10/11 Electron frames.
        private static int ResolveCaptionButtonHit(IntPtr root, NativeApi.POINT pt, int fallbackHt)
        {
            IntPtr buf = IntPtr.Zero;
            try
            {
                int size = Marshal.SizeOf(typeof(NativeApi.TITLEBARINFOEX));
                NativeApi.TITLEBARINFOEX tb = new NativeApi.TITLEBARINFOEX();
                tb.cbSize = (uint)size;
                tb.rgstate = new uint[6];
                tb.rgrect = new NativeApi.RECT[6];
                buf = Marshal.AllocHGlobal(size);
                Marshal.StructureToPtr(tb, buf, false);
                IntPtr res;
                if (NativeApi.SendMessageTimeout(root, NativeApi.WM_GETTITLEBARINFOEX, IntPtr.Zero, buf, NativeApi.SMTO_ABORTIFHUNG, 50, out res) != IntPtr.Zero)
                {
                    tb = (NativeApi.TITLEBARINFOEX)Marshal.PtrToStructure(buf, typeof(NativeApi.TITLEBARINFOEX));
                    if (tb.rgrect != null && tb.rgrect.Length >= 6)
                    {
                        if (PointInRect(tb.rgrect[2], pt)) return NativeApi.HTMINBUTTON;
                        if (PointInRect(tb.rgrect[3], pt)) return NativeApi.HTMAXBUTTON;
                        if (PointInRect(tb.rgrect[5], pt)) return NativeApi.HTCLOSE;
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

        private static void ReleaseAllKeysAndMouse()
        {
            _swallowedOwnNcLeftDown = false;
            foreach (KeyValuePair<ushort, bool> kv in new List<KeyValuePair<ushort, bool>>(_activeKeys))
            {
                SendVirtualKey(kv.Key, kv.Value, true);
            }
            _activeKeys.Clear();

            ushort[] nonExtMods = { 0xA0, 0xA1, 0x10, 0xA2, 0x11, 0xA4, 0x12 };
            foreach (ushort vk in nonExtMods) SendVirtualKey(vk, false, true);
            ushort[] extMods = { 0xA3, 0xA5, 0x5B, 0x5C };
            foreach (ushort vk in extMods) SendVirtualKey(vk, true, true);

            if (_leftDown) { SendMouse(0, 0, NativeApi.MOUSEEVENTF_LEFTUP); _leftDown = false; }
            if (_rightDown) { SendMouse(0, 0, NativeApi.MOUSEEVENTF_RIGHTUP); _rightDown = false; }
            if (_middleDown) { SendMouse(0, 0, NativeApi.MOUSEEVENTF_MIDDLEUP); _middleDown = false; }
            if (_x1Down) { SendMouse(0, 0, NativeApi.MOUSEEVENTF_XUP, NativeApi.XBUTTON1); _x1Down = false; }
            if (_x2Down) { SendMouse(0, 0, NativeApi.MOUSEEVENTF_XUP, NativeApi.XBUTTON2); _x2Down = false; }
        }

        private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode >= 0 && wParam == (IntPtr)NativeApi.WM_MOUSEMOVE)
            {
                NativeApi.MSLLHOOKSTRUCT info = (NativeApi.MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(NativeApi.MSLLHOOKSTRUCT));
                bool isInjected = (info.flags & NativeApi.LLMHF_INJECTED) != 0 || info.dwExtraInfo == NativeApi.AIRDESK_MAGIC;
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
            return NativeApi.CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
        }

        private static void StartPhysicalMouseMonitor()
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
                        EmitPipeEvent("{\"event\":\"physical_mouse_override\"}");
                    }
                }
            });
            notifyThread.IsBackground = true;
            _notifyThread = notifyThread;
            notifyThread.Start();

            Thread hookThread = new Thread(() =>
            {
                _hookThreadId = NativeApi.GetCurrentThreadId();
                _mouseProc = HookCallback;
                _mouseHookHandle = NativeApi.SetWindowsHookEx(NativeApi.WH_MOUSE_LL, _mouseProc, IntPtr.Zero, 0);
                NativeApi.MSG msg;
                while (NativeApi.GetMessage(out msg, IntPtr.Zero, 0, 0)) { }
                IntPtr h = Interlocked.Exchange(ref _mouseHookHandle, IntPtr.Zero);
                if (h != IntPtr.Zero) NativeApi.UnhookWindowsHookEx(h);
            });
            hookThread.IsBackground = true;
            _hookThread = hookThread;
            hookThread.Start();
        }

        private static void StopPhysicalMouseMonitor()
        {
            _hookStopping = true;
            _physicalMouseSignal.Set();
            IntPtr h = Interlocked.Exchange(ref _mouseHookHandle, IntPtr.Zero);
            if (h != IntPtr.Zero)
            {
                try { NativeApi.UnhookWindowsHookEx(h); } catch { }
            }
            if (_hookThreadId != 0)
            {
                try { NativeApi.PostThreadMessage(_hookThreadId, NativeApi.WM_QUIT, IntPtr.Zero, IntPtr.Zero); } catch { }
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

        private static void SetSessionActive(bool active)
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
                    _reportedSecureDesktop = false;
                    _reportedSecureDesktopName = "Default";
                }
            }
        }

        private static long _sendInputFailCount = 0;
        private static long _lastSendErrorEmitMs = 0;

        private static void InvokeSendInput(NativeApi.INPUT[] inputs, string opTag = "unknown")
        {
            if (inputs == null || inputs.Length == 0) return;
            int cbSize = Marshal.SizeOf(typeof(NativeApi.INPUT));
            NativeApi.SetLastError(0);
            uint sent = NativeApi.SendInput((uint)inputs.Length, inputs, cbSize);
            if (sent < inputs.Length)
            {
                int err = Marshal.GetLastWin32Error();
                long failCount = Interlocked.Increment(ref _sendInputFailCount);
                long now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                long prevEmit = Interlocked.Read(ref _lastSendErrorEmitMs);
                if (now - prevEmit >= 2000 && Interlocked.CompareExchange(ref _lastSendErrorEmitMs, now, prevEmit) == prevEmit)
                {
                    EmitPipeEvent(
                        "{\"event\":\"send_input_error\",\"failedCount\":" + failCount +
                        ",\"lastError\":" + err +
                        ",\"sent\":" + sent +
                        ",\"expected\":" + inputs.Length +
                        ",\"op\":\"" + EscapeJson(opTag) + "\"" +
                        ",\"cbSize\":" + cbSize +
                        ",\"is64\":" + (IntPtr.Size == 8 ? "true" : "false") +
                        ",\"elevated\":true" +
                        ",\"desktop\":\"" + EscapeJson(_currentDesktopName) + "\"}"
                    );
                }
            }
        }

        private static void SendMouse(int dx, int dy, uint flags, uint mouseData = 0)
        {
            NativeApi.INPUT[] inputs = new NativeApi.INPUT[1];
            inputs[0].type = NativeApi.INPUT_MOUSE;
            inputs[0].u.mi = new NativeApi.MOUSEINPUT
            {
                dx = dx, dy = dy, mouseData = mouseData,
                dwFlags = flags, time = 0, dwExtraInfo = NativeApi.AIRDESK_MAGIC
            };
            string opTag = (flags & NativeApi.MOUSEEVENTF_ABSOLUTE) != 0 ? "m:abs"
                : ((flags & (NativeApi.MOUSEEVENTF_WHEEL | NativeApi.MOUSEEVENTF_HWHEEL)) != 0 ? "m:whl"
                : ((flags & NativeApi.MOUSEEVENTF_MOVE) != 0 ? "m:rel" : "m:btn"));
            InvokeSendInput(inputs, opTag);
        }

        private static void SendRelativeMouseSmooth(int totalDx, int totalDy)
        {
            if (totalDx == 0 && totalDy == 0) return;
            int maxAxis = Math.Max(Math.Abs(totalDx), Math.Abs(totalDy));
            const int maxStep = 4;
            int steps = maxAxis <= maxStep ? 1 : Math.Min(64, (maxAxis + maxStep - 1) / maxStep);
            if (steps <= 1)
            {
                SendMouse(totalDx, totalDy, NativeApi.MOUSEEVENTF_MOVE);
                return;
            }
            NativeApi.INPUT[] inputs = new NativeApi.INPUT[steps];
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
                inputs[i - 1].type = NativeApi.INPUT_MOUSE;
                inputs[i - 1].u.mi = new NativeApi.MOUSEINPUT
                {
                    dx = sx, dy = sy, mouseData = 0,
                    dwFlags = NativeApi.MOUSEEVENTF_MOVE, time = 0, dwExtraInfo = NativeApi.AIRDESK_MAGIC
                };
            }
            InvokeSendInput(inputs, "m:rel");
        }

        private static void SendVirtualKey(ushort vk, bool isExtended, bool keyUp)
        {
            uint flags = (isExtended ? NativeApi.KEYEVENTF_EXTENDEDKEY : 0u) | (keyUp ? NativeApi.KEYEVENTF_KEYUP : 0u);
            ushort scan = (ushort)(NativeApi.MapVirtualKey(vk, NativeApi.MAPVK_VK_TO_VSC) & 0xFF);
            NativeApi.INPUT[] inputs = new NativeApi.INPUT[1];
            inputs[0].type = NativeApi.INPUT_KEYBOARD;
            inputs[0].u.ki = new NativeApi.KEYBDINPUT
            {
                wVk = vk, wScan = scan, dwFlags = flags,
                time = 0, dwExtraInfo = NativeApi.AIRDESK_MAGIC
            };
            InvokeSendInput(inputs, keyUp ? "k:up" : "k:down");
        }

        private static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            List<NativeApi.INPUT> list = new List<NativeApi.INPUT>(text.Length * 2);
            foreach (char ch in text)
            {
                list.Add(new NativeApi.INPUT { type = NativeApi.INPUT_KEYBOARD, u = new NativeApi.InputUnion { ki = new NativeApi.KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = NativeApi.KEYEVENTF_UNICODE, dwExtraInfo = NativeApi.AIRDESK_MAGIC } } });
                list.Add(new NativeApi.INPUT { type = NativeApi.INPUT_KEYBOARD, u = new NativeApi.InputUnion { ki = new NativeApi.KEYBDINPUT { wVk = 0, wScan = ch, dwFlags = NativeApi.KEYEVENTF_UNICODE | NativeApi.KEYEVENTF_KEYUP, dwExtraInfo = NativeApi.AIRDESK_MAGIC } } });
            }
            InvokeSendInput(list.ToArray(), "text:unicode");
        }

        private static bool TryMapCodeToVk(string code, out ushort vk, out bool isExtended)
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

                case "ControlLeft": vk = 0xA2; return true;
                case "ControlRight": vk = 0xA3; isExtended = true; return true;
                case "AltLeft": vk = 0xA4; return true;
                case "AltRight": vk = 0xA5; isExtended = true; return true;
                case "ShiftLeft": vk = 0xA0; return true;
                case "ShiftRight": vk = 0xA1; return true;
                case "MetaLeft": vk = 0x5B; isExtended = true; return true;
                case "MetaRight": vk = 0x5C; isExtended = true; return true;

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

        private static string GetStr(Dictionary<string, object> obj, string key)
        {
            object val;
            return obj.TryGetValue(key, out val) && val != null ? Convert.ToString(val) : "";
        }

        private static bool TryGetDouble(Dictionary<string, object> obj, string key, out double result)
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
    }

    static class Program
    {
        static void Main(string[] args)
        {
            bool runWorker = false;
            if (args != null)
            {
                foreach (string a in args)
                {
                    if (string.Equals(a, "--worker", StringComparison.OrdinalIgnoreCase))
                    {
                        runWorker = true;
                        break;
                    }
                }
            }

            if (runWorker)
            {
                ElevatedInputWorker.Run();
                return;
            }

            ServiceBase.Run(new ServiceBase[] { new AirDeskSessionService() });
        }
    }
}
