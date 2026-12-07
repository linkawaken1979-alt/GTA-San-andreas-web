// DirectDraw 7 (video memory query) and Direct3D 9 (adapter enumeration, caps) for the guest.
// Device creation and rendering live in d3d9-device.js once the game gets that far.
import {installCom, E_INVALIDARG} from './com.js';
import {installDInput} from './dinput.js';
import {installDSound} from './dsound.js';
import {installD3D9Device, createNullRenderer} from './d3d9-device.js';

export const D3DERR_NOTAVAILABLE = 0x8876086a, D3DERR_INVALIDCALL = 0x8876086c;
const IID = {
  unknown:'00000000-0000-0000-c000-000000000046',
  ddraw7:'15e65ec0-3b9c-11d2-b92f-00609797ea5b',
  d3d9:'81bdcbca-64d4-426d-ae8d-ad0147f4275c',
};
export const DISPLAY = Object.freeze({width:1920, height:1080, refresh:60});
// D3DFMT values the virtual adapter accepts as texture / render target / depth formats.
const D3DFMT = {A8R8G8B8:21, X8R8G8B8:22, R5G6B5:23, X1R5G5B5:24, A1R5G5B5:25, A4R4G4B4:26, A8:28, L8:50, A8L8:51, V8U8:60,
  D16_LOCKABLE:70, D32:71, D15S1:73, D24S8:75, D24X8:77, D24X4S4:79, D16:80,
  DXT1:0x31545844, DXT2:0x32545844, DXT3:0x33545844, DXT4:0x34545844, DXT5:0x35545844};
const FORMATS_OK = new Set(Object.values(D3DFMT));
const MODES = [
  [640, 480],
  [800, 600],
  [1024, 768],
  [1280, 720],
  [1280, 1024],
  [1440, 900],
  [1600, 900],
  [1680, 1050],
  [1920, 1080],
  [1920, 1200],
  [2560, 1440],
  [2560, 1600],
  [3840, 2160]
];
const MODE_FORMATS = new Set([D3DFMT.X8R8G8B8, D3DFMT.R5G6B5, D3DFMT.A8R8G8B8, D3DFMT.X1R5G5B5]);
const adapterModes = format => (MODE_FORMATS.has(format) ? MODES : []);

/** D3DCAPS9 (304 bytes) for a mid-range Shader Model 3 HAL device. */
export function buildCaps9(deviceType, adapter) {
  const b = new Uint8Array(304), v = new DataView(b.buffer);
  const u = (o, n) => v.setUint32(o, n >>> 0, true), f = (o, n) => v.setFloat32(o, n, true);
  u(0, deviceType); u(4, adapter);
  u(8, 0); u(12, 0x70000000 | 0x20000); u(16, 0x20 | 0x80 | 0x100 | 0x200); u(20, 0x80000000 | 1 | 2); u(24, 1);
  u(28, 0x10 | 0x20 | 0x40 | 0x80 | 0x200 | 0x400 | 0x800 | 0x1000 | 0x2000 | 0x8000 | 0x10000 | 0x80000 | 0x100000);
  u(32, 2 | 0x10 | 0x20 | 0x40 | 0x80 | 0x100 | 0x200 | 0x400 | 0x800 | 0x4000 | 0x8000 | 0x10000 | 0x20000 | 0x40000 | 0x100000);
  u(36, 1 | 0x10 | 0x80 | 0x100 | 0x2000 | 0x10000 | 0x20000 | 0x200000 | 0x1000000 | 0x2000000 | 0x4000000);
  u(40, 0xff); u(44, 0x3fff); u(48, 0x3fff); u(52, 0xff); u(56, 0x8 | 0x200 | 0x4000 | 0x80000);
  u(60, 1 | 4 | 0x40 | 0x800 | 0x2000 | 0x4000 | 0x8000 | 0x10000);
  u(64, 0x7030700); u(68, 0x7030700); u(72, 0x7030700); u(76, 0x3f); u(80, 0x3f); u(84, 0x1f);
  u(88, 4096); u(92, 4096); u(96, 2048); u(100, 8192); u(104, 4096); u(108, 16);
  f(112, 1e10); f(116, -8192); f(120, -8192); f(124, 8192); f(128, 8192); f(132, 0);
  u(136, 0x1ff); u(140, 0x180008); u(144, 0x3ffffff); u(148, 8); u(152, 8);
  u(156, 0x37b); u(160, 8); u(164, 6); u(168, 4); u(172, 0); f(176, 256);
  u(180, 0xfffff); u(184, 0xffffff); u(188, 16); u(192, 255);
  u(196, 0xfffe0300); u(200, 256); u(204, 0xffff0300); f(208, 1e10);
  u(212, 0x51); f(216, 0); u(228, 0); u(232, 1); u(236, 0xff9); u(240, 4); u(244, 0x3000300);
  u(248, 1); u(252, 24); u(256, 32); u(260, 4);
  u(264, 0x1f); u(268, 24); u(272, 32); u(276, 4); u(280, 512);
  u(284, 0x3000300); u(288, 65535); u(292, 65535); u(296, 32768); u(300, 32768);
  return b;
}

