// Code patches applied to gta_sa.exe before it is lifted (recomp/lift.mjs). Only the translated code changes:
// the game's memory keeps the original bytes. Each patch checks the bytes it replaces.
// A free word in the image's header page (the headers end at 0x400400; the page is mapped and zero).
export const BLINK_COUNTER = 0x400ff0;
const le32 = v => [v & 0xff, (v >> 8) & 0xff, (v >> 16) & 0xff, v >>> 24];
export const CODE_PATCHES = [
  // 16:9 resolutions. The video mode list (0x745af0) and the check of a chosen mode (0x745990) accept only
  // height/width equal to 0.8, 0.75, 0.6 or 0.625. The 0.6 (5:3) comparison now reads the 0.5625 at 0x862ce8.
  {va:0x745baf, was:[0xc8, 0x8c, 0x85, 0x00], bytes:[0xe8, 0x2c, 0x86, 0x00], why:'mode list: 5:3 -> 16:9'},
  {va:0x7459c7, was:[0xc8, 0x8c, 0x85, 0x00], bytes:[0xe8, 0x2c, 0x86, 0x00], why:'mode check: 5:3 -> 16:9'},
  // Blinking. The pause map, radar, HUD and wanted stars blink on bit 2 or 3 of CTimer::m_FrameCounter
  // (0xb7cb4c): every 4 or 8 frames, made for ~25 fps, so 2.4x too fast at 60. These reads use BLINK_COUNTER
  // instead, which recomp/game-settings.js advances 25 times per second. The counter's other ~130 readers
  // (AI and logic every N frames) are left alone.
  ...[[0x57bc96, 2, 'pause map'], [0x587d72, 2, 'radar'], [0x5890ad, 2, 'radar blip'], [0x58919d, 2, 'radar blip'], [0x58927c, 2, 'radar blip'],
    [0x58a361, 2, 'hud'], [0x58b381, 1, 'hud'], [0x58b4f2, 2, 'hud'], [0x58ddba, 2, 'wanted stars'], [0x58de67, 2, 'wanted stars']]
    .map(([insn, at, what]) => ({va:insn + at, was:[0x4c, 0xcb, 0xb7, 0x00], bytes:le32(BLINK_COUNTER), why:`blink: ${what}`})),
];

export function applyCodePatches(image, patches = CODE_PATCHES) {
  for (const {va, was, bytes, why} of patches) {
    const at = va - image.base, now = [...image.mem.subarray(at, at + was.length)];
    if (now.some((b, i) => b !== was[i])) throw new Error(`code patch ${why} at 0x${va.toString(16)}: found ${now.map(b => b.toString(16)).join(' ')}`);
    image.mem.set(bytes, at);
  }
}
