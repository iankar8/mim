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
export const CODE_TO_VK: Record<string, [number, string]> = Object.fromEntries(
  'KeyA:0:A,KeyS:1:S,KeyD:2:D,KeyF:3:F,KeyH:4:H,KeyG:5:G,KeyZ:6:Z,KeyX:7:X,KeyC:8:C,KeyV:9:V,KeyB:11:B,KeyQ:12:Q,KeyW:13:W,KeyE:14:E,KeyR:15:R,KeyY:16:Y,KeyT:17:T,Digit1:18:1,Digit2:19:2,Digit3:20:3,Digit4:21:4,Digit6:22:6,Digit5:23:5,Equal:24:=,Digit9:25:9,Digit7:26:7,Minus:27:-,Digit8:28:8,Digit0:29:0,BracketRight:30:],KeyO:31:O,KeyU:32:U,BracketLeft:33:[,KeyI:34:I,KeyP:35:P,KeyL:37:L,KeyJ:38:J,Quote:39:\',KeyK:40:K,Semicolon:41:;,Backslash:42:\\,Comma:43:,,Slash:44:/,KeyN:45:N,KeyM:46:M,Period:47:.,Backquote:50:`,Space:49:Space'
    .split(/,(?=[A-Z])/)
    .map((e) => {
      const i = e.indexOf(':'), j = e.indexOf(':', i + 1);
      return [e.slice(0, i), [+e.slice(i + 1, j), e.slice(j + 1)]];
    }),
);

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
