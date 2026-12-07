// DirectInput 8 (ANSI): keyboard and mouse devices fed by host input state, and one game controller (a virtual
// gamepad the page feeds from a real one through the Gamepad API or from the touch controls).
// The game (0x7485c0) enumerates game controllers once at start-up (callback 0x747020: CreateDevice,
// c_dfDIJoystick2, SetCooperativeLevel), asks each one for its X, Y, Z and Rz axes (0x746d80: GetObjectInfo by
// offset, DIPROP_RANGE -2000..2000; Z and Rz are the right stick), reads DIPROP_VIDPID and maps 16 buttons with
// its PS2 layout (InitDefaultControlConfigJoyPad 0x530b00): 1 circle (fire), 2 cross (sprint / accelerate),
// 3 square (jump / brake), 4 triangle (enter a car), 5 L2, 6 R2, 7 L1, 8 R1 (aim), 9 select (camera), 10 L3,
// 11 R3, 12 start, 13-16 d-pad up, right, down, left. Each frame it polls the DIJOYSTATE2 (0x746a60).
import {E_INVALIDARG} from './com.js';

const IID = {
  unknown:'00000000-0000-0000-c000-000000000046',
  dinput8a:'bf798030-483a-4da2-aa99-5d64ed369700',
  device8a:'54d41080-dc15-4833-a41b-748f73a38179',
};
const GUID_KEYBOARD = '6f1d2b61-d5a0-11cf-bfc7-444553540000', GUID_MOUSE = '6f1d2b60-d5a0-11cf-bfc7-444553540000';
// the virtual gamepad: instance GUID (any), product, USB ids (not the Thrustmaster pair 0x3427/0x1190 that the
// game maps differently)
const GUID_PAD = '5a4f0001-0000-0000-0000-50414456504a', PAD_VID = 0x054c, PAD_PID = 0x0268;
const PAD_BUTTONS = 16, DIPROP_RANGE = 4, DIPROP_VIDPID = 0x18, DIERR_OBJECTNOTFOUND = 0x80070002, DIERR_UNSUPPORTED = 0x80004001;
const PAD_AXES = [0, 4, 8, 0x14]; // DIJOYSTATE offsets offered: lX, lY, lZ, lRz
const DIERR_DEVICENOTREG = 0x80040154, DIERR_INVALIDPARAM = 0x80070057, DIERR_NOTACQUIRED = 0x8007000c;
export const DI8DEVCLASS = Object.freeze({ALL:0, DEVICE:1, POINTER:2, KEYBOARD:3, GAMECTRL:4});

