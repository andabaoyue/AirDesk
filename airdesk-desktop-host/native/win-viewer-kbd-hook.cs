using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

namespace AirDeskViewerKbdHook
{
    internal static class Program
    {
        private const int WH_KEYBOARD_LL = 13;
        private const int WM_QUIT = 0x0012;
        private const int WM_KEYDOWN = 0x0100;
        private const int WM_KEYUP = 0x0101;
        private const int WM_SYSKEYDOWN = 0x0104;
        private const int WM_SYSKEYUP = 0x0105;
        private const uint PM_NOREMOVE = 0x0000;

        private const uint LLKHF_EXTENDED = 0x01;
        private const uint LLKHF_LOWER_IL_INJECTED = 0x02;
        private const uint LLKHF_INJECTED = 0x10;

        private const uint VK_TAB = 0x09;
        private const uint VK_RETURN = 0x0D;
        private const uint VK_ESCAPE = 0x1B;
        private const uint VK_SPACE = 0x20;
        private const uint VK_DELETE = 0x2E;
        private const uint VK_0 = 0x30;
        private const uint VK_9 = 0x39;
        private const uint VK_F = 0x46;
        private const uint VK_I = 0x49;
        private const uint VK_L = 0x4C;
        private const uint VK_R = 0x52;
        private const uint VK_T = 0x54;
        private const uint VK_W = 0x57;
        private const uint VK_LWIN = 0x5B;
        private const uint VK_RWIN = 0x5C;
        private const uint VK_F5 = 0x74;
        private const uint VK_F11 = 0x7A;
        private const uint VK_F12 = 0x7B;
        private const uint VK_LSHIFT = 0xA0;
        private const uint VK_RSHIFT = 0xA1;
        private const uint VK_LCONTROL = 0xA2;
        private const uint VK_RCONTROL = 0xA3;
        private const uint VK_LMENU = 0xA4;
        private const uint VK_RMENU = 0xA5;
        private const uint VK_OEM_PLUS = 0xBB;
        private const uint VK_OEM_MINUS = 0xBD;

        private delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        private struct KBDLLHOOKSTRUCT
        {
            public uint vkCode;
            public uint scanCode;
            public uint flags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSG
        {
            public IntPtr hwnd;
            public uint message;
            public UIntPtr wParam;
            public IntPtr lParam;
            public uint time;
            public POINT pt;
        }

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelKeyboardProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll", CharSet = CharSet.Auto, SetLastError = true)]
        private static extern IntPtr GetModuleHandle(string lpModuleName);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll")]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool PeekMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax, uint wRemoveMsg);

        [DllImport("user32.dll")]
        private static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);

        [DllImport("user32.dll")]
        private static extern bool TranslateMessage(ref MSG lpMsg);

        [DllImport("user32.dll")]
        private static extern IntPtr DispatchMessage(ref MSG lpMsg);

