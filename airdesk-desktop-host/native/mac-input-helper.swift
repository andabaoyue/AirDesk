import Foundation
import CoreGraphics
import ApplicationServices

setbuf(stdout, nil)

let AIRDESK_MAGIC: Int64 = 0x41495244

// Verify macOS Accessibility permission upfront and inform Electron Host if missing
if !AXIsProcessTrusted() {
  print("{\"event\":\"permission_warning\",\"message\":\"macOS 尚未授予辅助功能权限，请在系统设置-隐私与安全性-辅助功能中勾选 AirDesk Host\"}")
  fflush(stdout)
}

var leftDown = false
var rightDown = false
var middleDown = false
var x1Down = false
var x2Down = false
var activeKeyCodes = Set<CGKeyCode>()
var physicalTapActive = false

// Background CGEvent tap to detect real physical mouse movement (ignoring our own AIRDESK_MAGIC events)
var lastPhysicalNotifyNs: UInt64 = 0
func startPhysicalMouseTap() {
  if physicalTapActive { return }
  DispatchQueue.global(qos: .userInteractive).async {
    let mask = CGEventMask(1 << CGEventType.mouseMoved.rawValue)
    let callback: CGEventTapCallBack = { _, _, event, _ in
      let userData = event.getIntegerValueField(.eventSourceUserData)
      if userData != AIRDESK_MAGIC {
        let now = DispatchTime.now().uptimeNanoseconds
        if now - lastPhysicalNotifyNs > 600_000_000 {
          lastPhysicalNotifyNs = now
          print("{\"event\":\"physical_mouse_override\"}")
          fflush(stdout)
        }
      }
      return Unmanaged.passUnretained(event)
    }
    if let tap = CGEvent.tapCreate(
      tap: .cgSessionEventTap,
      place: .headInsertEventTap,
      options: .listenOnly,
      eventsOfInterest: mask,
      callback: callback,
      userInfo: nil
    ) {
      physicalTapActive = true
      let src = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
      CFRunLoopAddSource(CFRunLoopGetCurrent(), src, .commonModes)
      CGEvent.tapEnable(tap: tap, enable: true)
      CFRunLoopRun()
      physicalTapActive = false
    }
  }
}

func postTagged(_ event: CGEvent?) {
  guard let e = event else { return }
  e.setIntegerValueField(.eventSourceUserData, value: AIRDESK_MAGIC)
  e.post(tap: .cghidEventTap)
}

var lastLeftClickTime: Double = 0
var lastLeftClickPos = CGPoint.zero
var leftClickCount: Int64 = 0
var lastRightClickTime: Double = 0
var lastRightClickPos = CGPoint.zero
var rightClickCount: Int64 = 0

func nextClickState(now: Double, pos: CGPoint, lastTime: inout Double, lastPos: inout CGPoint, count: inout Int64) -> Int64 {
  let dx = Double(pos.x - lastPos.x)
  let dy = Double(pos.y - lastPos.y)
  if now - lastTime <= 0.5 && (dx * dx + dy * dy) <= 16.0 {
    count = min(count + 1, 3)
  } else {
    count = 1
  }
  lastTime = now
  lastPos = pos
  return count
}

func moveEventType() -> (CGEventType, CGMouseButton) {
  if leftDown { return (.leftMouseDragged, .left) }
  if rightDown { return (.rightMouseDragged, .right) }
  if middleDown { return (.otherMouseDragged, .center) }
  if x1Down, let cgBtn = CGMouseButton(rawValue: 3) { return (.otherMouseDragged, cgBtn) }
  if x2Down, let cgBtn = CGMouseButton(rawValue: 4) { return (.otherMouseDragged, cgBtn) }
  return (.mouseMoved, .left)
}

func computeModifierFlags(from pressed: Set<CGKeyCode>) -> CGEventFlags {
  var flags: CGEventFlags = []
  if pressed.contains(55) || pressed.contains(54) { flags.insert(.maskCommand) }
  if pressed.contains(56) || pressed.contains(60) { flags.insert(.maskShift) }
  if pressed.contains(58) || pressed.contains(61) { flags.insert(.maskAlternate) }
  if pressed.contains(59) || pressed.contains(62) { flags.insert(.maskControl) }
  return flags
}

