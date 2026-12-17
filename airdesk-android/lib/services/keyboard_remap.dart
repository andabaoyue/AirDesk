enum KeyRemapMode {
  auto('auto', '自动跨平台'),
  off('off', '关闭（1:1 透传）'),
  swapCmdCtrl('swap_cmd_ctrl', '强制互换 Cmd/Ctrl');

  final String wireValue;
  final String labelZh;

  const KeyRemapMode(this.wireValue, this.labelZh);

  static KeyRemapMode fromWire(String? raw) {
    switch (raw) {
      case 'off':
        return KeyRemapMode.off;
      case 'swap_cmd_ctrl':
        return KeyRemapMode.swapCmdCtrl;
      case 'auto':
      default:
        return KeyRemapMode.auto;
    }
  }
}

bool shouldSwapCmdCtrlForHost({
  required KeyRemapMode mode,
  required String remoteHostPlatform,
}) {
  switch (mode) {
    case KeyRemapMode.off:
      return false;
    case KeyRemapMode.swapCmdCtrl:
      return true;
    case KeyRemapMode.auto:
      return remoteHostPlatform == 'darwin';
  }
}

String remapWebKeyCode(
  String code, {
  required KeyRemapMode mode,
  required String remoteHostPlatform,
}) {
  if (!shouldSwapCmdCtrlForHost(
    mode: mode,
    remoteHostPlatform: remoteHostPlatform,
  )) {
    return code;
  }
  switch (code) {
    case 'ControlLeft':
      return 'MetaLeft';
    case 'ControlRight':
      return 'MetaRight';
    case 'MetaLeft':
      return 'ControlLeft';
    case 'MetaRight':
      return 'ControlRight';
    default:
      return code;
  }
}