        [DllImport("user32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool PostThreadMessage(uint idThread, uint Msg, UIntPtr wParam, IntPtr lParam);

        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();

        // Keep delegate alive in static field so GC never collects it while hook is installed.
        private static readonly LowLevelKeyboardProc _hookProc = HookCallback;
        private static IntPtr _hookId = IntPtr.Zero;
        private static uint _hookThreadId = 0;

        private static volatile bool _enabled = false;
        private static long _targetHwndRaw = 0;
        private static volatile bool _clearRequested = false;
        private static volatile bool _stopping = false;

        // Hook-thread-only state (never touched from background threads; zero lock contention).
        private static readonly HashSet<ulong> _interceptedKeys = new HashSet<ulong>();
        private static readonly HashSet<ulong> _swallowedHotkeyKeys = new HashSet<ulong>();
        private static readonly HashSet<ulong> _physDown = new HashSet<ulong>();
        private static bool _interceptedGameEscape = false;
        private static bool _physCtrlL = false;
        private static bool _physCtrlR = false;
        private static bool _physAltL = false;
        private static bool _physAltR = false;
        private static bool _physShiftL = false;
        private static bool _physShiftR = false;
        private static bool _physWinL = false;
        private static bool _physWinR = false;

        private static readonly BlockingCollection<string> _outQueue = new BlockingCollection<string>(2048);

        private static void Enqueue(string json)
        {
            if (_stopping) return;
            try
            {
                _outQueue.TryAdd(json);
            }
            catch
            {
            }
        }

        private static void RequestQuit()
        {
            _enabled = false;
            _clearRequested = true;
            _stopping = true;
            uint tid = _hookThreadId;
            if (tid != 0)
            {
                try
                {
                    PostThreadMessage(tid, WM_QUIT, UIntPtr.Zero, IntPtr.Zero);
                }
                catch
                {
                }
            }
        }

        private static void ClearHookTrackingState()
        {
            if (_interceptedKeys.Count > 0) _interceptedKeys.Clear();
            if (_swallowedHotkeyKeys.Count > 0) _swallowedHotkeyKeys.Clear();
            if (_physDown.Count > 0) _physDown.Clear();
            _interceptedGameEscape = false;
            _physCtrlL = false;
            _physCtrlR = false;
            _physAltL = false;
            _physAltR = false;
            _physShiftL = false;
            _physShiftR = false;
            _physWinL = false;
            _physWinR = false;
        }

        private static bool IsModifierIntercepted(uint vk)
        {
            return _interceptedKeys.Contains((ulong)vk << 1) ||
                   _interceptedKeys.Contains(((ulong)vk << 1) | 1UL);
        }

        private static void SyncPhysicalModifier(uint vk, uint currentVk, ref bool field)
        {
            // Never clear a modifier that this hook intentionally swallowed: GetAsyncKeyState returns 0 for swallowed keys.
            if (field && vk != currentVk && !IsModifierIntercepted(vk) && (GetAsyncKeyState((int)vk) & 0x8000) == 0)
            {
                field = false;
            }
        }

        private static void ReconcilePhysicalModifiers(uint currentVk)
        {
            SyncPhysicalModifier(VK_LCONTROL, currentVk, ref _physCtrlL);
            SyncPhysicalModifier(VK_RCONTROL, currentVk, ref _physCtrlR);
            SyncPhysicalModifier(VK_LMENU, currentVk, ref _physAltL);
            SyncPhysicalModifier(VK_RMENU, currentVk, ref _physAltR);
            SyncPhysicalModifier(VK_LSHIFT, currentVk, ref _physShiftL);
            SyncPhysicalModifier(VK_RSHIFT, currentVk, ref _physShiftR);
            SyncPhysicalModifier(VK_LWIN, currentVk, ref _physWinL);
            SyncPhysicalModifier(VK_RWIN, currentVk, ref _physWinR);
        }

        private static void UpdatePhysicalModifier(uint vk, bool isDown)
        {
            switch (vk)
            {
                case VK_LCONTROL: _physCtrlL = isDown; break;
                case VK_RCONTROL: _physCtrlR = isDown; break;
                case VK_LMENU: _physAltL = isDown; break;
                case VK_RMENU: _physAltR = isDown; break;
                case VK_LSHIFT: _physShiftL = isDown; break;
                case VK_RSHIFT: _physShiftR = isDown; break;
                case VK_LWIN: _physWinL = isDown; break;
                case VK_RWIN: _physWinR = isDown; break;
            }
        }

        private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            if (nCode < 0)
            {
                return CallNextHookEx(_hookId, nCode, wParam, lParam);
            }

            KBDLLHOOKSTRUCT kb = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));

            // Rule 2a: Never touch injected keys.
            if ((kb.flags & (LLKHF_INJECTED | LLKHF_LOWER_IL_INJECTED)) != 0)
            {
                return CallNextHookEx(_hookId, nCode, wParam, lParam);
            }

            int msg = wParam.ToInt32();
            bool isDown = (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN);
            bool isUp = (msg == WM_KEYUP || msg == WM_SYSKEYUP);
            if (!isDown && !isUp)
            {
                return CallNextHookEx(_hookId, nCode, wParam, lParam);
            }

            if (_clearRequested)
            {
                _clearRequested = false;
                ClearHookTrackingState();
            }

            // Rule 2b: Strict enabled + foreground HWND gate.
            long targetRaw = Interlocked.Read(ref _targetHwndRaw);
            if (!_enabled || targetRaw == 0)
            {
                ClearHookTrackingState();
                return CallNextHookEx(_hookId, nCode, wParam, lParam);
            }

            IntPtr targetHwnd = new IntPtr(targetRaw);
            if (GetForegroundWindow() != targetHwnd)
            {
                ClearHookTrackingState();
                return CallNextHookEx(_hookId, nCode, wParam, lParam);
            }

