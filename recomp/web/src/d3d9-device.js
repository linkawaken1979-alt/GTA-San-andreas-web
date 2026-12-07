// IDirect3DDevice9 and its resources. Resource memory lives in the guest heap, so Lock returns
// real guest pointers and the renderer can read vertex/index/texture data when it draws.
// All pipeline state is recorded; pixels are produced by a pluggable renderer (see
// createNullRenderer: counts work, draws nothing). Methods without an implementation stop the run.
import {D3DERR_INVALIDCALL, D3DERR_NOTAVAILABLE, DISPLAY, buildCaps9} from './directx.js';

const IID_UNKNOWN = '00000000-0000-0000-c000-000000000046';
export const RT = Object.freeze({SURFACE:1, TEXTURE:3, VERTEXBUFFER:7, INDEXBUFFER:8});
const D3DFMT_BPP = {21:4, 22:4, 23:2, 24:2, 25:2, 26:2, 28:1, 50:1, 51:2, 60:2, 70:2, 71:4, 73:2, 75:4, 77:4, 79:4, 80:2, 20:3, 31:4, 32:4};
const BLOCK_BYTES = {0x31545844:8, 0x32545844:16, 0x33545844:16, 0x34545844:16, 0x35545844:16};
export const D3DUSAGE = Object.freeze({RENDERTARGET:1, DEPTHSTENCIL:2, DYNAMIC:0x200, AUTOGENMIPMAP:0x400});

export function createNullRenderer() {
  const stats = {clears:0, draws:0, primitives:0, presents:0, begins:0};
  const sample = []; // description of the first draws, for diagnostics
  return {name:'null (no pixels)', stats, sample,
    clear() { stats.clears++; },
    draw(call) {
      stats.draws++; stats.primitives += call.primitiveCount;
      if (sample.length < 6) { const dev = call.device, tex = dev.textures?.[0]?.data;
        sample.push({type:call.type, prims:call.primitiveCount, fvf:dev.fvf, decl:dev.vertexDeclaration ? [...dev.vertexDeclaration.data.raw] : null, stride:dev.streams?.[0]?.stride, start:call.startVertex,
          texture:tex ? {w:tex.width, h:tex.height, fmt:tex.format} : null, vs:!!dev.vertexShader, ps:!!dev.pixelShader}); } },
    present() { stats.presents++; }};
}

/** Layout of one mip level for a format: bytes per row (pitch) and total size. */
export function levelLayout(format, width, height) {
  const block = BLOCK_BYTES[format];
  if (block) { const bw = Math.max(1, (width + 3) >> 2), bh = Math.max(1, (height + 3) >> 2); return {pitch:bw * block, size:bw * bh * block}; }
  const bpp = D3DFMT_BPP[format]; if (!bpp) return null;
  return {pitch:width * bpp, size:width * bpp * height};
}