func clampToActiveDisplays(_ pt: CGPoint) -> CGPoint {
  var displays = [CGDirectDisplayID](repeating: 0, count: 16)
  var count: UInt32 = 0
  guard CGGetActiveDisplayList(UInt32(displays.count), &displays, &count) == .success, count > 0 else {
    return pt
  }
  var bestPoint = pt
  var bestDistSq = Double.greatestFiniteMagnitude
  for i in 0..<Int(count) {
    let rect = CGDisplayBounds(displays[i])
    if rect.width <= 0 || rect.height <= 0 { continue }
    let maxX = max(rect.minX, rect.maxX - 1.0)
    let maxY = max(rect.minY, rect.maxY - 1.0)
    if pt.x >= rect.minX && pt.x <= maxX && pt.y >= rect.minY && pt.y <= maxY {
      return pt
    }
    let cx = min(max(pt.x, rect.minX), maxX)
    let cy = min(max(pt.y, rect.minY), maxY)
    let dx = Double(pt.x - cx)
    let dy = Double(pt.y - cy)
    let distSq = dx * dx + dy * dy
    if distSq < bestDistSq {
      bestDistSq = distSq
      bestPoint = CGPoint(x: cx, y: cy)
    }
  }
  return bestPoint
}

func mapCodeToMacKey(_ code: String) -> CGKeyCode? {
  switch code {
  case "KeyA": return 0
  case "KeyS": return 1
  case "KeyD": return 2
  case "KeyF": return 3
  case "KeyH": return 4
  case "KeyG": return 5
  case "KeyZ": return 6
  case "KeyX": return 7
  case "KeyC": return 8
  case "KeyV": return 9
  case "KeyB": return 11
  case "KeyQ": return 12
  case "KeyW": return 13
  case "KeyE": return 14
  case "KeyR": return 15
  case "KeyY": return 16
  case "KeyT": return 17
  case "Digit1": return 18
  case "Digit2": return 19
  case "Digit3": return 20
  case "Digit4": return 21
  case "Digit6": return 22
  case "Digit5": return 23
  case "Equal": return 24
  case "Digit9": return 25
  case "Digit7": return 26
  case "Minus": return 27
  case "Digit8": return 28
  case "Digit0": return 29
  case "BracketRight": return 30
  case "KeyO": return 31
  case "KeyU": return 32
  case "BracketLeft": return 33
  case "KeyI": return 34
  case "KeyP": return 35
  case "Enter", "NumpadEnter": return 36
  case "KeyL": return 37
  case "KeyJ": return 38
  case "Quote": return 39
  case "KeyK": return 40
  case "Semicolon": return 41
  case "Backslash": return 42
  case "Comma": return 43
  case "Slash": return 44
  case "KeyN": return 45
  case "KeyM": return 46
  case "Period": return 47
  case "Tab": return 48
  case "Space": return 49
  case "Backquote": return 50
  case "Backspace": return 51
  case "Escape": return 53
  case "MetaRight": return 54
  case "MetaLeft": return 55
  case "ShiftLeft": return 56
  case "CapsLock": return 57
  case "AltLeft": return 58
  case "ControlLeft": return 59
  case "ShiftRight": return 60
  case "AltRight": return 61
  case "ControlRight": return 62
  case "Insert": return 114
  case "PrintScreen": return 105
  case "Delete": return 117
  case "Home": return 115
  case "End": return 119
  case "PageUp": return 116
  case "PageDown": return 121
  case "ArrowLeft": return 123
  case "ArrowRight": return 124
  case "ArrowDown": return 125
  case "ArrowUp": return 126
  case "Numpad0": return 82
  case "Numpad1": return 83
  case "Numpad2": return 84
  case "Numpad3": return 85
  case "Numpad4": return 86
  case "Numpad5": return 87
  case "Numpad6": return 88
  case "Numpad7": return 89
  case "Numpad8": return 91
  case "Numpad9": return 92
  case "NumpadDecimal": return 65
  case "NumpadMultiply": return 67
  case "NumpadAdd": return 69
  case "NumpadDivide": return 75
  case "NumpadSubtract": return 78
  case "F1": return 122
  case "F2": return 120
  case "F3": return 99
  case "F4": return 118
  case "F5": return 96
  case "F6": return 97
  case "F7": return 98
  case "F8": return 100
  case "F9": return 101
  case "F10": return 109
  case "F11": return 103
  case "F12": return 111
  default: return nil
  }
}