export function installDirectX({define, mem, state, heapAllocate}) {
  const com = installCom({define, mem, state, heapAllocate});
  const dx = state.directx = {videoMemory:256 * 1024 * 1024, usedVideoMemory:48 * 1024 * 1024, shadows:state.shadows ?? false};

  // ---- DirectDraw 7: only what the game's DirectX check and memory query use ---------------------
  const unimplemented = names => names.map(([n, p]) => [n, p, null]);
  com.defineInterface('IDirectDraw7', [
    ...unimplemented([['Compact', 0], ['CreateClipper', 3], ['CreatePalette', 4], ['CreateSurface', 3], ['DuplicateSurface', 2],
      ['EnumDisplayModes', 4], ['EnumSurfaces', 4], ['FlipToGDISurface', 0], ['GetCaps', 2], ['GetDisplayMode', 1], ['GetFourCCCodes', 2],
      ['GetGDISurface', 1], ['GetMonitorFrequency', 1], ['GetScanLine', 1], ['GetVerticalBlankStatus', 1], ['Initialize', 1],
      ['RestoreDisplayMode', 0], ['SetCooperativeLevel', 2], ['SetDisplayMode', 5], ['WaitForVerticalBlank', 2]]),
    ['GetAvailableVidMem', 3, (self, p) => {
      if (p(1)) mem.write32(p(1), dx.videoMemory);
      if (p(2)) mem.write32(p(2), dx.videoMemory - dx.usedVideoMemory);
      return 0;
    }],
    ...unimplemented([['GetSurfaceFromDC', 2], ['RestoreAllSurfaces', 0], ['TestCooperativeLevel', 0], ['GetDeviceIdentifier', 2],
      ['StartModeTest', 3], ['EvaluateMode', 2]]),
  ]);
  define('ddraw.dll', 'DirectDrawCreateEx', 4, (arg, ctl) => {
    if (arg(3)) return 0x80040110; // CLASS_E_NOAGGREGATION
    if (com.guid(arg(2)) !== IID.ddraw7) return E_INVALIDARG;
    const obj = com.create(ctl, 'IDirectDraw7', {}, {iids:new Map([[IID.unknown, 'IDirectDraw7'], [IID.ddraw7, 'IDirectDraw7']])});
    mem.write32(arg(1), obj.ptr); return 0;
  });

  // ---- Direct3D 9 ---------------------------------------------------------------------------------
  const outMode = (ptr, [w, h], format) => {
    const b = new Uint8Array(16), v = new DataView(b.buffer);
    [w, h, DISPLAY.refresh, format].forEach((n, i) => v.setUint32(i * 4, n, true)); mem.writeBytes(ptr, b);
  };
  com.defineInterface('IDirect3D9', [
    ['RegisterSoftwareDevice', 1, null],
    ['GetAdapterCount', 0, () => 1],
    ['GetAdapterIdentifier', 3, (self, p) => {
      if (p(0) !== 0) return D3DERR_INVALIDCALL;
      const b = new Uint8Array(1100), v = new DataView(b.buffer), enc = new TextEncoder(); // sizeof(D3DADAPTER_IDENTIFIER9) with pack(4)
      b.set(enc.encode('sa-online-d3d9'), 0); b.set(enc.encode('SA Online virtual adapter'), 512); b.set(enc.encode('\\\\.\\DISPLAY1'), 1024);
      v.setUint32(1056, 0x00010001, true); v.setUint32(1060, 0x00060006, true);
      v.setUint32(1064, 0x10de, true); v.setUint32(1068, 0x0400, true); v.setUint32(1072, 0, true); v.setUint32(1076, 1, true);
      b.set([0x5a, 0xa0, 0x00, 0x00, 0x34, 0x12, 0x78, 0x56, 0xca, 0xfe, 0x01, 0x00, 0x00, 0x00, 0x00, 0x01], 1080);
      v.setUint32(1096, 1, true); mem.writeBytes(p(2), b); return 0;
    }],
    ['GetAdapterModeCount', 2, (self, p) => (p(0) === 0 ? adapterModes(p(1)).length : 0)],
    ['EnumAdapterModes', 4, (self, p) => {
      const modes = adapterModes(p(1));
      if (p(0) !== 0 || p(2) >= modes.length) return D3DERR_INVALIDCALL;
      outMode(p(3), modes[p(2)], p(1)); return 0;
    }],
    ['GetAdapterDisplayMode', 2, (self, p) => {
      if (p(0) !== 0) return D3DERR_INVALIDCALL;
      outMode(p(1), [DISPLAY.width, DISPLAY.height], D3DFMT.X8R8G8B8); return 0;
    }],
    ['CheckDeviceType', 5, (self, p) => (p(0) === 0 && p(1) === 1 && MODE_FORMATS.has(p(2)) ? 0 : D3DERR_NOTAVAILABLE)],
    ['CheckDeviceFormat', 6, (self, p) => (p(0) === 0 && p(1) === 1 && FORMATS_OK.has(p(5)) ? 0 : D3DERR_NOTAVAILABLE)],
    ['CheckDeviceMultiSampleType', 6, (self, p) => {
      if (p(4) !== 0) return D3DERR_NOTAVAILABLE; // multisampling is not offered by the virtual adapter
      if (p(5)) mem.write32(p(5), 1);
      return 0;
    }],
    ['CheckDepthStencilMatch', 5, (self, p) => (FORMATS_OK.has(p(4)) ? 0 : D3DERR_NOTAVAILABLE)],
    ['CheckDeviceFormatConversion', 4, null],
    ['GetDeviceCaps', 3, (self, p) => {
      if (p(0) !== 0 || p(1) !== 1) return D3DERR_INVALIDCALL;
      mem.writeBytes(p(2), buildCaps9(p(1), p(0))); return 0;
    }],
    ['GetAdapterMonitor', 1, () => 0x00010001],
    ['CreateDevice', 6, null],
  ]);
  define('d3d9.dll', 'Direct3DCreate9', 1, (arg, ctl) => {
    const obj = com.create(ctl, 'IDirect3D9', {sdk:arg(0)}, {iids:new Map([[IID.unknown, 'IDirect3D9'], [IID.d3d9, 'IDirect3D9']])});
    return obj.ptr;
  });
  state.renderer ??= createNullRenderer();
  installD3D9Device({define, mem, state, com, heapAllocate, getRenderer:() => state.renderer});
  installDInput({define, mem, state, com, heapAllocate});
  installDSound({define, mem, state, com, heapAllocate});
  return dx;
}