            // Track physical modifiers only while hook is enabled and target window is foreground so Win+L/UAC never leaves stale flags.
            UpdatePhysicalModifier(kb.vkCode, isDown);

            bool isExtended = (kb.flags & LLKHF_EXTENDED) != 0;
            ulong keyId = ((ulong)kb.vkCode << 1) | (isExtended ? 1UL : 0UL);

            // Rule 4 (symmetric release): Any keyUp that was intercepted on keyDown MUST be swallowed and paired.
            if (isUp)
            {
                _physDown.Remove(keyId);
                if (_interceptedKeys.Remove(keyId))
                {
                    if (_swallowedHotkeyKeys.Remove(keyId))
                    {
                        return (IntPtr)1;
                    }
                    if (kb.vkCode == VK_ESCAPE && _interceptedGameEscape)
                    {
                        _interceptedGameEscape = false;
                        Enqueue("{\"event\":\"game_escape_up\"}");
                        return (IntPtr)1;
                    }
                    string upCode = VkToDomCode(kb.vkCode, isExtended);
                    if (upCode != null)
                    {
                        Enqueue("{\"event\":\"key\",\"type\":\"keyUp\",\"code\":\"" + upCode + "\",\"repeat\":false}");
                    }
                    return (IntPtr)1;
                }
                return CallNextHookEx(_hookId, nCode, wParam, lParam);
            }

            // keyDown path
            bool isRepeat = !_physDown.Add(keyId);
            // Reconcile cached physical modifiers against OS hardware state so Win+L / UAC / Ctrl+Alt+Del never sticks _physWinL etc.
            ReconcilePhysicalModifiers(kb.vkCode);
            bool ctrl = _physCtrlL || _physCtrlR;
            bool alt = _physAltL || _physAltR;
            bool shift = _physShiftL || _physShiftR;
            bool win = _physWinL || _physWinR;

            // Rule 3: Built-in escape / toggle hotkeys (guaranteed even when Alt is intercepted).
            if (ctrl && alt && shift && !win && kb.vkCode == VK_L)
            {
                _interceptedKeys.Add(keyId);
                _swallowedHotkeyKeys.Add(keyId);
                if (!isRepeat)
                {
                    Enqueue("{\"event\":\"hotkey_toggle_exclusive\"}");
                }
                return (IntPtr)1;
            }
            if (ctrl && alt && shift && !win && kb.vkCode == VK_F)
            {
                _interceptedKeys.Add(keyId);
                _swallowedHotkeyKeys.Add(keyId);
                if (!isRepeat)
                {
                    Enqueue("{\"event\":\"hotkey_emergency_exit\"}");
                }
                return (IntPtr)1;
            }

            // Unmodified Escape -> game_escape_down (short tap sends Escape, 3.333s hold exits exclusive mode).
            if (kb.vkCode == VK_ESCAPE && !ctrl && !alt && !shift && !win)
            {
                _interceptedKeys.Add(keyId);
                _interceptedGameEscape = true;
                Enqueue("{\"event\":\"game_escape_down\",\"repeat\":" + (isRepeat ? "true" : "false") + "}");
                return (IntPtr)1;
            }

            // Rule 3b: Always pass through local multi-display switch hotkeys (Ctrl+Alt+Shift+0..9).
            if (ctrl && alt && shift && !win && kb.vkCode >= VK_0 && kb.vkCode <= VK_9)
            {
                return CallNextHookEx(_hookId, nCode, wParam, lParam);
            }

            // Rule 4: Exclusive interception set.
            bool shouldIntercept =
                kb.vkCode == VK_LWIN ||
                kb.vkCode == VK_RWIN ||
                kb.vkCode == VK_LMENU ||
                kb.vkCode == VK_RMENU ||
                kb.vkCode == VK_F5 ||
                kb.vkCode == VK_F11 ||
                kb.vkCode == VK_F12 ||
                (alt && !(ctrl && kb.vkCode == VK_DELETE)) ||
                win ||
                (ctrl && (
                    kb.vkCode == VK_ESCAPE ||
                    kb.vkCode == VK_W ||
                    kb.vkCode == VK_R ||
                    kb.vkCode == VK_T ||
                    kb.vkCode == VK_TAB ||
                    kb.vkCode == VK_OEM_PLUS ||
                    kb.vkCode == VK_OEM_MINUS ||
                    kb.vkCode == VK_0 ||
                    (shift && kb.vkCode == VK_I)
                ));

