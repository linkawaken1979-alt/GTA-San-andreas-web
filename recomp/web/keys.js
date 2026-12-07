// KeyboardEvent.code values the game understands (src/dinput.js maps them to DirectInput / Win32 keys).
// The page sends the index of a code through the shared input ring; the worker maps it back.
export const KEY_CODES = [
  'Escape', 'Minus', 'Equal', 'Backspace', 'Tab', 'BracketLeft', 'BracketRight', 'Enter', 'ControlLeft', 'ControlRight',
  'Semicolon', 'Quote', 'Backquote', 'ShiftLeft', 'ShiftRight', 'Backslash', 'Comma', 'Period', 'Slash', 'AltLeft', 'AltRight',
  'Space', 'CapsLock', 'NumpadMultiply', 'NumpadSubtract', 'NumpadAdd', 'NumpadDecimal', 'NumpadEnter', 'NumpadDivide',
  'Home', 'End', 'PageUp', 'PageDown', 'Insert', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  ...[...'0123456789'].map(d => `Digit${d}`), ...[...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(c => `Key${c}`),
  ...Array.from({length:12}, (_, i) => `F${i + 1}`), ...Array.from({length:10}, (_, i) => `Numpad${i}`),
];
// Shared input ring (Int32Array over a SharedArrayBuffer): [0] events written, [1] events read,
// then RING slots of 4 ints: type (1 key, 2 mouse move, 3 mouse button, 4 gamepad axis, 5 gamepad button), a, b, c.
// A gamepad axis value goes as an integer -1000..1000.
export const RING = 512;
export const EV = {KEY:1, MOVE:2, BUTTON:3, PAD_AXIS:4, PAD_BUTTON:5, CURSOR:6};
