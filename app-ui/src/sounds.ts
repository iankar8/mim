export type SoundKind = 'approve' | 'done' | 'held' | 'tap';

export const SOUNDS_STORAGE_KEY = 'aim_sounds_v1';
export const HOTKEY_STORAGE_KEY = 'aim_hotkey_v1';

/** Carbon virtual keyCode + Carbon modifier mask (cmdKey=256, shiftKey=512, optionKey=2048, controlKey=4096). */
export interface HotkeySpec {
  keyCode: number;
  modifiers: number;
  label: string; // e.g. "⌘⇧A", "⌥Space", "⌃⌘K"
}

export const CARBON_MOD = {
  cmd: 1 << 8, // 256 (cmdKey)
  shift: 1 << 9, // 512 (shiftKey)
  option: 1 << 11, // 2048 (optionKey)
  control: 1 << 12, // 4096 (controlKey)
} as const;

/** Default global hotkey: ⌘⇧A (kVK_ANSI_A = 0x00, cmdKey | shiftKey = 768). */
export const DEFAULT_HOTKEY: HotkeySpec = {
  keyCode: 0x00,
  modifiers: CARBON_MOD.cmd | CARBON_MOD.shift,
  label: '⌘⇧A',
};

export type AimBridgeOutMessage =
  | { type: 'sound'; name: SoundKind }
  | { type: 'open-external'; url: string }
  | { type: 'close-panel' }
  | { type: 'open-main' }
  | { type: 'resize-spotlight'; height: number; expanded: boolean }
  | { type: 'set-hotkey'; hotkey: HotkeySpec | null }
  | { type: 'get-hotkey' };

interface WebkitAimBridge {
  postMessage: (msg: AimBridgeOutMessage) => void;
}

function getBridge(): WebkitAimBridge | undefined {
  return (
    window as unknown as {
      webkit?: { messageHandlers?: { aim?: WebkitAimBridge } };
    }
  ).webkit?.messageHandlers?.aim;
}

export function postNative(msg: AimBridgeOutMessage): boolean {
  try {
    const bridge = getBridge();
    if (!bridge) return false;
    bridge.postMessage(msg);
    return true;
  } catch {
    return false;
  }
}

export function areSoundsEnabled(): boolean {
  try {
    return localStorage.getItem(SOUNDS_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

export function setSoundsEnabled(on: boolean): void {
  try {
    localStorage.setItem(SOUNDS_STORAGE_KEY, on ? '1' : '0');
  } catch {}
}

export function playSound(kind: SoundKind): void {
  if (!areSoundsEnabled()) return;
  postNative({ type: 'sound', name: kind });
}

export function openExternalUrl(url: string): void {
  if (!/^https?:\/\//i.test(url)) return;
  if (!postNative({ type: 'open-external', url })) {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function closePanel(): void {
  postNative({ type: 'close-panel' });
}

/** Read cached hotkey from window.__AIM_HOTKEY__ (injected by AIM.swift) or localStorage fallback; null when explicitly disabled. */
export function readHotkey(): HotkeySpec | null {
  const injected = (window as unknown as { __AIM_HOTKEY__?: HotkeySpec | null }).__AIM_HOTKEY__;
  if (injected !== undefined) return injected;
  try {
    const raw = localStorage.getItem(HOTKEY_STORAGE_KEY);
    if (raw === 'disabled') return null;
    if (raw) {
      const parsed = JSON.parse(raw) as HotkeySpec;
      if (typeof parsed.keyCode === 'number' && typeof parsed.modifiers === 'number' && typeof parsed.label === 'string') {
        return parsed;
      }
    }
  } catch {}
  return DEFAULT_HOTKEY;
}

export function saveHotkey(hotkey: HotkeySpec | null): void {
  (window as unknown as { __AIM_HOTKEY__?: HotkeySpec | null }).__AIM_HOTKEY__ = hotkey;
  try {
    localStorage.setItem(HOTKEY_STORAGE_KEY, hotkey ? JSON.stringify(hotkey) : 'disabled');
  } catch {}
  postNative({ type: 'set-hotkey', hotkey });
  window.dispatchEvent(new CustomEvent('aim-hotkey-changed', { detail: hotkey }));
}

export function resetHotkey(): void {
  saveHotkey(DEFAULT_HOTKEY);
}

/** Map DOM KeyboardEvent.code (US ANSI) to macOS Carbon kVK_* virtual keyCode. */
export const CODE_TO_VK: Record<string, [number, string]> = {
  KeyA: [0x00, 'A'],
  KeyS: [0x01, 'S'],
  KeyD: [0x02, 'D'],
  KeyF: [0x03, 'F'],
  KeyH: [0x04, 'H'],
  KeyG: [0x05, 'G'],
  KeyZ: [0x06, 'Z'],
  KeyX: [0x07, 'X'],
  KeyC: [0x08, 'C'],
  KeyV: [0x09, 'V'],
  KeyB: [0x0b, 'B'],
  KeyQ: [0x0c, 'Q'],
  KeyW: [0x0d, 'W'],
  KeyE: [0x0e, 'E'],
  KeyR: [0x0f, 'R'],
  KeyY: [0x10, 'Y'],
  KeyT: [0x11, 'T'],
  Digit1: [0x12, '1'],
  Digit2: [0x13, '2'],
  Digit3: [0x14, '3'],
  Digit4: [0x15, '4'],
  Digit6: [0x16, '6'],
  Digit5: [0x17, '5'],
  Equal: [0x18, '='],
  Digit9: [0x19, '9'],
  Digit7: [0x1a, '7'],
  Minus: [0x1b, '-'],
  Digit8: [0x1c, '8'],
  Digit0: [0x1d, '0'],
  BracketRight: [0x1e, ']'],
  KeyO: [0x1f, 'O'],
  KeyU: [0x20, 'U'],
  BracketLeft: [0x21, '['],
  KeyI: [0x22, 'I'],
  KeyP: [0x23, 'P'],
  KeyL: [0x25, 'L'],
  KeyJ: [0x26, 'J'],
  Quote: [0x27, "'"],
  KeyK: [0x28, 'K'],
  Semicolon: [0x29, ';'],
  Backslash: [0x2a, '\\'],
  Comma: [0x2b, ','],
  Slash: [0x2c, '/'],
  KeyN: [0x2d, 'N'],
  KeyM: [0x2e, 'M'],
  Period: [0x2f, '.'],
  Backquote: [0x32, '`'],
  Space: [0x31, 'Space'],
};

/** Convert a keydown event into a HotkeySpec. Requires at least one primary modifier (⌘/⌃/⌥) + non-modifier key. */
export function hotkeyFromKeyboardEvent(e: KeyboardEvent): HotkeySpec | null {
  const vk = CODE_TO_VK[e.code];
  if (!vk) return null;
  if (!e.metaKey && !e.ctrlKey && !e.altKey) return null;
  let modifiers = 0;
  let label = '';
  if (e.metaKey) {
    modifiers |= CARBON_MOD.cmd;
    label += '⌘';
  }
  if (e.ctrlKey) {
    modifiers |= CARBON_MOD.control;
    label += '⌃';
  }
  if (e.altKey) {
    modifiers |= CARBON_MOD.option;
    label += '⌥';
  }
  if (e.shiftKey) {
    modifiers |= CARBON_MOD.shift;
    label += '⇧';
  }
  return { keyCode: vk[0], modifiers, label: `${label}${vk[1]}` };
}