export function installDInput({define, mem, state, com, heapAllocate}) {
  // Host-side input state; the browser front end writes into this.
  const input = state.input = {keys:new Uint8Array(256), mouse:{dx:0, dy:0, dz:0, buttons:new Uint8Array(8)}, hasFocus:true};
  const unimplemented = names => names.map(([n, p]) => [n, p, null]);
  // Host keyboard: DirectInput scan code (DIK) + Win32 virtual key, kept consistent for both APIs.
  // Names: short aliases plus browser KeyboardEvent.code values (the web front end sends those).
  const KEYS = {enter:[0x1c, 0x0d], space:[0x39, 0x20], escape:[0x01, 0x1b], up:[0xc8, 0x26], down:[0xd0, 0x28], left:[0xcb, 0x25], right:[0xcd, 0x27],
    Escape:[0x01, 0x1b], Minus:[0x0c, 0xbd], Equal:[0x0d, 0xbb], Backspace:[0x0e, 0x08], Tab:[0x0f, 0x09], BracketLeft:[0x1a, 0xdb], BracketRight:[0x1b, 0xdd],
    Enter:[0x1c, 0x0d], ControlLeft:[0x1d, 0x11], Semicolon:[0x27, 0xba], Quote:[0x28, 0xde], Backquote:[0x29, 0xc0], ShiftLeft:[0x2a, 0x10], Backslash:[0x2b, 0xdc],
    Comma:[0x33, 0xbc], Period:[0x34, 0xbe], Slash:[0x35, 0xbf], ShiftRight:[0x36, 0x10], NumpadMultiply:[0x37, 0x6a], AltLeft:[0x38, 0x12], Space:[0x39, 0x20],
    CapsLock:[0x3a, 0x14], NumpadSubtract:[0x4a, 0x6d], NumpadAdd:[0x4e, 0x6b], NumpadDecimal:[0x53, 0x6e], NumpadEnter:[0x9c, 0x0d], ControlRight:[0x9d, 0x11],
    NumpadDivide:[0xb5, 0x6f], AltRight:[0xb8, 0x12], Home:[0xc7, 0x24], ArrowUp:[0xc8, 0x26], PageUp:[0xc9, 0x21], ArrowLeft:[0xcb, 0x25], ArrowRight:[0xcd, 0x27],
    End:[0xcf, 0x23], ArrowDown:[0xd0, 0x28], PageDown:[0xd1, 0x22], Insert:[0xd2, 0x2d], Delete:[0xd3, 0x2e]};
  [...'1234567890'].forEach((d, i) => { KEYS[`Digit${d}`] = [0x02 + i, d.charCodeAt(0)]; });
  for (const [row, first] of [['QWERTYUIOP', 0x10], ['ASDFGHJKL', 0x1e], ['ZXCVBNM', 0x2c]]) [...row].forEach((c, i) => { KEYS[`Key${c}`] = [first + i, c.charCodeAt(0)]; });
  for (let i = 1; i <= 12; i++) KEYS[`F${i}`] = [i <= 10 ? 0x3a + i : 0x56 + i - 10, 0x6f + i];
  [0x52, 0x4f, 0x50, 0x51, 0x4b, 0x4c, 0x4d, 0x47, 0x48, 0x49].forEach((dik, i) => { KEYS[`Numpad${i}`] = [dik, 0x60 + i]; });
  const EXTENDED = new Set([0x9c, 0x9d, 0xb5, 0xb8, 0xc7, 0xc8, 0xc9, 0xcb, 0xcd, 0xcf, 0xd0, 0xd1, 0xd2, 0xd3]);
  input.KEYS = KEYS;
  const SIDES = {ShiftLeft:[0xa0, 0xa1], ShiftRight:[0xa1, 0xa0], ControlLeft:[0xa2, 0xa3], ControlRight:[0xa3, 0xa2],
    AltLeft:[0xa4, 0xa5], AltRight:[0xa5, 0xa4]};
  input.setKey = (name, down) => {
    const k = KEYS[name]; if (!k) throw new Error('unknown key ' + name);
    const [dik, vk] = k; input.keys[dik] = down ? 0x80 : 0;
    const u = state.user32; if (!u) return;
    // Shift/Ctrl/Alt: the game asks GetKeyState for each side (VK_LSHIFT 0xa0 ... VK_RMENU 0xa5, 0x747d41);
    // the generic code is down while either side is.
    const side = SIDES[name];
    if (side) { u.keys[side[0]] = down ? 1 : 0; u.keys[vk] = u.keys[side[0]] || u.keys[side[1]] ? 1 : 0; }
    else u.keys[vk] = down ? 1 : 0;
    const hwnd = u.focus || [...u.windows.keys()][0] || 0;
    const sys = vk === 0x12; // Alt goes through WM_SYSKEYDOWN/UP
    u.queue.push({hwnd, message:(down ? 0x100 : 0x101) + (sys ? 4 : 0), wParam:vk,
      lParam:(((dik & 0x7f) << 16) | 1 | (EXTENDED.has(dik) ? 1 << 24 : 0) | (down ? 0 : 0xc0000000)) >>> 0});
  };
  // Relative mouse motion (DirectInput reports deltas) and buttons 0..7 (left, right, middle, ...).
  input.moveMouse = (dx, dy, dz = 0) => { input.mouse.dx += dx; input.mouse.dy += dy; input.mouse.dz += dz; };
  input.setButton = (i, down) => { input.mouse.buttons[i] = down ? 0x80 : 0; };
  // Gamepad: axes -1..1 (left x, left y, right x, right y; y down), buttons 0..15 (the game's 1..16).
  input.pad = {axes:new Float32Array(4), buttons:new Uint8Array(PAD_BUTTONS)};
  input.setPadAxis = (i, v) => { if (i >= 0 && i < 4) input.pad.axes[i] = Math.max(-1, Math.min(1, v)); };
  input.setPadButton = (i, down) => { if (i >= 0 && i < PAD_BUTTONS) input.pad.buttons[i] = down ? 0x80 : 0; };
  const writeGuid = (ptr, s) => {
    const h = s.replace(/-/g, ''), b = Array.from({length:16}, (_, i) => parseInt(h.slice(i * 2, i * 2 + 2), 16));
    mem.writeBytes(ptr, new Uint8Array([b[3], b[2], b[1], b[0], b[5], b[4], b[7], b[6], ...b.slice(8)]));
  };
  let padInstance = 0;

  com.defineInterface('IDirectInput8A', [
    ['CreateDevice', 3, (self, p, ctl) => {
      if (p(2)) return 0x80040110;
      const id = com.guid(p(0)), kind = id === GUID_KEYBOARD ? 'keyboard' : id === GUID_MOUSE ? 'mouse' : id === GUID_PAD ? 'pad' : null;
      if (!kind) return DIERR_DEVICENOTREG;
      const dev = com.create(ctl, 'IDirectInputDevice8A', {kind, acquired:false, format:null, properties:new Map()},
        {iids:new Map([[IID.unknown, 'IDirectInputDevice8A'], [IID.device8a, 'IDirectInputDevice8A']])});
      mem.write32(p(1), dev.ptr); return 0;
    }],
    ['EnumDevices', 4, function* (self, p, ctl) {
      if (p(0) !== DI8DEVCLASS.GAMECTRL) { ctl.unsupported(`IDirectInput8A.EnumDevices class ${p(0)} (keyboard/mouse enumeration)`); return 0x80004001; }
      // DIDEVICEINSTANCEA (0x244 bytes): size, instance and product GUIDs, type (gamepad), names
      if (!padInstance) {
        padInstance = heapAllocate(0x244); mem.writeBytes(padInstance, new Uint8Array(0x244));
        mem.write32(padInstance, 0x244); writeGuid(padInstance + 4, GUID_PAD); writeGuid(padInstance + 0x14, GUID_PAD);
        mem.write32(padInstance + 0x24, 0x00010215);
        const name = new TextEncoder().encode('Mando\0');
        mem.writeBytes(padInstance + 0x28, name); mem.writeBytes(padInstance + 0x12c, name);
      }
      yield {guestCall:{fn:p(1), args:[padInstance, p(2)]}};
      return 0;
    }],
    ['GetDeviceStatus', 1, (self, p) => { const id = com.guid(p(0)); return id === GUID_KEYBOARD || id === GUID_MOUSE || id === GUID_PAD ? 0 : 1; }],
    ['RunControlPanel', 2, null],
    ['Initialize', 2, () => 0],
    ['FindDevice', 3, null],
    ...unimplemented([['EnumDevicesBySemantics', 5], ['ConfigureDevices', 4]]),
  ]);

  com.defineInterface('IDirectInputDevice8A', [
    ['GetCapabilities', 1, (self, p) => {
      if (mem.read32(p(0)) !== 44) return DIERR_INVALIDPARAM;
      const b = new Uint8Array(44), v = new DataView(b.buffer), kb = self.data.kind === 'keyboard';
      if (self.data.kind === 'pad') {
        v.setUint32(0, 44, true); v.setUint32(4, 1, true); v.setUint32(8, 0x00010215, true); v.setUint32(12, PAD_AXES.length, true); v.setUint32(16, PAD_BUTTONS, true);
        mem.writeBytes(p(0), b); return 0;
      }
      // DIDEVCAPS: dwSize, dwFlags (attached), dwDevType, dwAxes, dwButtons. The game's mouse defaults
      // (GetMouseSetUp 0x53f2d0 -> 0x52f6f0) bind only the buttons reported here, and the wheel when there are 3 axes.
      v.setUint32(0, 44, true); v.setUint32(4, 1, true); v.setUint32(8, kb ? 0x0313 : 0x0312, true);
      v.setUint32(12, kb ? 0 : 3, true); v.setUint32(16, kb ? 128 : 5, true);
      mem.writeBytes(p(0), b); return 0;
    }],
    ['EnumObjects', 3, null],
    ['GetProperty', 2, (self, p) => {
      // DIPROPDWORD: header (16 bytes) then dwData
      if (self.data.kind === 'pad' && p(0) === DIPROP_VIDPID) { mem.write32(p(1) + 16, (PAD_PID << 16 | PAD_VID) >>> 0); return 0; }
      return DIERR_UNSUPPORTED;
    }],
    ['SetProperty', 2, (self, p) => {
      const bytes = mem.readBytes(p(1), mem.read32(p(1))).slice();
      self.data.properties.set(p(0), bytes);
      if (p(0) === DIPROP_RANGE && bytes.length >= 24) { const v = new DataView(bytes.buffer); self.data.range = [v.getInt32(16, true), v.getInt32(20, true)]; }
      return 0;
    }],
    ['Acquire', 0, self => { self.data.acquired = true; return 0; }],
    ['Unacquire', 0, self => { self.data.acquired = false; return 0; }],
    ['GetDeviceState', 2, (self, p) => {
      self.data.acquired = true;
      const size = p(0), out = new Uint8Array(size);
      if (self.data.kind === 'keyboard') {
        if (size !== 256) return DIERR_INVALIDPARAM;
        out.set(input.keys.subarray(0, 256));
      } else if (self.data.kind === 'pad') {
        // DIJOYSTATE(2): lX, lY, lZ, lRx, lRy, lRz, 2 sliders, 4 POVs (centred), buttons at +0x30
        if (size !== 0x50 && size !== 0x110) return DIERR_INVALIDPARAM;
        const v = new DataView(out.buffer), [lo, hi] = self.data.range ?? [0, 65535], a = input.pad.axes;
        const scale = x => Math.round(lo + (x + 1) / 2 * (hi - lo));
        PAD_AXES.forEach((off, i) => v.setInt32(off, scale(a[i]), true));
        v.setInt32(0xc, scale(0), true); v.setInt32(0x10, scale(0), true);
        for (let i = 0; i < 4; i++) v.setUint32(0x20 + i * 4, 0xffffffff, true);
        out.set(input.pad.buttons, 0x30);
      } else {
        // DIMOUSESTATE2: lX, lY, lZ, 8 button bytes. Deltas are consumed by the read.
        if (size !== 16 && size !== 20) return DIERR_INVALIDPARAM;
        const v = new DataView(out.buffer);
        v.setInt32(0, input.mouse.dx, true); v.setInt32(4, input.mouse.dy, true); v.setInt32(8, input.mouse.dz, true);
        out.set(input.mouse.buttons.subarray(0, size - 12), 12);
        input.mouse.dx = input.mouse.dy = input.mouse.dz = 0;
      }
      mem.writeBytes(p(1), out); return 0;
    }],
    ['GetDeviceData', 5, (self, p) => { self.data.acquired = true; if (p(2)) mem.write32(p(2), 0); return 0; }],
    ['SetDataFormat', 1, (self, p) => { self.data.format = mem.read32(p(0)) === 0 ? null : p(0); return p(0) ? 0 : E_INVALIDARG; }],
    ['SetEventNotification', 1, null],
    ['SetCooperativeLevel', 2, (self, p) => { self.data.window = p(0); self.data.level = p(1); return 0; }],
    ['GetObjectInfo', 3, (self, p) => {
      // only "does the axis at this offset exist" is asked (dwHow = DIPH_BYOFFSET)
      if (self.data.kind !== 'pad' || p(2) !== 1 || !PAD_AXES.includes(p(1))) return DIERR_OBJECTNOTFOUND;
      return 0;
    }],
    ...unimplemented([['GetDeviceInfo', 1], ['RunControlPanel', 2], ['Initialize', 3], ['CreateEffect', 4],
      ['EnumEffects', 3], ['GetEffectInfo', 2], ['GetForceFeedbackState', 1], ['SendForceFeedbackCommand', 1],
      ['EnumCreatedEffectObjects', 3], ['Escape', 1]]),
    ['Poll', 0, self => (self.data.acquired ? 0 : DIERR_NOTACQUIRED)],
    ...unimplemented([['SendDeviceData', 4], ['EnumEffectsInFile', 4], ['WriteEffectToFile', 4], ['BuildActionMap', 3],
      ['SetActionMap', 3], ['GetImageInfo', 1]]),
  ]);

  define('dinput8.dll', 'DirectInput8Create', 5, (arg, ctl) => {
    if (arg(4)) return 0x80040110;
    if (com.guid(arg(2)) !== IID.dinput8a) return 0x80004002; // only the ANSI interface is offered
    const obj = com.create(ctl, 'IDirectInput8A', {version:arg(1)}, {iids:new Map([[IID.unknown, 'IDirectInput8A'], [IID.dinput8a, 'IDirectInput8A']])});
    mem.write32(arg(3), obj.ptr); return 0;
  });
  return input;
}