export function installD3D9Device({define, mem, state, com, heapAllocate, getRenderer}) {
  const dx = state.directx;
  getRenderer().attach?.({mem});
  const f32 = (ptr, n) => { const r = mem.readBytes(ptr, n * 4); return new Float32Array(r.buffer.slice(r.byteOffset, r.byteOffset + n * 4)); };
  const u32s = (ptr, n) => { const r = mem.readBytes(ptr, n * 4); return new Uint32Array(r.buffer.slice(r.byteOffset, r.byteOffset + n * 4)); };
  const free = ptr => state.heapFree(ptr);
  const un = list => list.map(([n, p]) => [n, p, null]);

  // ---- resource interfaces ------------------------------------------------------------------------
  const resourceBase = (type) => [
    ['GetDevice', 1, (self, p) => { self.data.device.refs++; mem.write32(p(0), self.data.device.ptr); return 0; }],
    ['SetPrivateData', 4, null], ['GetPrivateData', 3, null], ['FreePrivateData', 1, null],
    ['SetPriority', 1, self => { const old = self.data.priority ?? 0; return old; }], ['GetPriority', 0, self => self.data.priority ?? 0],
    ['PreLoad', 0, () => 0], ['GetType', 0, () => type],
  ];
  const define2 = (name, methods) => com.defineInterface(name, methods);

  // Renderers keep GPU copies of vertex/index buffers: a lock marks its byte range dirty (version + range)
  const lockBuffer = (self, p) => { // (offset, size, ppData, flags)
    const d = self.data, offset = p(0), size = p(1) || d.length - offset;
    if (offset + size > d.length) return D3DERR_INVALIDCALL;
    d.locked = true; mem.write32(p(2), d.base + offset);
    d.version = (d.version ?? 0) + 1; d.dirtyLo = Math.min(d.dirtyLo ?? Infinity, offset); d.dirtyHi = Math.max(d.dirtyHi ?? 0, offset + size);
    return 0;
  };
  define2('IDirect3DVertexBuffer9', [...resourceBase(RT.VERTEXBUFFER), ['Lock', 4, lockBuffer], ['Unlock', 0, self => { self.data.locked = false; return 0; }],
    ['GetDesc', 1, (self, p) => { const d = self.data, b = new Uint8Array(24), v = new DataView(b.buffer); [0, RT.VERTEXBUFFER, d.usage, d.pool, d.length, d.fvf].forEach((n, i) => v.setUint32(i * 4, n, true)); mem.writeBytes(p(0), b); return 0; }]]);
  define2('IDirect3DIndexBuffer9', [...resourceBase(RT.INDEXBUFFER), ['Lock', 4, lockBuffer], ['Unlock', 0, self => { self.data.locked = false; return 0; }],
    ['GetDesc', 1, (self, p) => { const d = self.data, b = new Uint8Array(20), v = new DataView(b.buffer); [d.format, RT.INDEXBUFFER, d.usage, d.pool, d.length].forEach((n, i) => v.setUint32(i * 4, n, true)); mem.writeBytes(p(0), b); return 0; }]]);

  const surfaceDesc = (d, ptr) => { // D3DSURFACE_DESC: Format, Type, Usage, Pool, MSType, MSQuality, Width, Height
    const b = new Uint8Array(32), v = new DataView(b.buffer);
    [d.format, RT.SURFACE, d.usage, d.pool, d.multisample ?? 0, 0, d.width, d.height].forEach((n, i) => v.setUint32(i * 4, n, true)); mem.writeBytes(ptr, b);
  };
  function lockSurface(self, p) { // (pLockedRect, pRect, flags)
    const d = self.data, rect = p(1) ? [...Array(4)].map((_, i) => mem.read32(p(1) + i * 4) | 0) : [0, 0, d.width, d.height];
    const bpp = D3DFMT_BPP[d.format], block = BLOCK_BYTES[d.format];
    if (!d.base) return D3DERR_INVALIDCALL; // render targets without backing store are not lockable
    const offset = block ? (rect[1] >> 2) * d.pitch + (rect[0] >> 2) * block : rect[1] * d.pitch + rect[0] * bpp;
    mem.write32(p(0), d.pitch); mem.write32(p(0) + 4, d.base + offset); d.locked = true;
    d.version = (d.version ?? 0) + 1; if (d.container) d.container.data.version = (d.container.data.version ?? 0) + 1; // renderers re-decode
    return 0;
  }
  define2('IDirect3DSurface9', [...resourceBase(RT.SURFACE),
    ['GetContainer', 2, (self, p) => { const c = self.data.container; if (!c) return 0x80004002; c.refs++; mem.write32(p(1), c.ptr); return 0; }],
    ['GetDesc', 1, (self, p) => { surfaceDesc(self.data, p(0)); return 0; }],
    ['LockRect', 3, lockSurface], ['UnlockRect', 0, self => { self.data.locked = false; return 0; }], ['GetDC', 1, null], ['ReleaseDC', 1, null]]);

  define2('IDirect3DTexture9', [...resourceBase(RT.TEXTURE),
    ['SetLOD', 1, (self, p) => { const old = self.data.lod ?? 0; self.data.lod = p(0); return old; }], ['GetLOD', 0, self => self.data.lod ?? 0],
    ['GetLevelCount', 0, self => self.data.levels.length], ['SetAutoGenFilterType', 1, () => 0], ['GetAutoGenFilterType', 0, () => 2],
    ['GenerateMipSubLevels', 0, () => 0],
    ['GetLevelDesc', 2, (self, p) => { const d = self.data, l = d.levels[p(0)]; if (!l) return D3DERR_INVALIDCALL; surfaceDesc({...d, width:l.width, height:l.height}, p(1)); return 0; }],
    ['GetSurfaceLevel', 2, (self, p, ctl) => {
      const d = self.data, l = d.levels[p(0)]; if (!l) return D3DERR_INVALIDCALL;
      if (!l.surface) { const s = newSurface(ctl, d.device, {format:d.format, width:l.width, height:l.height, usage:d.usage, pool:d.pool, pitch:l.pitch, base:d.base + l.offset, container:self, borrowed:true}); l.surface = s; }
      l.surface.refs++; mem.write32(p(1), l.surface.ptr); return 0;
    }],
    ['LockRect', 4, (self, p) => { const l = self.data.levels[p(0)]; if (!l) return D3DERR_INVALIDCALL; self.data.version = (self.data.version ?? 0) + 1; return lockSurface({data:{...self.data, width:l.width, height:l.height, pitch:l.pitch, base:self.data.base + l.offset}}, i => p(i + 1)); }],
    ['UnlockRect', 1, () => 0], ['AddDirtyRect', 1, () => 0]]);

  define2('IDirect3DVertexDeclaration9', [['GetDevice', 1, (self, p) => { self.data.device.refs++; mem.write32(p(0), self.data.device.ptr); return 0; }], ['GetDeclaration', 2, (self, p) => {
    const raw = self.data.raw; if (p(0)) mem.writeBytes(p(0), raw); mem.write32(p(1), raw.length / 8); return 0; }]]);
  define2('IDirect3DVertexShader9', [['GetDevice', 1, (self, p) => { self.data.device.refs++; mem.write32(p(0), self.data.device.ptr); return 0; }],
    ['GetFunction', 2, (self, p) => { const code = self.data.code; if (p(0)) mem.writeBytes(p(0), code); mem.write32(p(1), code.length); return 0; }]]);
  define2('IDirect3DPixelShader9', com.interfaces.get('IDirect3DVertexShader9').slice(3));
  define2('IDirect3DQuery9', [['GetDevice', 1, (self, p) => { self.data.device.refs++; mem.write32(p(0), self.data.device.ptr); return 0; }],
    ['GetType', 0, self => self.data.type], ['GetDataSize', 0, self => (self.data.type === 8 ? 4 : 0)], ['Issue', 1, () => 0],
    ['GetData', 3, (self, p) => { if (p(1) >= 4 && p(0)) mem.write32(p(0), 1); return 0; }]]); // EVENT queries complete at once: nothing runs asynchronously
  define2('IDirect3DSwapChain9', [['Present', 5, (self, p) => { dxPresent(self.data.device); return 0; }], ['GetFrontBufferData', 1, (self, p) => getRenderer().readTarget?.(self.data.device.data.backBuffers[0], objAt(p(0))) ?? 0],
    ['GetBackBuffer', 3, (self, p) => { const s = self.data.device.data.backBuffers[p(0)]; if (!s) return D3DERR_INVALIDCALL; s.refs++; mem.write32(p(2), s.ptr); return 0; }],
    ['GetRasterStatus', 1, null], ['GetDisplayMode', 1, (self, p) => { writeMode(p(0)); return 0; }],
    ['GetDevice', 1, (self, p) => { self.data.device.refs++; mem.write32(p(0), self.data.device.ptr); return 0; }],
    ['GetPresentParameters', 1, (self, p) => { mem.writeBytes(p(0), self.data.device.data.presentParameters); return 0; }]]);

  const stateBlockIfc = 'IDirect3DStateBlock9';
  define2(stateBlockIfc, [['GetDevice', 1, null], ['Capture', 0, null], ['Apply', 0, null]]);

  function newObject(ctl, iface, data, destroy) {
    data.destroy = destroy; return com.create(ctl, iface, data, {iids:new Map([[IID_UNKNOWN, iface]])});
  }
  function newSurface(ctl, device, d) {
    if (!d.borrowed && !d.base && d.needsMemory !== false) {
      const lay = levelLayout(d.format, d.width, d.height);
      if (lay) { d.pitch = lay.pitch; d.base = heapAllocate(lay.size, 8); d.size = lay.size; d.owns = true; }
    }
    return newObject(ctl, 'IDirect3DSurface9', {device, pool:0, usage:0, ...d}, self => { if (self.data.owns) free(self.data.base); });
  }
  const writeMode = ptr => { const b = new Uint8Array(16), v = new DataView(b.buffer); [DISPLAY.width, DISPLAY.height, DISPLAY.refresh, 22].forEach((n, i) => v.setUint32(i * 4, n, true)); mem.writeBytes(ptr, b); };
  function dxPresent(device) { getRenderer().present(device.data); device.data.frame++; }

  // ---- state storage helpers ---------------------------------------------------------------------------
  const identity = () => Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
  const mul = (a, b) => { const r = new Float32Array(16); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[i * 4 + k] * b[k * 4 + j]; r[i * 4 + j] = s; } return r; };
  const hold = (st, key, obj) => { const old = st[key]; if (obj) obj.refs++; st[key] = obj; if (old) com.objects.get(old.ptr) && releaseObject(old); };
  function releaseObject(obj) { // same path the guest uses, without a guest call
    if (obj.refs > 0) obj.refs--;
    if (obj.refs === 0 && !obj.destroyed) { obj.destroyed = true; obj.data.destroy?.(obj); com.objects.delete(obj.ptr); (com.stats[obj.iface] ??= {c:0, d:0}).d++; }
  }
  const objAt = ptr => (ptr ? com.objects.get(ptr) : null);

  // ---- the device ----------------------------------------------------------------------------------------------
  const constArray = (st, key, n) => (st[key] ??= new Float32Array(n * 4));
  function setConstants(st, key, perReg, limit) {
    return (self, p) => {
      const start = p(0), count = p(2); if (start + count > limit) return D3DERR_INVALIDCALL;
      const arr = (self.data[key] ??= new Int32Array(limit * perReg)), src = u32s(p(1), count * perReg);
      arr.set(new Int32Array(src.buffer), start * perReg);
      if (key.startsWith('vs')) self.data.vsConstVersion = (self.data.vsConstVersion ?? 0) + 1; // renderers re-upload
      return 0;
    };
  }
  const getConstants = (key, perReg, limit) => (self, p) => {
    const arr = self.data[key] ?? new Int32Array(limit * perReg), start = p(0), count = p(2);
    if (start + count > limit) return D3DERR_INVALIDCALL;
    mem.writeBytes(p(1), new Uint8Array(arr.buffer.slice((start * perReg) * 4, (start + count) * perReg * 4))); return 0;
  };
  const stateMap = (key, size) => ({
    set: (self, p) => { (self.data[key] ??= new Map()).set(p(0), p(1)); return 0; },
    get: (self, p) => { mem.write32(p(1), (self.data[key] ?? new Map()).get(p(0)) ?? 0); return 0; },
  });
  const rs = stateMap('renderStates'), tss = {
    set: (self, p) => { const m = (self.data.textureStageStates ??= new Map()); m.set(p(0) * 256 + p(1), p(2)); return 0; },
    get: (self, p) => { mem.write32(p(2), (self.data.textureStageStates ?? new Map()).get(p(0) * 256 + p(1)) ?? 0); return 0; },
  }, sampler = {
    set: (self, p) => { (self.data.samplerStates ??= new Map()).set(p(0) * 256 + p(1), p(2)); return 0; },
    get: (self, p) => { mem.write32(p(2), (self.data.samplerStates ?? new Map()).get(p(0) * 256 + p(1)) ?? 0); return 0; },
  };
  const rectToArray = ptr => [...Array(4)].map((_, i) => mem.read32(ptr + i * 4) | 0);

  function draw(self, type, primitiveCount, extra) {
    const d = self.data;
    if (!d.inScene) return D3DERR_INVALIDCALL;
    if (!dx.shadows) {
      mem.write32(0xc403dc, 0); // ShadowsStoredToBeRendered = 0
      mem.write32(0xc40350, 0); // g_realTimeShadowMan = 0
      mem.write32(0xc4b950, 0); // CShadows::m_nNumVertices = 0
      mem.write32(0xc4b954, 0); // CShadows::m_nNumIndices = 0
      for (let i = 0; i < 48; i++) mem.write32(0xc4a034 + i * 0x40, 0); // clear static shadows
    }
    getRenderer().draw({type, primitiveCount, ...extra, device:d}); return 0;
  }
  const primVerts = (type, n) => ({1:n, 2:n * 2, 3:n + 1, 4:n * 3, 5:n + 2, 6:n + 2}[type] ?? 0);

  com.defineInterface('IDirect3DDevice9', [
    ['TestCooperativeLevel', 0, () => 0],
    ['GetAvailableTextureMem', 0, () => dx.videoMemory - dx.usedVideoMemory],
    ['EvictManagedResources', 0, () => 0],
    ['GetDirect3D', 1, (self, p) => { self.data.parent.refs++; mem.write32(p(0), self.data.parent.ptr); return 0; }],
    ['GetDeviceCaps', 1, (self, p) => { mem.writeBytes(p(0), buildCaps9(self.data.deviceType, self.data.adapter)); return 0; }],
    ['GetDisplayMode', 2, (self, p) => { writeMode(p(1)); return 0; }],
    ['GetCreationParameters', 1, (self, p) => { const b = new Uint8Array(16), v = new DataView(b.buffer); [self.data.adapter, self.data.deviceType, self.data.focusWindow, self.data.behavior].forEach((n, i) => v.setUint32(i * 4, n, true)); mem.writeBytes(p(0), b); return 0; }],
    ['SetCursorProperties', 3, () => 0],
    ['SetCursorPosition', 3, () => 0],
    ['ShowCursor', 1, (self, p) => { const old = self.data.cursorShown ? 1 : 0; self.data.cursorShown = !!p(0); return old; }],
    ['CreateAdditionalSwapChain', 2, null],
    ['GetSwapChain', 2, (self, p, ctl) => {
      if (p(0) !== 0) return D3DERR_INVALIDCALL;
      self.data.swapChain ??= newObject(ctl, 'IDirect3DSwapChain9', {device:self}, null);
      self.data.swapChain.refs++; mem.write32(p(1), self.data.swapChain.ptr); return 0;
    }],
    ['GetNumberOfSwapChains', 0, () => 1],
    ['Reset', 1, (self, p, ctl) => { applyPresentParameters(self, p(0), ctl); self.data.resets++; return 0; }],
    ['Present', 4, self => { dxPresent(self); return 0; }],
    ['GetBackBuffer', 4, (self, p) => { const s = self.data.backBuffers[p(1)]; if (p(0) !== 0 || !s) return D3DERR_INVALIDCALL; s.refs++; mem.write32(p(3), s.ptr); return 0; }],
    ['GetRasterStatus', 2, (self, p) => { const b = new Uint8Array(8), v = new DataView(b.buffer); v.setUint32(0, (self.data.frame & 1), true); v.setUint32(4, (self.data.frame * 7) % DISPLAY.height, true); mem.writeBytes(p(1), b); return 0; }],
    ['SetDialogBoxMode', 1, () => 0],
    ['SetGammaRamp', 3, (self, p) => { self.data.gamma = mem.readBytes(p(2), 1536).slice(); }],
    ['GetGammaRamp', 2, (self, p) => { const g = self.data.gamma ?? (() => { const r = new Uint8Array(1536), v = new DataView(r.buffer); for (let c = 0; c < 3; c++) for (let i = 0; i < 256; i++) v.setUint16((c * 256 + i) * 2, i * 257, true); return r; })(); mem.writeBytes(p(1), g); }],
    ['CreateTexture', 8, (self, p, ctl) => {
      const [width, height, levelsReq, usage, format, pool] = [0, 1, 2, 3, 4, 5].map(p);
      if (p(7)) return D3DERR_INVALIDCALL; // shared handles
      if (!levelLayout(format, 1, 1)) return D3DERR_NOTAVAILABLE;
      if (width < 1 || height < 1 || width > 4096 || height > 4096) return D3DERR_INVALIDCALL;
      const full = Math.floor(Math.log2(Math.max(width, height))) + 1, count = levelsReq === 0 ? full : Math.min(levelsReq, full);
      const levels = []; let offset = 0;
      for (let i = 0; i < count; i++) { const w = Math.max(1, width >> i), h = Math.max(1, height >> i), lay = levelLayout(format, w, h); levels.push({width:w, height:h, pitch:lay.pitch, offset, size:lay.size}); offset += lay.size; }
      const base = heapAllocate(offset, 8); if (!base) return 0x8007000e;
      dx.usedVideoMemory += offset;
      const tex = newObject(ctl, 'IDirect3DTexture9', {device:self, width, height, format, usage, pool, levels, base, size:offset, lod:0}, o => { dx.usedVideoMemory -= o.data.size; for (const l of o.data.levels) if (l.surface) { releaseObject(l.surface); l.surface = null; } free(o.data.base); getRenderer().released?.(o.data); });
      mem.write32(p(6), tex.ptr); getRenderer().textureCreated?.(tex.data); return 0;
    }],
    ['CreateVolumeTexture', 9, null], ['CreateCubeTexture', 7, null],
    ['CreateVertexBuffer', 6, (self, p, ctl) => {
      const length = p(0); if (!length || !p(4) || p(5)) return D3DERR_INVALIDCALL; const base = heapAllocate(length, 8); if (!base) return 0x8007000e;
      dx.usedVideoMemory += length;
      const vb = newObject(ctl, 'IDirect3DVertexBuffer9', {device:self, length, usage:p(1), fvf:p(2), pool:p(3), base}, o => { dx.usedVideoMemory -= length; free(o.data.base); getRenderer().released?.(o.data); });
      mem.write32(p(4), vb.ptr); return 0;
    }],
    ['CreateIndexBuffer', 6, (self, p, ctl) => {
      const length = p(0); if (!length || (p(2) !== 101 && p(2) !== 102)) return D3DERR_INVALIDCALL; const base = heapAllocate(length, 8); if (!base) return 0x8007000e;
      dx.usedVideoMemory += length;
      const ib = newObject(ctl, 'IDirect3DIndexBuffer9', {device:self, length, usage:p(1), format:p(2), pool:p(3), base}, o => { dx.usedVideoMemory -= length; free(o.data.base); getRenderer().released?.(o.data); });
      mem.write32(p(4), ib.ptr); return 0;
    }],
    ['CreateRenderTarget', 8, (self, p, ctl) => {
      if (!levelLayout(p(2), 1, 1)) return D3DERR_NOTAVAILABLE;
      const s = newSurface(ctl, self, {width:p(0), height:p(1), format:p(2), multisample:p(3), usage:D3DUSAGE.RENDERTARGET, lockable:!!p(5)}); mem.write32(p(6), s.ptr); return 0;
    }],
    ['CreateDepthStencilSurface', 8, (self, p, ctl) => {
      const s = newSurface(ctl, self, {width:p(0), height:p(1), format:p(2), multisample:p(3), usage:D3DUSAGE.DEPTHSTENCIL, needsMemory:false}); mem.write32(p(6), s.ptr); return 0;
    }],
    ['UpdateSurface', 4, (self, p) => copySurface(objAt(p(0)), p(1), objAt(p(2)), p(3))],
    ['UpdateTexture', 2, (self, p) => {
      const s = objAt(p(0)), d = objAt(p(1)); if (!s || !d || s.data.format !== d.data.format) return D3DERR_INVALIDCALL;
      const n = Math.min(s.data.levels.length, d.data.levels.length); const skip = s.data.levels.length - n;
      for (let i = 0; i < n; i++) { const a = s.data.levels[skip + i], b = d.data.levels[i]; if (a.size === b.size) mem.writeBytes(d.data.base + b.offset, mem.readBytes(s.data.base + a.offset, a.size)); }
      d.data.version = (d.data.version ?? 0) + 1;
      return 0;
    }],
    ['GetRenderTargetData', 2, (self, p) => getRenderer().readTarget?.(objAt(p(0)), objAt(p(1))) ?? 0],
    // the front buffer is the last frame shown: the camera's photo (psGrabScreen) copies it into an offscreen surface
    ['GetFrontBufferData', 2, (self, p) => (p(0) === 0 ? getRenderer().readTarget?.(self.data.backBuffers[0], objAt(p(1))) ?? 0 : D3DERR_INVALIDCALL)],
    ['StretchRect', 5, (self, p) => {
      const s = objAt(p(0)), d = objAt(p(2)); if (!s || !d) return D3DERR_INVALIDCALL;
      return getRenderer().stretch?.(s.data, p(1) ? rectToArray(p(1)) : null, d.data, p(3) ? rectToArray(p(3)) : null, p(4)) ?? 0;
    }],
    ['ColorFill', 3, (self, p) => {
      const s = objAt(p(0)); if (!s || !s.data.base || D3DFMT_BPP[s.data.format] !== 4) return s ? 0 : D3DERR_INVALIDCALL;
      const d = s.data, r = p(1) ? rectToArray(p(1)) : [0, 0, d.width, d.height], row = new Uint32Array(r[2] - r[0]).fill(p(2));
      for (let y = r[1]; y < r[3]; y++) mem.writeBytes(d.base + y * d.pitch + r[0] * 4, new Uint8Array(row.buffer));
      return 0;
    }],
    ['CreateOffscreenPlainSurface', 6, (self, p, ctl) => {
      if (!levelLayout(p(2), 1, 1)) return D3DERR_NOTAVAILABLE;
      const s = newSurface(ctl, self, {width:p(0), height:p(1), format:p(2), pool:p(3)}); mem.write32(p(4), s.ptr); return 0;
    }],
    ['SetRenderTarget', 2, (self, p) => {
      const surf = objAt(p(1)); if (p(0) === 0 && !surf) return D3DERR_INVALIDCALL;
      (self.data.renderTargets ??= [])[p(0)] = surf ? (surf.refs++, surf) : null; return 0;
    }],
    ['GetRenderTarget', 2, (self, p) => { const s = self.data.renderTargets?.[p(0)] ?? (p(0) === 0 ? self.data.backBuffers[0] : null); if (!s) return 0x8876086a; s.refs++; mem.write32(p(1), s.ptr); return 0; }],
    ['SetDepthStencilSurface', 1, (self, p) => { const s = objAt(p(0)); if (s) s.refs++; self.data.depthStencil = s; return 0; }],
    ['GetDepthStencilSurface', 1, (self, p) => { const s = self.data.depthStencil ?? self.data.autoDepth; if (!s) return 0x8876086a; s.refs++; mem.write32(p(0), s.ptr); return 0; }],
    ['BeginScene', 0, self => { if (self.data.inScene) return D3DERR_INVALIDCALL; self.data.inScene = true; return 0; }],
    ['EndScene', 0, self => { if (!self.data.inScene) return D3DERR_INVALIDCALL; self.data.inScene = false; return 0; }],
    ['Clear', 6, (self, p) => {
      const rects = p(0) ? Array.from({length:p(0)}, (_, i) => rectToArray(p(1) + i * 16)) : null;
      const f = new Float32Array(Uint32Array.of(p(4)).buffer)[0];
      getRenderer().clear({count:p(0), rects, flags:p(2), color:p(3), z:f, stencil:p(5), device:self.data}); return 0;
    }],
    ['SetTransform', 2, (self, p) => { (self.data.transforms ??= new Map()).set(p(0), f32(p(1), 16)); return 0; }],
    ['GetTransform', 2, (self, p) => { const m = self.data.transforms?.get(p(0)) ?? identity(); mem.writeBytes(p(1), new Uint8Array(m.buffer.slice(0))); return 0; }],
    ['MultiplyTransform', 2, (self, p) => { const t = (self.data.transforms ??= new Map()); t.set(p(0), mul(f32(p(1), 16), t.get(p(0)) ?? identity())); return 0; }],
    ['SetViewport', 1, (self, p) => { self.data.viewport = mem.readBytes(p(0), 24).slice(); return 0; }],
    ['GetViewport', 1, (self, p) => { const v = self.data.viewport ?? (() => { const b = new Uint8Array(24), d = new DataView(b.buffer); d.setUint32(8, self.data.backBufferWidth, true); d.setUint32(12, self.data.backBufferHeight, true); d.setFloat32(20, 1, true); return b; })(); mem.writeBytes(p(0), v); return 0; }],
    ['SetMaterial', 1, (self, p) => { self.data.material = mem.readBytes(p(0), 68).slice(); return 0; }],
    ['GetMaterial', 1, (self, p) => { mem.writeBytes(p(0), self.data.material ?? new Uint8Array(68)); return 0; }],
    ['SetLight', 2, (self, p) => { (self.data.lights ??= new Map()).set(p(0), {def:mem.readBytes(p(1), 104).slice(), enabled:self.data.lights?.get(p(0))?.enabled ?? false}); self.data.lightsVersion = (self.data.lightsVersion ?? 0) + 1; return 0; }],
    ['GetLight', 2, (self, p) => { const l = self.data.lights?.get(p(0)); if (!l) return D3DERR_INVALIDCALL; mem.writeBytes(p(1), l.def); return 0; }],
    ['LightEnable', 2, (self, p) => { const m = (self.data.lights ??= new Map()); const l = m.get(p(0)) ?? {def:new Uint8Array(104), enabled:false}; l.enabled = !!p(1); m.set(p(0), l); self.data.lightsVersion = (self.data.lightsVersion ?? 0) + 1; return 0; }],
    ['GetLightEnable', 2, (self, p) => { const l = self.data.lights?.get(p(0)); if (!l) return D3DERR_INVALIDCALL; mem.write32(p(1), l.enabled ? 1 : 0); return 0; }],
    ['SetClipPlane', 2, (self, p) => { if (p(0) > 5) return D3DERR_INVALIDCALL; (self.data.clipPlanes ??= new Map()).set(p(0), f32(p(1), 4)); return 0; }],
    ['GetClipPlane', 2, (self, p) => { if (p(0) > 5) return D3DERR_INVALIDCALL; mem.writeBytes(p(1), new Uint8Array((self.data.clipPlanes?.get(p(0)) ?? new Float32Array(4)).buffer.slice(0))); return 0; }],
    ['SetRenderState', 2, rs.set], ['GetRenderState', 2, rs.get],
    ['CreateStateBlock', 2, null], ['BeginStateBlock', 0, null], ['EndStateBlock', 1, null],
    ['SetClipStatus', 1, null], ['GetClipStatus', 1, null],
    ['GetTexture', 2, (self, p) => { const t = self.data.textures?.[p(0)]; if (t) t.refs++; mem.write32(p(1), t ? t.ptr : 0); return 0; }],
    ['SetTexture', 2, (self, p) => { const t = objAt(p(1)); if (p(1) && !t) return D3DERR_INVALIDCALL; hold(self.data.textures ??= [], p(0), t); return 0; }],
    ['GetTextureStageState', 3, tss.get], ['SetTextureStageState', 3, tss.set],
    ['GetSamplerState', 3, sampler.get], ['SetSamplerState', 3, sampler.set],
    ['ValidateDevice', 1, (self, p) => { mem.write32(p(0), 1); return 0; }],
    ...un([['SetPaletteEntries', 2], ['GetPaletteEntries', 2], ['SetCurrentTexturePalette', 1], ['GetCurrentTexturePalette', 1]]),
    ['SetScissorRect', 1, (self, p) => { self.data.scissor = mem.readBytes(p(0), 16).slice(); return 0; }],
    ['GetScissorRect', 1, (self, p) => { mem.writeBytes(p(0), self.data.scissor ?? new Uint8Array(16)); return 0; }],
    ['SetSoftwareVertexProcessing', 1, () => D3DERR_INVALIDCALL], // hardware vertex processing only
    ['GetSoftwareVertexProcessing', 0, () => 0],
    ['SetNPatchMode', 1, () => 0], ['GetNPatchMode', 0, () => 0],
    ['DrawPrimitive', 3, (self, p) => draw(self, p(0), p(2), {startVertex:p(1), vertexCount:primVerts(p(0), p(2))})],
    ['DrawIndexedPrimitive', 6, (self, p) => draw(self, p(0), p(5), {baseVertex:p(1) | 0, minIndex:p(2), vertexCount:p(3), startIndex:p(4)})],
    ['DrawPrimitiveUP', 4, (self, p) => draw(self, p(0), p(1), {vertexData:p(2), stride:p(3), vertexCount:primVerts(p(0), p(1))})],
    ['DrawIndexedPrimitiveUP', 8, (self, p) => draw(self, p(0), p(3), {minIndex:p(1), vertexCount:p(2), indexData:p(4), indexFormat:p(5), vertexData:p(6), stride:p(7)})],
    ['ProcessVertices', 6, null],
    ['CreateVertexDeclaration', 2, (self, p, ctl) => {
      let n = 0; while (mem.readBytes(p(0) + n * 8, 1)[0] !== 0xff || mem.readBytes(p(0) + n * 8 + 1, 1)[0] !== 0) { if (++n > 64) return D3DERR_INVALIDCALL; }
      const raw = mem.readBytes(p(0), (n + 1) * 8).slice(), d = newObject(ctl, 'IDirect3DVertexDeclaration9', {device:self, raw}, null);
      mem.write32(p(1), d.ptr); return 0;
    }],
    ['SetVertexDeclaration', 1, (self, p) => { hold(self.data, 'vertexDeclaration', objAt(p(0))); return 0; }],
    ['GetVertexDeclaration', 1, (self, p) => { const d = self.data.vertexDeclaration; if (d) d.refs++; mem.write32(p(0), d ? d.ptr : 0); return 0; }],
    ['SetFVF', 1, (self, p) => { self.data.fvf = p(0); return 0; }], ['GetFVF', 1, (self, p) => { mem.write32(p(0), self.data.fvf ?? 0); return 0; }],
    ['CreateVertexShader', 2, (self, p, ctl) => shaderCreate(self, p, ctl, 'IDirect3DVertexShader9')],
    ['SetVertexShader', 1, (self, p) => { hold(self.data, 'vertexShader', objAt(p(0))); return 0; }],
    ['GetVertexShader', 1, (self, p) => { const s = self.data.vertexShader; if (s) s.refs++; mem.write32(p(0), s ? s.ptr : 0); return 0; }],
    ['SetVertexShaderConstantF', 3, (self, p) => { const a = constArray(self.data, 'vsConstF', 256); if (p(0) + p(2) > 256) return D3DERR_INVALIDCALL; a.set(f32(p(1), p(2) * 4), p(0) * 4); self.data.vsConstVersion = (self.data.vsConstVersion ?? 0) + 1; return 0; }],
    ['GetVertexShaderConstantF', 3, (self, p) => { const a = constArray(self.data, 'vsConstF', 256); if (p(0) + p(2) > 256) return D3DERR_INVALIDCALL; mem.writeBytes(p(1), new Uint8Array(a.buffer.slice(p(0) * 16, (p(0) + p(2)) * 16))); return 0; }],
    ['SetVertexShaderConstantI', 3, setConstants(null, 'vsConstI', 4, 16)], ['GetVertexShaderConstantI', 3, getConstants('vsConstI', 4, 16)],
    ['SetVertexShaderConstantB', 3, setConstants(null, 'vsConstB', 1, 16)], ['GetVertexShaderConstantB', 3, getConstants('vsConstB', 1, 16)],
    ['SetStreamSource', 4, (self, p) => {
      if (p(0) > 15) return D3DERR_INVALIDCALL; const vb = objAt(p(1)); const streams = (self.data.streams ??= []);
      const old = streams[p(0)]?.vb; if (vb) vb.refs++; streams[p(0)] = {vb, offset:p(2), stride:p(3)}; if (old) releaseObject(old); return 0;
    }],
    ['GetStreamSource', 4, (self, p) => { const s = self.data.streams?.[p(0)]; if (s?.vb) s.vb.refs++; mem.write32(p(1), s?.vb?.ptr ?? 0); mem.write32(p(2), s?.offset ?? 0); mem.write32(p(3), s?.stride ?? 0); return 0; }],
    ['SetStreamSourceFreq', 2, (self, p) => { (self.data.streamFreq ??= new Map()).set(p(0), p(1)); return 0; }],
    ['GetStreamSourceFreq', 2, (self, p) => { mem.write32(p(1), self.data.streamFreq?.get(p(0)) ?? 1); return 0; }],
    ['SetIndices', 1, (self, p) => { hold(self.data, 'indices', objAt(p(0))); return 0; }],
    ['GetIndices', 1, (self, p) => { const i = self.data.indices; if (i) i.refs++; mem.write32(p(0), i ? i.ptr : 0); return 0; }],
    ['CreatePixelShader', 2, (self, p, ctl) => shaderCreate(self, p, ctl, 'IDirect3DPixelShader9')],
    ['SetPixelShader', 1, (self, p) => { hold(self.data, 'pixelShader', objAt(p(0))); return 0; }],
    ['GetPixelShader', 1, (self, p) => { const s = self.data.pixelShader; if (s) s.refs++; mem.write32(p(0), s ? s.ptr : 0); return 0; }],
    ['SetPixelShaderConstantF', 3, (self, p) => { const a = constArray(self.data, 'psConstF', 224); if (p(0) + p(2) > 224) return D3DERR_INVALIDCALL; a.set(f32(p(1), p(2) * 4), p(0) * 4); return 0; }],
    ['GetPixelShaderConstantF', 3, (self, p) => { const a = constArray(self.data, 'psConstF', 224); if (p(0) + p(2) > 224) return D3DERR_INVALIDCALL; mem.writeBytes(p(1), new Uint8Array(a.buffer.slice(p(0) * 16, (p(0) + p(2)) * 16))); return 0; }],
    ['SetPixelShaderConstantI', 3, setConstants(null, 'psConstI', 4, 16)], ['GetPixelShaderConstantI', 3, getConstants('psConstI', 4, 16)],
    ['SetPixelShaderConstantB', 3, setConstants(null, 'psConstB', 1, 16)], ['GetPixelShaderConstantB', 3, getConstants('psConstB', 1, 16)],
    ...un([['DrawRectPatch', 3], ['DrawTriPatch', 3], ['DeletePatch', 1]]),
    ['CreateQuery', 2, (self, p, ctl) => {
      if (p(0) !== 8) return D3DERR_NOTAVAILABLE; // only EVENT queries exist on the virtual adapter
      if (!p(1)) return 0; const q = newObject(ctl, 'IDirect3DQuery9', {device:self, type:p(0)}, null); mem.write32(p(1), q.ptr); return 0;
    }],
  ]);

  function shaderCreate(self, p, ctl, iface) {
    const words = []; for (let i = 0; i < 65536; i++) { const w = mem.read32(p(0) + i * 4); words.push(w); if ((w & 0xffff) === 0xffff && i > 0) break; }
    const bytes = new Uint8Array(Uint32Array.from(words).buffer), version = words[0];
    const s = newObject(ctl, iface, {device:self, code:bytes, version}, null); mem.write32(p(1), s.ptr); return 0;
  }
  function copySurface(src, srcRectPtr, dst, destPointPtr) {
    if (!src || !dst) return D3DERR_INVALIDCALL;
    const s = src.data, d = dst.data; if (!s.base || !d.base || s.format !== d.format) return D3DERR_INVALIDCALL;
    const r = srcRectPtr ? rectToArray(srcRectPtr) : [0, 0, s.width, s.height], dx0 = destPointPtr ? mem.read32(destPointPtr) | 0 : 0, dy0 = destPointPtr ? mem.read32(destPointPtr + 4) | 0 : 0;
    const bpp = D3DFMT_BPP[s.format]; if (!bpp || BLOCK_BYTES[s.format]) { if (r[0] === 0 && r[1] === 0 && s.size === d.size) { mem.writeBytes(d.base, mem.readBytes(s.base, s.size)); return 0; } return D3DERR_INVALIDCALL; }
    for (let y = r[1]; y < r[3]; y++) mem.writeBytes(d.base + (y - r[1] + dy0) * d.pitch + dx0 * bpp, mem.readBytes(s.base + y * s.pitch + r[0] * bpp, (r[2] - r[0]) * bpp));
    return 0;
  }

  function applyPresentParameters(device, ppPtr, ctl) {
    const v = new DataView(mem.readBytes(ppPtr, 56).slice().buffer), d = device.data;
    let width = v.getUint32(0, true), height = v.getUint32(4, true);
    const win = state.user32?.windows.get(d.focusWindow);
    if ((!width || !height) && v.getUint32(32, true) && win) { width = win.width; height = win.height; }
    if (!width || !height) return D3DERR_INVALIDCALL;
    let format = v.getUint32(8, true); if (format === 0) format = 22;
    const count = Math.max(1, v.getUint32(12, true));
    v.setUint32(0, width, true); v.setUint32(4, height, true); v.setUint32(8, format, true); v.setUint32(12, count, true);
    d.presentParameters = new Uint8Array(v.buffer.slice(0)); d.backBufferWidth = width; d.backBufferHeight = height; d.windowed = !!v.getUint32(32, true);
    mem.writeBytes(ppPtr, d.presentParameters);
    // Exclusive fullscreen: Direct3D takes over the focus window, covering the screen at the back buffer size.
    if (!d.windowed && win) {
      win.style = ((win.style & ~0x00cf0000) | 0x80000000) >>> 0; win.exStyle |= 8; // WS_POPUP, WS_EX_TOPMOST
      win.x = 0; win.y = 0; win.width = width; win.height = height; win.visible = true;
    }
    d.backBuffers?.forEach(s => releaseObject(s)); if (d.autoDepth) releaseObject(d.autoDepth);
    d.backBuffers = Array.from({length:count}, () => newSurface(ctl, device, {width, height, format, usage:D3DUSAGE.RENDERTARGET}));
    d.autoDepth = v.getUint32(36, true) ? newSurface(ctl, device, {width, height, format:v.getUint32(40, true), usage:D3DUSAGE.DEPTHSTENCIL, needsMemory:false}) : null;
    // Like Direct3D 9: creation/Reset rebinds render target 0 to the new back buffer and the depth
    // buffer to the automatic one (otherwise the game keeps drawing into the released surfaces).
    if (d.renderTargets) d.renderTargets = [];
    d.depthStencil = d.autoDepth;
    return 0;
  }

  // IDirect3D9::CreateDevice(adapter, type, hFocusWindow, behavior, pPresentParameters, ppDevice)
  const parentIfc = com.interfaces.get('IDirect3D9');
  const entry = parentIfc.findIndex(([n]) => n === 'CreateDevice');
  parentIfc[entry][2] = (self, p, ctl) => {
    if (p(0) !== 0 || p(1) !== 1) return D3DERR_INVALIDCALL;
    if (!(p(3) & 0x40)) return D3DERR_NOTAVAILABLE; // only HARDWARE_VERTEXPROCESSING is advertised
    const device = newObject(ctl, 'IDirect3DDevice9', {parent:self, adapter:p(0), deviceType:p(1), focusWindow:p(2), behavior:p(3), frame:0, resets:0, inScene:false}, null);
    device.data.device = device;
    const status = applyPresentParameters(device, p(4), ctl);
    if (status) { releaseObject(device); return status; }
    self.refs++; mem.write32(p(5), device.ptr); return 0;
  };
  // Handlers are bound when the interface is defined, so rebind CreateDevice to the filled-in handler.
  define('com', 'IDirect3D9.CreateDevice', 7, (arg, ctl) => {
    const self = com.objects.get(arg(0)); if (!self) { ctl.unsupported('IDirect3D9.CreateDevice on an unknown object'); return 0x80004005; }
    return parentIfc[entry][2](self, i => arg(i + 1), ctl);
  });
}