            if (!shouldIntercept)
            {
                return CallNextHookEx(_hookId, nCode, wParam, lParam);
            }

            string code = VkToDomCode(kb.vkCode, isExtended);
            if (code == null)
            {
                return CallNextHookEx(_hookId, nCode, wParam, lParam);
            }

            _interceptedKeys.Add(keyId);
            Enqueue("{\"event\":\"key\",\"type\":\"keyDown\",\"code\":\"" + code + "\",\"repeat\":" + (isRepeat ? "true" : "false") + "}");
            return (IntPtr)1;
        }

        private static string VkToDomCode(uint vk, bool isExtended)
        {
            if (vk >= 0x41 && vk <= 0x5A)
            {
                return "Key" + ((char)vk).ToString();
            }
            if (vk >= 0x30 && vk <= 0x39)
            {
                return "Digit" + ((char)vk).ToString();
            }
            if (vk >= 0x70 && vk <= 0x7B)
            {
                return "F" + (vk - 0x70 + 1).ToString();
            }
            if (vk >= 0x60 && vk <= 0x69)
            {
                return "Numpad" + (vk - 0x60).ToString();
            }

            switch (vk)
            {
                case 0x08: return "Backspace";
                case 0x09: return "Tab";
                case 0x0D: return isExtended ? "NumpadEnter" : "Enter";
                case 0x13: return "Pause";
                case 0x14: return "CapsLock";
                case 0x1B: return "Escape";
                case 0x20: return "Space";
                case 0x21: return isExtended ? "PageUp" : "Numpad9";
                case 0x22: return isExtended ? "PageDown" : "Numpad3";
                case 0x23: return isExtended ? "End" : "Numpad1";
                case 0x24: return isExtended ? "Home" : "Numpad7";
                case 0x25: return isExtended ? "ArrowLeft" : "Numpad4";
                case 0x26: return isExtended ? "ArrowUp" : "Numpad8";
                case 0x27: return isExtended ? "ArrowRight" : "Numpad6";
                case 0x28: return isExtended ? "ArrowDown" : "Numpad2";
                case 0x2C: return "PrintScreen";
                case 0x2D: return isExtended ? "Insert" : "Numpad0";
                case 0x2E: return isExtended ? "Delete" : "NumpadDecimal";
                case 0x5B: return "MetaLeft";
                case 0x5C: return "MetaRight";
                case 0x5D: return "ContextMenu";
                case 0x6A: return "NumpadMultiply";
                case 0x6B: return "NumpadAdd";
                case 0x6D: return "NumpadSubtract";
                case 0x6E: return "NumpadDecimal";
                case 0x6F: return "NumpadDivide";
                case 0x90: return "NumLock";
                case 0x91: return "ScrollLock";
                case 0xA0: return "ShiftLeft";
                case 0xA1: return "ShiftRight";
                case 0xA2: return "ControlLeft";
                case 0xA3: return "ControlRight";
                case 0xA4: return "AltLeft";
                case 0xA5: return "AltRight";
                case 0xBA: return "Semicolon";
                case 0xBB: return "Equal";
                case 0xBC: return "Comma";
                case 0xBD: return "Minus";
                case 0xBE: return "Period";
                case 0xBF: return "Slash";
                case 0xC0: return "Backquote";
                case 0xDB: return "BracketLeft";
                case 0xDC: return "Backslash";
                case 0xDD: return "BracketRight";
                case 0xDE: return "Quote";
                default: return null;
            }
        }

        private static string ExtractJsonStringField(string line, string key)
        {
            string token = "\"" + key + "\"";
            int idx = line.IndexOf(token, StringComparison.Ordinal);
            if (idx < 0) return null;
            int colon = line.IndexOf(':', idx + token.Length);
            if (colon < 0) return null;
            int q1 = line.IndexOf('"', colon + 1);
            if (q1 < 0) return null;
            int q2 = line.IndexOf('"', q1 + 1);
            if (q2 < 0) return null;
            return line.Substring(q1 + 1, q2 - q1 - 1);
        }