startPhysicalMouseTap()

while let line = readLine(strippingNewline: true) {
  guard let data = line.data(using: .utf8),
        let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let t = obj["t"] as? String else { continue }

  let currentPos = CGEvent(source: nil)?.location ?? CGPoint(x: 0, y: 0)

  switch t {
  case "sys:check_permission":
    let trusted = AXIsProcessTrusted()
    if trusted && !physicalTapActive {
      startPhysicalMouseTap()
    }
    print("{\"event\":\"permission_status\",\"accessibility\":\(trusted ? "true" : "false")}")
    fflush(stdout)

  case "m:rel":
    let dx = obj["dx"] as? Double ?? 0
    let dy = obj["dy"] as? Double ?? 0
    let next = clampToActiveDisplays(CGPoint(x: currentPos.x + dx, y: currentPos.y + dy))
    let (evtType, btn) = moveEventType()
    if let evt = CGEvent(mouseEventSource: nil, mouseType: evtType, mouseCursorPosition: next, mouseButton: btn) {
      evt.setIntegerValueField(.mouseEventDeltaX, value: Int64(dx.rounded()))
      evt.setIntegerValueField(.mouseEventDeltaY, value: Int64(dy.rounded()))
      postTagged(evt)
    }

  case "m:abs":
    // Main process sends exact macOS logical point coordinates (px/py in DIP, NOT scaled by Retina 2x)
    if let px = obj["px"] as? Double, let py = obj["py"] as? Double {
      let next = CGPoint(x: px, y: py)
      let (evtType, btn) = moveEventType()
      postTagged(CGEvent(mouseEventSource: nil, mouseType: evtType, mouseCursorPosition: next, mouseButton: btn))
    }

  case "m:btn":
    let btn = obj["button"] as? String ?? "left"
    let down = (obj["state"] as? String ?? "up") == "down"
    if btn == "left" {
      leftDown = down
      let now = Date().timeIntervalSinceReferenceDate
      let clickState = down
        ? nextClickState(now: now, pos: currentPos, lastTime: &lastLeftClickTime, lastPos: &lastLeftClickPos, count: &leftClickCount)
        : max(leftClickCount, 1)
      if let evt = CGEvent(mouseEventSource: nil, mouseType: down ? .leftMouseDown : .leftMouseUp, mouseCursorPosition: currentPos, mouseButton: .left) {
        evt.setIntegerValueField(.mouseEventClickState, value: clickState)
        postTagged(evt)
      }
    } else if btn == "right" {
      rightDown = down
      let now = Date().timeIntervalSinceReferenceDate
      let clickState = down
        ? nextClickState(now: now, pos: currentPos, lastTime: &lastRightClickTime, lastPos: &lastRightClickPos, count: &rightClickCount)
        : max(rightClickCount, 1)
      if let evt = CGEvent(mouseEventSource: nil, mouseType: down ? .rightMouseDown : .rightMouseUp, mouseCursorPosition: currentPos, mouseButton: .right) {
        evt.setIntegerValueField(.mouseEventClickState, value: clickState)
        postTagged(evt)
      }
    } else if btn == "middle" {
      middleDown = down
      postTagged(CGEvent(mouseEventSource: nil, mouseType: down ? .otherMouseDown : .otherMouseUp, mouseCursorPosition: currentPos, mouseButton: .center))
    } else if btn == "x1", let cgBtn = CGMouseButton(rawValue: 3) {
      x1Down = down
      postTagged(CGEvent(mouseEventSource: nil, mouseType: down ? .otherMouseDown : .otherMouseUp, mouseCursorPosition: currentPos, mouseButton: cgBtn))
    } else if btn == "x2", let cgBtn = CGMouseButton(rawValue: 4) {
      x2Down = down
      postTagged(CGEvent(mouseEventSource: nil, mouseType: down ? .otherMouseDown : .otherMouseUp, mouseCursorPosition: currentPos, mouseButton: cgBtn))
    }

  case "m:whl":
    let rawDy = obj["dy"] as? Double ?? 0
    let rawDx = obj["dx"] as? Double ?? 0
    let fineY = rawDy != 0 && abs(rawDy) < 0.25
    let fineX = rawDx != 0 && abs(rawDx) < 0.25
    if fineY || fineX {
      // B5-10: Use pixel-level scroll for fine trackpad deltas so |dy| < 0.25 never truncates to 0.
      let py: Int32 = rawDy == 0 ? 0 : (rawDy > 0 ? min(-1, Int32((-rawDy * 24.0).rounded())) : max(1, Int32((-rawDy * 24.0).rounded())))
      let px: Int32 = rawDx == 0 ? 0 : (rawDx > 0 ? max(1, Int32((rawDx * 24.0).rounded())) : min(-1, Int32((rawDx * 24.0).rounded())))
      postTagged(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: py, wheel2: px, wheel3: 0))
    } else {
      let dy = Int32(-rawDy * 4)
      let dx = Int32(rawDx * 4)
      postTagged(CGEvent(scrollWheelEvent2Source: nil, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0))
    }

  case "k:down", "k:up":
    let down = t == "k:down"
    if let code = obj["code"] as? String, let vk = mapCodeToMacKey(code) {
      if down { activeKeyCodes.insert(vk) } else { activeKeyCodes.remove(vk) }
      if let evt = CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: down) {
        evt.flags = computeModifierFlags(from: activeKeyCodes)
        postTagged(evt)
      }
    }

  case "k:release_all":
    for vk in activeKeyCodes {
      if let evt = CGEvent(keyboardEventSource: nil, virtualKey: vk, keyDown: false) {
        evt.flags = []
        postTagged(evt)
      }
    }
    activeKeyCodes.removeAll()
    if leftDown {
      leftDown = false
      postTagged(CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: currentPos, mouseButton: .left))
    }
    if rightDown {
      rightDown = false
      postTagged(CGEvent(mouseEventSource: nil, mouseType: .rightMouseUp, mouseCursorPosition: currentPos, mouseButton: .right))
    }
    if middleDown {
      middleDown = false
      postTagged(CGEvent(mouseEventSource: nil, mouseType: .otherMouseUp, mouseCursorPosition: currentPos, mouseButton: .center))
    }
    if x1Down {
      x1Down = false
      if let cgBtn = CGMouseButton(rawValue: 3) {
        postTagged(CGEvent(mouseEventSource: nil, mouseType: .otherMouseUp, mouseCursorPosition: currentPos, mouseButton: cgBtn))
      }
    }
    if x2Down {
      x2Down = false
      if let cgBtn = CGMouseButton(rawValue: 4) {
        postTagged(CGEvent(mouseEventSource: nil, mouseType: .otherMouseUp, mouseCursorPosition: currentPos, mouseButton: cgBtn))
      }
    }

  case "text:unicode":
    if let text = obj["text"] as? String {
      // B5-10: Chunk UTF-16 into <=16 code units per CGEvent (CoreGraphics caps at 20) without splitting surrogate pairs.
      let utf16 = Array(text.utf16)
      var idx = 0
      while idx < utf16.count {
        var end = min(idx + 16, utf16.count)
        if end < utf16.count {
          let lastUnit = utf16[end - 1]
          if lastUnit >= 0xD800 && lastUnit <= 0xDBFF && (end - idx) > 1 {
            end -= 1
          }
        }
        let slice = Array(utf16[idx..<end])
        if let downEvt = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
           let upEvt = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) {
          downEvt.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: slice)
          upEvt.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: slice)
          postTagged(downEvt)
          postTagged(upEvt)
        }
        idx = end
      }
    }

  default:
    break
  }
}