        private static bool ExtractJsonBoolField(string line, string key)
        {
            string token = "\"" + key + "\"";
            int idx = line.IndexOf(token, StringComparison.Ordinal);
            if (idx < 0) return false;
            int colon = line.IndexOf(':', idx + token.Length);
            if (colon < 0) return false;
            int i = colon + 1;
            while (i < line.Length && (line[i] == ' ' || line[i] == '\t')) i++;
            return i + 4 <= line.Length && string.Compare(line, i, "true", 0, 4, StringComparison.Ordinal) == 0;
        }

        private static void StdinReaderLoop()
        {
            try
            {
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    if (line.Length == 0) continue;
                    string cmd = ExtractJsonStringField(line, "cmd");
                    if (cmd == "stop")
                    {
                        RequestQuit();
                        return;
                    }
                    if (cmd == "set_state")
                    {
                        bool enabled = ExtractJsonBoolField(line, "enabled");
                        string hwndStr = ExtractJsonStringField(line, "hwnd");
                        long parsedHwnd = 0;
                        if (!string.IsNullOrEmpty(hwndStr))
                        {
                            long.TryParse(hwndStr, out parsedHwnd);
                        }
                        long prevHwnd = Interlocked.Exchange(ref _targetHwndRaw, enabled ? parsedHwnd : 0L);
                        bool prevEnabled = _enabled;
                        _enabled = enabled && parsedHwnd != 0;
                        if (!_enabled || prevEnabled != _enabled || prevHwnd != parsedHwnd)
                        {
                            _clearRequested = true;
                        }
                    }
                }
            }
            catch
            {
            }
            finally
            {
                RequestQuit();
            }
        }

        private static void StdoutWriterLoop()
        {
            try
            {
                foreach (string line in _outQueue.GetConsumingEnumerable())
                {
                    Console.Out.WriteLine(line);
                    Console.Out.Flush();
                }
            }
            catch
            {
                RequestQuit();
            }
        }

        private static void ParentWatchdogLoop(object state)
        {
            int parentPid = (int)state;
            while (!_stopping)
            {
                Thread.Sleep(500);
                if (_stopping) break;
                try
                {
                    using (Process p = Process.GetProcessById(parentPid))
                    {
                        if (p.HasExited)
                        {
                            RequestQuit();
                            return;
                        }
                    }
                }
                catch
                {
                    RequestQuit();
                    return;
                }
            }
        }

        private static int Main(string[] args)
        {
            int parentPid = 0;
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (args[i] == "--parent-pid")
                {
                    int.TryParse(args[i + 1], out parentPid);
                    break;
                }
            }

            _hookThreadId = GetCurrentThreadId();
            // Force Win32 message queue creation BEFORE starting background threads that may PostThreadMessage(WM_QUIT).
            MSG initMsg;
            PeekMessage(out initMsg, IntPtr.Zero, 0, 0, PM_NOREMOVE);

            Thread writerThread = new Thread(StdoutWriterLoop);
            writerThread.IsBackground = true;
            writerThread.Start();

            Thread readerThread = new Thread(StdinReaderLoop);
            readerThread.IsBackground = true;
            readerThread.Start();

            if (parentPid > 0)
            {
                Thread watchdogThread = new Thread(ParentWatchdogLoop);
                watchdogThread.IsBackground = true;
                watchdogThread.Start(parentPid);
            }

            IntPtr hMod = IntPtr.Zero;
            using (Process curProcess = Process.GetCurrentProcess())
            using (ProcessModule curModule = curProcess.MainModule)
            {
                if (curModule != null)
                {
                    hMod = GetModuleHandle(curModule.ModuleName);
                }
            }

            _hookId = SetWindowsHookEx(WH_KEYBOARD_LL, _hookProc, hMod, 0);
            if (_hookId == IntPtr.Zero)
            {
                return 1;
            }

            try
            {
                Enqueue("{\"event\":\"hook_ready\"}");
                MSG msg;
                while (!_stopping && GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
                {
                    TranslateMessage(ref msg);
                    DispatchMessage(ref msg);
                }
            }
            finally
            {
                _enabled = false;
                _stopping = true;
                if (_hookId != IntPtr.Zero)
                {
                    UnhookWindowsHookEx(_hookId);
                    _hookId = IntPtr.Zero;
                }
                try
                {
                    _outQueue.CompleteAdding();
                }
                catch
                {
                }
            }

            return 0;
        }
    }
}
