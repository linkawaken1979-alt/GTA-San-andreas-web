// Software renderer for the Direct3D 9 device: the fixed-function pipeline (transforms, lighting,
// near/far clipping, culling, depth test, texture stages with mip selection and bilinear filtering,
// alpha test, fog, blending, render-target textures) plus pre-transformed 2D. It exists to *see*
// what the game draws without a GPU (Node, tests). Vertex shaders are not interpreted (draws are
// skipped and counted); other gaps are counted in stats.unsupported so output is never overclaimed.

export function decodeTexture(format, width, height, bytes) {
  const out = new Uint8Array(width * height * 4), dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const put = (x, y, r, g, b, a) => { if (x < width && y < height) { const o = (y * width + x) * 4; out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a; } };
  const rgb565 = c => [((c >> 11) & 31) * 255 / 31 | 0, ((c >> 5) & 63) * 255 / 63 | 0, (c & 31) * 255 / 31 | 0];
  const colorBlock = (o, x0, y0, alpha, dxt1) => {
    const c0 = dv.getUint16(o, true), c1 = dv.getUint16(o + 2, true), p = [rgb565(c0), rgb565(c1)];
    const mix = (a, b, wa, wb, d) => a.map((v, i) => (v * wa + b[i] * wb) / d | 0);
    if (c0 > c1 || !dxt1) { p[2] = mix(p[0], p[1], 2, 1, 3); p[3] = mix(p[0], p[1], 1, 2, 3); } else { p[2] = mix(p[0], p[1], 1, 1, 2); p[3] = [0, 0, 0]; }
    const bits = dv.getUint32(o + 4, true);
    for (let i = 0; i < 16; i++) {
      const sel = (bits >> (i * 2)) & 3, c = p[sel], a = dxt1 ? (c0 <= c1 && sel === 3 ? 0 : 255) : alpha(i);
      put(x0 + (i & 3), y0 + (i >> 2), c[0], c[1], c[2], a);
    }
  };
  if (format >= 0x31545844 && format <= 0x35545844 && (format & 0xffffff) === 0x545844) { // DXT1..DXT5 (DXT2/4 = premultiplied 3/5)
    const block = format === 0x31545844 ? 8 : 16, bw = Math.max(1, (width + 3) >> 2), bh = Math.max(1, (height + 3) >> 2);
    for (let by = 0; by < bh; by++) for (let bx = 0; bx < bw; bx++) {
      const o = (by * bw + bx) * block;
      if (format === 0x31545844) colorBlock(o, bx * 4, by * 4, null, true);
      else if (format === 0x33545844 || format === 0x32545844) colorBlock(o + 8, bx * 4, by * 4, i => ((dv.getUint8(o + (i >> 1)) >> ((i & 1) * 4)) & 15) * 17, false);
      else {
        const a0 = dv.getUint8(o), a1 = dv.getUint8(o + 1), al = [a0, a1];
        if (a0 > a1) for (let i = 1; i <= 6; i++) al.push(((7 - i) * a0 + i * a1) / 7 | 0); else { for (let i = 1; i <= 4; i++) al.push(((5 - i) * a0 + i * a1) / 5 | 0); al.push(0, 255); }
        let abits = 0n; for (let i = 0; i < 6; i++) abits |= BigInt(dv.getUint8(o + 2 + i)) << BigInt(8 * i);
        colorBlock(o + 8, bx * 4, by * 4, i => al[Number((abits >> BigInt(3 * i)) & 7n)], false);
      }
    }
    return out;
  }
  const px = { 21: o => { const v = dv.getUint32(o, true); return [(v >> 16) & 255, (v >> 8) & 255, v & 255, v >>> 24]; }, 22: o => { const v = dv.getUint32(o, true); return [(v >> 16) & 255, (v >> 8) & 255, v & 255, 255]; },
    23: o => { const [r, g, b] = rgb565(dv.getUint16(o, true)); return [r, g, b, 255]; },
    26: o => { const v = dv.getUint16(o, true); return [((v >> 8) & 15) * 17, ((v >> 4) & 15) * 17, (v & 15) * 17, (v >> 12) * 17]; },
    25: o => { const v = dv.getUint16(o, true); return [((v >> 10) & 31) * 255 / 31 | 0, ((v >> 5) & 31) * 255 / 31 | 0, (v & 31) * 255 / 31 | 0, v & 0x8000 ? 255 : 0]; },
    24: o => { const v = dv.getUint16(o, true); return [((v >> 10) & 31) * 255 / 31 | 0, ((v >> 5) & 31) * 255 / 31 | 0, (v & 31) * 255 / 31 | 0, 255]; },
    50: o => [dv.getUint8(o), dv.getUint8(o), dv.getUint8(o), 255], 28: o => [255, 255, 255, dv.getUint8(o)],
    51: o => [dv.getUint8(o), dv.getUint8(o), dv.getUint8(o), dv.getUint8(o + 1)] }[format];
  const bpp = { 21: 4, 22: 4, 23: 2, 24: 2, 25: 2, 26: 2, 50: 1, 28: 1, 51: 2 }[format];
  if (!px) return null;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) put(x, y, ...px((y * width + x) * bpp));
  return out;
}

// ---- Direct3D 9 fixed-function constants used by the pipeline -------------------------------------------
import {parseShader, runVertexShader} from './shader-vm.js';
const RS = {ZENABLE:7, ZWRITEENABLE:14, ALPHATESTENABLE:15, SRCBLEND:19, DESTBLEND:20, CULLMODE:22, ZFUNC:23, ALPHAREF:24, ALPHAFUNC:25,
  ALPHABLENDENABLE:27, FOGENABLE:28, FOGCOLOR:34, FOGTABLEMODE:35, FOGSTART:36, FOGEND:37, FOGDENSITY:38, TEXTUREFACTOR:60,
  LIGHTING:137, AMBIENT:139, FOGVERTEXMODE:140, COLORVERTEX:141, DIFFUSEMATERIALSOURCE:145, AMBIENTMATERIALSOURCE:147,
  EMISSIVEMATERIALSOURCE:148, COLORWRITEENABLE:168, BLENDOP:171, SCISSORTESTENABLE:174, STENCILENABLE:52};
const TSS = {COLOROP:1, COLORARG1:2, COLORARG2:3, ALPHAOP:4, ALPHAARG1:5, ALPHAARG2:6, TEXCOORDINDEX:11, TEXTURETRANSFORMFLAGS:24, COLORARG0:26, ALPHAARG0:27, RESULTARG:28};
const SAMP = {ADDRESSU:1, ADDRESSV:2, MAGFILTER:5, MINFILTER:6, MIPFILTER:7};
const TS = {VIEW:2, PROJECTION:3, TEXTURE0:16, WORLD:256};
// Render-state defaults from the Direct3D 9 documentation (only the ones the pipeline reads).
const RS_DEFAULT = {[RS.ZENABLE]:1, [RS.ZWRITEENABLE]:1, [RS.ZFUNC]:4, [RS.CULLMODE]:3, [RS.SRCBLEND]:2, [RS.DESTBLEND]:1, [RS.ALPHAFUNC]:8,
  [RS.LIGHTING]:1, [RS.COLORVERTEX]:1, [RS.DIFFUSEMATERIALSOURCE]:1, [RS.AMBIENTMATERIALSOURCE]:0, [RS.EMISSIVEMATERIALSOURCE]:0,
  [RS.COLORWRITEENABLE]:15, [RS.BLENDOP]:1, [RS.FOGSTART]:0, [RS.FOGEND]:0x3f800000, [RS.FOGDENSITY]:0x3f800000, [RS.TEXTUREFACTOR]:0xffffffff};
const f32b = new Float32Array(1), u32b = new Uint32Array(f32b.buffer);
const bitsToFloat = b => { u32b[0] = b; return f32b[0]; };
const color4 = c => [((c >>> 16) & 255) / 255, ((c >>> 8) & 255) / 255, (c & 255) / 255, (c >>> 24) / 255];
const IDENT = Float32Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);
const mul4 = (a, b) => { const r = new Float32Array(16); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[i * 4 + k] * b[k * 4 + j]; r[i * 4 + j] = s; } return r; };
const xform = (v, m) => [0, 1, 2, 3].map(j => v[0] * m[j] + v[1] * m[4 + j] + v[2] * m[8 + j] + v[3] * m[12 + j]);
const norm = v => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };

/** Vertex elements of the current draw: from the vertex declaration, or from the FVF. */
function vertexElements(dev) {
  const raw = dev.vertexDeclaration?.data.raw;
  if (raw) {
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength), out = [];
    for (let o = 0; dv.getUint16(o, true) !== 0xff; o += 8)
      out.push({stream:dv.getUint16(o, true), offset:dv.getUint16(o + 2, true), type:dv.getUint8(o + 4), usage:dv.getUint8(o + 6), index:dv.getUint8(o + 7)});
    return out;
  }
  const fvf = dev.fvf ?? 0, out = []; let o = 0;
  const pos = fvf & 0xe;
  if (pos === 0x4) { out.push({stream:0, offset:0, type:3, usage:9, index:0}); o = 16; }
  else if (pos) {
    out.push({stream:0, offset:0, type:2, usage:0, index:0}); o = 12;
    const weights = pos === 0x2 ? 0 : (pos - 0x4) / 2; // XYZB1..XYZB5
    if (weights) { out.push({stream:0, offset:o, type:weights - 1, usage:1, index:0}); o += weights * 4; }
  }
  if (fvf & 0x10) { out.push({stream:0, offset:o, type:2, usage:3, index:0}); o += 12; }
  if (fvf & 0x20) o += 4;
  if (fvf & 0x40) { out.push({stream:0, offset:o, type:4, usage:10, index:0}); o += 4; }
  if (fvf & 0x80) { out.push({stream:0, offset:o, type:4, usage:10, index:1}); o += 4; }
  for (let i = 0; i < ((fvf >> 8) & 15); i++) {
    const size = [2, 3, 4, 1][(fvf >> (16 + i * 2)) & 3];
    out.push({stream:0, offset:o, type:size - 1, usage:5, index:i}); o += size * 4;
  }
  return out;
}
function readElement(dv, o, type) {
  switch (type) {
    case 0: return [dv.getFloat32(o, true), 0, 0, 1];
    case 1: return [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), 0, 1];
    case 2: return [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true), 1];
    case 3: return [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true), dv.getFloat32(o + 12, true)];
    case 4: return color4(dv.getUint32(o, true));
    case 5: return [dv.getUint8(o), dv.getUint8(o + 1), dv.getUint8(o + 2), dv.getUint8(o + 3)];
    case 6: return [dv.getInt16(o, true), dv.getInt16(o + 2, true), 0, 1];
    case 7: return [dv.getInt16(o, true), dv.getInt16(o + 2, true), dv.getInt16(o + 4, true), dv.getInt16(o + 6, true)];
    case 8: return [0, 1, 2, 3].map(i => dv.getUint8(o + i) / 255);
    case 9: return [dv.getInt16(o, true) / 32767, dv.getInt16(o + 2, true) / 32767, 0, 1];
    case 10: return [0, 1, 2, 3].map(i => dv.getInt16(o + i * 2, true) / 32767);
    case 11: return [dv.getUint16(o, true) / 65535, dv.getUint16(o + 2, true) / 65535, 0, 1];
    case 12: return [0, 1, 2, 3].map(i => dv.getUint16(o + i * 2, true) / 65535);
    default: return null;
  }
}

// D3DBLEND factor for channel k (allocation-free; runs per pixel).
function bf(f, k, R, G, B, A, dr, dg, db, da) {
  switch (f) {
    case 1: return 0; case 2: return 1;
    case 3: return k === 0 ? R : k === 1 ? G : k === 2 ? B : A;
    case 4: return 1 - (k === 0 ? R : k === 1 ? G : k === 2 ? B : A);
    case 5: return A; case 6: return 1 - A; case 7: return da; case 8: return 1 - da;
    case 9: return k === 0 ? dr : k === 1 ? dg : k === 2 ? db : da;
    case 10: return 1 - (k === 0 ? dr : k === 1 ? dg : k === 2 ? db : da);
    case 11: return k === 3 ? 1 : Math.min(A, 1 - da);
    default: return A;
  }
}

export function createSoftRenderer() {
  let mem = null;
  const stats = {clears:0, draws:0, primitives:0, presents:0, skipped:0, skippedReasons:{}, triangles:0, pixels:0, unsupported:{}};
  const targets = new Map(); // surface data -> {width, height, color, depth}
  const r = {name:'software (Direct3D 9 fixed function)', stats, frame:null, width:0, height:0, lastPresented:null,
    captureAt:new Set(), captures:new Map(),
    attach(api) { mem = api.mem; },
    clear, draw, present};
  const skip = reason => { stats.skipped++; stats.skippedReasons[reason] = (stats.skippedReasons[reason] ?? 0) + 1; };
  const note = feature => { stats.unsupported[feature] = (stats.unsupported[feature] ?? 0) + 1; };

  function targetFor(surface, dev) {
    let t = targets.get(surface);
    if (!t || t.width !== surface.width || t.height !== surface.height) {
      t = {width:surface.width, height:surface.height, color:new Uint8ClampedArray(surface.width * surface.height * 4), depth:null};
      for (let i = 3; i < t.color.length; i += 4) t.color[i] = 255;
      targets.set(surface, t);
      if (surface.container) surface.container.data.renderTarget = t; // sampled later as a texture
    }
    return t;
  }
  function bind(dev) {
    const rtSurface = (dev.renderTargets?.[0] ?? dev.backBuffers[0]).data;
    const t = targetFor(rtSurface, dev);
    const ds = dev.depthStencil ?? dev.autoDepth;
    if (ds && ds.data.width >= t.width && ds.data.height >= t.height) {
      const dt = targets.get(ds.data) ?? {width:ds.data.width, height:ds.data.height, depth:new Float32Array(ds.data.width * ds.data.height).fill(1)};
      targets.set(ds.data, dt); t.depthOf = dt;
    } else t.depthOf = null;
    if (rtSurface === dev.backBuffers[0].data) { r.frame = t.color; r.width = t.width; r.height = t.height; }
    return t;
  }
  function viewportOf(dev, t) {
    const v = dev.viewport;
    if (!v) return {x:0, y:0, w:t.width, h:t.height, minZ:0, maxZ:1};
    const d = new DataView(v.buffer, v.byteOffset, 24);
    return {x:d.getUint32(0, true), y:d.getUint32(4, true), w:d.getUint32(8, true), h:d.getUint32(12, true), minZ:d.getFloat32(16, true), maxZ:d.getFloat32(20, true)};
  }

  // r.enabled = false skips rasterization (state and resources are still tracked): fast runs that
  // only capture selected frames.
  function clear({count, rects, flags, color, z, device}) {
    if (r.enabled === false) return;
    stats.clears++; const t = bind(device), vp = viewportOf(device, t);
    const areas = count ? rects : [[vp.x, vp.y, vp.x + vp.w, vp.y + vp.h]];
    const [cr, cg, cb, ca] = color4(color).map(c => Math.round(c * 255));
    for (const [x0, y0, x1, y1] of areas) {
      for (let y = Math.max(0, y0); y < Math.min(t.height, y1); y++) for (let x = Math.max(0, x0); x < Math.min(t.width, x1); x++) {
        const i = y * t.width + x;
        if (flags & 1) { const o = i * 4; t.color[o] = cr; t.color[o + 1] = cg; t.color[o + 2] = cb; t.color[o + 3] = ca; }
        if ((flags & 2) && t.depthOf) t.depthOf.depth[i] = z;
      }
    }
  }
  function present(device) {
    stats.presents++;
    if (r.frame && r.enabled !== false) { r.lastPresented = new Uint8Array(r.frame); if (r.captureAt.has(stats.presents)) r.captures.set(stats.presents, r.lastPresented); }
  }

  // ---- textures --------------------------------------------------------------------------------------------
  function textureLevel(tex, level) {
    if (tex.renderTarget) return {width:tex.renderTarget.width, height:tex.renderTarget.height, pixels:tex.renderTarget.color};
    const cache = tex.decodedCache && tex.decodedCache.version === (tex.version ?? 0) ? tex.decodedCache : (tex.decodedCache = {version:tex.version ?? 0, levels:[]});
    if (!cache.levels[level]) {
      const l = tex.levels[level], pixels = decodeTexture(tex.format, l.width, l.height, mem.readBytes(tex.base + l.offset, l.size));
      if (!pixels) note(`texture format 0x${tex.format.toString(16)} not decoded (drawn untextured)`);
      cache.levels[level] = pixels ? {width:l.width, height:l.height, pixels} : null;
    }
    return cache.levels[level];
  }
  const wrapCoord = (c, size, mode) => {
    if (mode === 3) return Math.min(size - 1, Math.max(0, c)); // CLAMP
    if (mode === 2) { const p = ((c % (2 * size)) + 2 * size) % (2 * size); return p < size ? p : 2 * size - 1 - p; } // MIRROR
    return ((c % size) + size) % size; // WRAP (and BORDER approximated)
  };
  function sample(img, u, v, s, out) {
    const w = img.width, h = img.height, px = img.pixels, au = s.addressU, av = s.addressV;
    if (!s.linear) {
      const o = (wrapCoord(Math.floor(v * h), h, av) * w + wrapCoord(Math.floor(u * w), w, au)) * 4;
      out[0] = px[o] / 255; out[1] = px[o + 1] / 255; out[2] = px[o + 2] / 255; out[3] = px[o + 3] / 255; return;
    }
    const x = u * w - 0.5, y = v * h - 0.5, x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
    const xa = wrapCoord(x0, w, au), xb = wrapCoord(x0 + 1, w, au), ya = wrapCoord(y0, h, av), yb = wrapCoord(y0 + 1, h, av);
    const o00 = (ya * w + xa) * 4, o10 = (ya * w + xb) * 4, o01 = (yb * w + xa) * 4, o11 = (yb * w + xb) * 4;
    for (let c = 0; c < 4; c++) out[c] = ((px[o00 + c] * (1 - fx) + px[o10 + c] * fx) * (1 - fy) + (px[o01 + c] * (1 - fx) + px[o11 + c] * fx) * fy) / 255;
  }

  // ---- vertex processing (fixed function) --------------------------------------------------------------------
  function material(dev) {
    const m = dev.material; if (!m) return {diffuse:[1, 1, 1, 1], ambient:[0, 0, 0, 0], emissive:[0, 0, 0, 0]};
    const d = new DataView(m.buffer, m.byteOffset, 68), v = o => [0, 1, 2, 3].map(i => d.getFloat32(o + i * 4, true));
    return {diffuse:v(0), ambient:v(16), emissive:v(48)};
  }
  function lights(dev) {
    const out = [];
    for (const [, l] of dev.lights ?? []) if (l.enabled) {
      const d = new DataView(l.def.buffer, l.def.byteOffset, 104), v = (o, n) => Array.from({length:n}, (_, i) => d.getFloat32(o + i * 4, true));
      out.push({type:d.getUint32(0, true), diffuse:v(4, 4), ambient:v(36, 4), position:v(52, 3), direction:v(64, 3), range:d.getFloat32(76, true),
        att:[d.getFloat32(84, true), d.getFloat32(88, true), d.getFloat32(92, true)]});
    }
    return out;
  }

  function draw(call) {
    if (r.enabled === false) return;
    stats.draws++; stats.primitives += call.primitiveCount;
    const dev = call.device; if (!dev.backBuffers) return;
    if (dev.pixelShader) note('pixel shader approximated by the fixed-function texture stages');
    if (call.type < 4 || call.type > 6) return skip('point/line primitives');
    const elements = vertexElements(dev);
    let program = null;
    if (dev.vertexShader) {
      const sd = dev.vertexShader.data;
      program = sd.program ??= parseShader(new Uint32Array(sd.code.buffer.slice(sd.code.byteOffset, sd.code.byteOffset + sd.code.byteLength)));
      if (!program.isVS) return skip('vertex shader slot holds a pixel shader');
      for (const u of program.unsupported) note(`vertex shader: ${u}`);
    }
    const posEl = elements.find(e => (e.usage === 0 || e.usage === 9) && e.index === 0);
    if (!posEl && !program) return skip('no position element');
    if (!program && elements.some(e => e.usage === 1 || e.usage === 2)) note('vertex blending (skinning) ignored');
    const rs = k => dev.renderStates?.get(k) ?? RS_DEFAULT[k] ?? 0;
    const tss = (stage, k) => dev.textureStageStates?.get(stage * 256 + k) ?? (k === TSS.COLOROP ? (stage ? 1 : 4) : k === TSS.ALPHAOP ? (stage ? 1 : 2) :
      k === TSS.COLORARG1 || k === TSS.ALPHAARG1 ? 2 : k === TSS.COLORARG2 || k === TSS.ALPHAARG2 ? 1 : k === TSS.TEXCOORDINDEX ? stage : 0);
    const samp = (stage, k) => dev.samplerStates?.get(stage * 256 + k) ?? (k <= 3 ? 1 : k === SAMP.MAGFILTER || k === SAMP.MINFILTER ? 1 : 0);

    // vertex fetch
    const streams = dev.streams ?? [];
    const sourceOf = el => {
      if (call.vertexData) return el.stream === 0 ? {base:call.vertexData, stride:call.stride} : null;
      const s = streams[el.stream]; return s?.vb ? {base:s.vb.data.base + s.offset, stride:s.stride} : null;
    };
    if (elements.some(e => !sourceOf(e))) return skip('missing vertex stream');
    const transformed = !program && posEl.usage === 9;
    const world = dev.transforms?.get(TS.WORLD) ?? IDENT, view = dev.transforms?.get(TS.VIEW) ?? IDENT, proj = dev.transforms?.get(TS.PROJECTION) ?? IDENT;
    const worldView = mul4(world, view), wvp = mul4(worldView, proj);
    const lit = !transformed && rs(RS.LIGHTING) && elements.some(e => e.usage === 3);
    const mat = material(dev), lightList = lit ? lights(dev) : [], ambient = color4(rs(RS.AMBIENT));
    const colorVertex = rs(RS.COLORVERTEX);
    const fogOn = rs(RS.FOGENABLE), fogTable = rs(RS.FOGTABLEMODE), fogVertex = rs(RS.FOGVERTEXMODE);
    const fogStart = bitsToFloat(rs(RS.FOGSTART)), fogEnd = bitsToFloat(rs(RS.FOGEND)), fogDensity = bitsToFloat(rs(RS.FOGDENSITY));
    const fogMode = fogTable || fogVertex;
    const fogFactor = z => {
      if (!fogOn || !fogMode) return 1;
      if (fogMode === 3) return Math.min(1, Math.max(0, (fogEnd - z) / ((fogEnd - fogStart) || 1)));
      const d = z * fogDensity; return Math.min(1, Math.max(0, fogMode === 1 ? Math.exp(-d) : Math.exp(-d * d)));
    };
    const cache = new Map();
    const vertex = i => {
      let v = cache.get(i); if (v) return v;
      const attr = {};
      for (const el of elements) {
        const src = sourceOf(el), raw = mem.readBytes(src.base + (call.vertexData || call.indexData || call.startIndex !== undefined ? i : (call.startVertex ?? 0) + i) * src.stride + el.offset, 16);
        const val = readElement(new DataView(raw.buffer, raw.byteOffset, raw.byteLength), 0, el.type);
        if (val) attr[`${el.usage}:${el.index}`] = val;
      }
      if (program) { // programmable vertex processing: inputs bound by dcl usage/index
        const inputs = new Map();
        for (const d of program.inputs) inputs.set(d.reg.num, attr[`${d.usage}:${d.index}`] ?? (d.usage === 10 ? [1, 1, 1, 1] : [0, 0, 0, 1]));
        const o = runVertexShader(program, inputs, {f:dev.vsConstF ?? new Float32Array(1024), i:dev.vsConstI, b:dev.vsConstB});
        const clamp = c => c.map(x => Math.min(1, Math.max(0, x)));
        const tex = [];
        for (let s = 0; s < 8; s++) tex.push(o.tex[tss(s, TSS.TEXCOORDINDEX) & 0xffff] ?? [0, 0, 0, 1]);
        v = {clip:o.pos, diffuse:clamp(o.color[0] ?? [1, 1, 1, 1]), specular:clamp(o.color[1] ?? [0, 0, 0, 0]), tex,
          fog:fogMode ? fogFactor(o.pos[3]) : o.fog !== null ? Math.min(1, Math.max(0, o.fog)) : 1, transformed:false};
        cache.set(i, v); return v;
      }
      const p = attr[`${posEl.usage}:0`];
      let clip, eyeZ = 0;
      if (transformed) clip = [p[0], p[1], p[2], p[3] || 1]; // screen space; the 4th component is RHW
      else { clip = xform([p[0], p[1], p[2], 1], wvp); eyeZ = xform([p[0], p[1], p[2], 1], worldView)[2]; }
      let diffuse = attr['10:0'] ?? [1, 1, 1, 1];
      if (lit) {
        const src = (k, vc) => (colorVertex && rs(k) === 1 ? (attr['10:0'] ?? vc) : colorVertex && rs(k) === 2 ? (attr['10:1'] ?? vc) : vc);
        const dm = src(RS.DIFFUSEMATERIALSOURCE, mat.diffuse), am = src(RS.AMBIENTMATERIALSOURCE, mat.ambient), em = src(RS.EMISSIVEMATERIALSOURCE, mat.emissive);
        const n = norm(xform([...attr['3:0'].slice(0, 3), 0], world)), wp = xform([p[0], p[1], p[2], 1], world);
        const sum = [0, 0, 0], amb = [...ambient];
        for (const l of lightList) {
          let dir, att = 1;
          if (l.type === 3) dir = norm(l.direction.map(x => -x));
          else { const d = [l.position[0] - wp[0], l.position[1] - wp[1], l.position[2] - wp[2]], dist = Math.hypot(...d); if (dist > l.range) continue; dir = d.map(x => x / (dist || 1)); att = 1 / ((l.att[0] + l.att[1] * dist + l.att[2] * dist * dist) || 1); }
          const ndl = Math.max(0, n[0] * dir[0] + n[1] * dir[1] + n[2] * dir[2]) * att;
          for (let c = 0; c < 3; c++) { sum[c] += l.diffuse[c] * ndl; amb[c] += l.ambient[c] * att; }
        }
        diffuse = [0, 1, 2].map(c => Math.min(1, em[c] + am[c] * amb[c] + dm[c] * sum[c])); diffuse.push(dm[3]);
      } else if (!transformed && !attr['10:0']) diffuse = colorVertex ? [1, 1, 1, 1] : mat.diffuse;
      const tex = [];
      for (let s = 0; s < 8; s++) {
        const index = tss(s, TSS.TEXCOORDINDEX); if (index >> 16) note('texture coordinate generation');
        let t = attr[`5:${index & 0xffff}`] ?? [0, 0, 0, 1];
        const flags = tss(s, TSS.TEXTURETRANSFORMFLAGS) & 0xff;
        if (flags) { const m = dev.transforms?.get(TS.TEXTURE0 + s) ?? IDENT; t = xform([t[0], t[1], flags >= 3 ? t[2] : 1, 1], m); if (flags === 2) t = [t[0], t[1], 0, 1]; }
        tex.push(t);
      }
      v = {clip, diffuse, specular:attr['10:1'] ?? [0, 0, 0, 0], tex, fog:transformed ? (attr['10:1']?.[3] ?? 1) : fogFactor(eyeZ), transformed};
      cache.set(i, v); return v;
    };

    // primitive assembly
    let idx = null;
    if (call.indexData || call.startIndex !== undefined) {
      const ib = call.indexData ? null : dev.indices; if (!call.indexData && !ib) return skip('no index buffer');
      const is32 = (call.indexFormat ?? ib.data.format) === 102, count = call.type === 4 ? call.primitiveCount * 3 : call.primitiveCount + 2;
      const raw = mem.readBytes(call.indexData ?? (ib.data.base + call.startIndex * (is32 ? 4 : 2)), count * (is32 ? 4 : 2)), dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
      idx = Array.from({length:count}, (_, i) => (is32 ? dv.getUint32(i * 4, true) : dv.getUint16(i * 2, true)) + (call.baseVertex ?? 0));
    }
    const at = k => (idx ? idx[k] : k);
    const t = bind(dev), vp = viewportOf(dev, t);
    const state = {
      t, vp, cull:rs(RS.CULLMODE), zEnable:rs(RS.ZENABLE) && !!t.depthOf, zWrite:rs(RS.ZWRITEENABLE), zFunc:rs(RS.ZFUNC),
      alphaTest:rs(RS.ALPHATESTENABLE), alphaRef:(rs(RS.ALPHAREF) & 255) / 255, alphaFunc:rs(RS.ALPHAFUNC),
      blend:rs(RS.ALPHABLENDENABLE), src:rs(RS.SRCBLEND), dst:rs(RS.DESTBLEND), writeMask:rs(RS.COLORWRITEENABLE),
      fog:!!fogOn, fogColor:color4(rs(RS.FOGCOLOR)), tfactor:color4(rs(RS.TEXTUREFACTOR)),
      stages:[],
    };
    for (let s = 0; s < 8; s++) {
      const colorOp = tss(s, TSS.COLOROP); if (colorOp === 1) break;
      const texObj = dev.textures?.[s]?.data;
      state.stages.push({colorOp, alphaOp:tss(s, TSS.ALPHAOP), c1:tss(s, TSS.COLORARG1), c2:tss(s, TSS.COLORARG2), c0:tss(s, TSS.COLORARG0),
        a1:tss(s, TSS.ALPHAARG1), a2:tss(s, TSS.ALPHAARG2), a0:tss(s, TSS.ALPHAARG0), result:tss(s, TSS.RESULTARG), tex:texObj,
        sampler:{addressU:samp(s, SAMP.ADDRESSU), addressV:samp(s, SAMP.ADDRESSV), linear:samp(s, SAMP.MAGFILTER) === 2 || samp(s, SAMP.MINFILTER) === 2, mip:samp(s, SAMP.MIPFILTER)}});
    }
    if (rs(RS.STENCILENABLE)) note('stencil test ignored');
    const n = call.primitiveCount;
    for (let i = 0; i < n; i++) {
      let tri;
      if (call.type === 4) tri = [at(i * 3), at(i * 3 + 1), at(i * 3 + 2)];
      else if (call.type === 5) tri = i & 1 ? [at(i + 1), at(i), at(i + 2)] : [at(i), at(i + 1), at(i + 2)];
      else tri = [at(0), at(i + 1), at(i + 2)];
      if (tri[0] === tri[1] || tri[1] === tri[2] || tri[0] === tri[2]) continue; // degenerate strip joints
      triangle(tri.map(vertex), state);
    }
  }

  // ---- clipping, setup and rasterisation ----------------------------------------------------------------------
  const lerpV = (a, b, s) => ({clip:a.clip.map((x, i) => x + (b.clip[i] - x) * s), diffuse:a.diffuse.map((x, i) => x + (b.diffuse[i] - x) * s),
    specular:a.specular.map((x, i) => x + (b.specular[i] - x) * s), tex:a.tex.map((t, k) => t.map((x, i) => x + (b.tex[k][i] - x) * s)), fog:a.fog + (b.fog - a.fog) * s, transformed:a.transformed});
  function clipPolygon(poly, dist) {
    const out = [];
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length], da = dist(a), db = dist(b);
      if (da >= 0) out.push(a);
      if ((da >= 0) !== (db >= 0)) out.push(lerpV(a, b, da / (da - db)));
    }
    return out;
  }
  function triangle(vs, st) {
    let poly = vs;
    if (!vs[0].transformed) {
      poly = clipPolygon(poly, v => v.clip[2]);              // near: z >= 0
      if (poly.length >= 3) poly = clipPolygon(poly, v => v.clip[3] - v.clip[2]); // far: z <= w
      if (poly.length < 3) return;
    }
    const vp = st.vp, scr = poly.map(v => {
      if (v.transformed) return {x:v.clip[0], y:v.clip[1], z:v.clip[2], iw:v.clip[3], v};
      const iw = 1 / v.clip[3];
      return {x:vp.x + (v.clip[0] * iw + 1) * 0.5 * vp.w, y:vp.y + (1 - v.clip[1] * iw) * 0.5 * vp.h, z:vp.minZ + v.clip[2] * iw * (vp.maxZ - vp.minZ), iw, v};
    });
    for (let k = 1; k + 1 < scr.length; k++) rasterize(scr[0], scr[k], scr[k + 1], st);
  }
  const difv = new Float32Array(4), resv = new Float32Array(4), tmp = new Float32Array(4), cur = new Float32Array(4), texc = new Float32Array(4), arg = [new Float32Array(4), new Float32Array(4), new Float32Array(4)], temp = new Float32Array(4);
  function rasterize(a, b, c, st) {
    const area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    if (Math.abs(area) < 1e-9) return;
    if ((st.cull === 3 && area < 0) || (st.cull === 2 && area > 0)) return;
    stats.triangles++;
    const t = st.t, W = t.width, H = t.height;
    const minX = Math.max(0, st.vp.x, Math.floor(Math.min(a.x, b.x, c.x))), maxX = Math.min(W - 1, st.vp.x + st.vp.w - 1, Math.ceil(Math.max(a.x, b.x, c.x)));
    const minY = Math.max(0, st.vp.y, Math.floor(Math.min(a.y, b.y, c.y))), maxY = Math.min(H - 1, st.vp.y + st.vp.h - 1, Math.ceil(Math.max(a.y, b.y, c.y)));
    if (minX > maxX || minY > maxY) return;
    // per-triangle mip level from texel/pixel area ratio of stage 0..n
    const levels = st.stages.map(s => {
      if (!s.tex || !s.tex.levels) return 0;
      const l0 = s.tex.levels[0], du1 = (b.v.tex[0][0] - a.v.tex[0][0]) * l0.width, dv1 = (b.v.tex[0][1] - a.v.tex[0][1]) * l0.height;
      const du2 = (c.v.tex[0][0] - a.v.tex[0][0]) * l0.width, dv2 = (c.v.tex[0][1] - a.v.tex[0][1]) * l0.height;
      const texArea = Math.abs(du1 * dv2 - du2 * dv1), lod = s.sampler.mip ? 0.5 * Math.log2(Math.max(1e-6, texArea / Math.abs(area))) : 0;
      return Math.max(0, Math.min(s.tex.levels.length - 1, Math.round(lod)));
    });
    const images = st.stages.map((s, i) => (s.tex ? textureLevel(s.tex, s.tex.renderTarget ? 0 : levels[i]) : null));
    const depth = t.depthOf?.depth, color = t.color, inv = 1 / area;
    const vs = [a, b, c], aw = vs.map(p => p.iw);
    const dif = difv, res = resv;
    const ad = a.v.diffuse, bd = b.v.diffuse, cd = c.v.diffuse, at_ = a.v.tex, bt_ = b.v.tex, ct_ = c.v.tex;
    // per-stage helpers, created once per triangle (they read the per-pixel arrays dif/cur/texc/temp)
    const fetch = (code, out) => {
      const which = code & 15;
      const srcv = which === 0 ? dif : which === 1 ? cur : which === 2 ? texc : which === 3 ? st.tfactor : which === 5 ? temp : [0, 0, 0, 0];
      for (let k = 0; k < 4; k++) out[k] = srcv[k];
      if (code & 0x20) out[0] = out[1] = out[2] = out[3]; // ALPHAREPLICATE
      if (code & 0x10) for (let k = 0; k < 4; k++) out[k] = 1 - out[k]; // COMPLEMENT
    };
    const op = (o, x, y, z0, k, alphaSrc) => {
      switch (o) {
        case 2: return x[k]; case 3: return y[k]; case 4: return x[k] * y[k]; case 5: return Math.min(1, 2 * x[k] * y[k]); case 6: return Math.min(1, 4 * x[k] * y[k]);
        case 7: return Math.min(1, x[k] + y[k]); case 8: return Math.min(1, Math.max(0, x[k] + y[k] - 0.5)); case 10: return Math.max(0, x[k] - y[k]);
        case 11: return Math.min(1, x[k] + y[k] - x[k] * y[k]);
        case 12: return x[k] * dif[3] + y[k] * (1 - dif[3]); case 13: return x[k] * texc[3] + y[k] * (1 - texc[3]);
        case 14: return x[k] * st.tfactor[3] + y[k] * (1 - st.tfactor[3]); case 16: return x[k] * cur[3] + y[k] * (1 - cur[3]);
        case 24: return Math.min(1, Math.max(0, 4 * ((x[0] - 0.5) * (y[0] - 0.5) + (x[1] - 0.5) * (y[1] - 0.5) + (x[2] - 0.5) * (y[2] - 0.5))));
        case 25: return Math.min(1, z0[k] + x[k] * y[k]); case 26: return z0[k] * x[k] + (1 - z0[k]) * y[k];
        default: note(`texture op ${o}`); return x[k] * y[k];
      }
    };
    // Edge functions are linear in px: per row, only the span where all three are >= 0 is visited.
    const A0 = (b.y - c.y) * inv, A1 = (c.y - a.y) * inv, A2 = -A0 - A1;
    for (let y = minY; y <= maxY; y++) {
      const py = y + 0.5;
      const B0 = (b.x * (c.y - py) - c.x * (b.y - py)) * inv, B1 = (c.x * (a.y - py) - a.x * (c.y - py)) * inv, B2 = 1 - B0 - B1;
      let lo = minX + 0.5, hi = maxX + 0.5;
      for (const [A, B] of [[A0, B0], [A1, B1], [A2, B2]]) {
        if (Math.abs(A) < 1e-12) { if (B < -1e-9) { lo = 1; hi = 0; } continue; }
        const r = -B / A;
        if (A > 0) lo = Math.max(lo, r - 1e-6); else hi = Math.min(hi, r + 1e-6);
      }
      const x0 = Math.max(minX, Math.ceil(lo - 0.5)), x1 = Math.min(maxX, Math.floor(hi - 0.5));
      for (let x = x0; x <= x1; x++) {
      const px = x + 0.5;
      let w0 = ((b.x - px) * (c.y - py) - (c.x - px) * (b.y - py)) * inv, w1 = ((c.x - px) * (a.y - py) - (a.x - px) * (c.y - py)) * inv, w2 = 1 - w0 - w1;
      if (w0 < 0 || w1 < 0 || w2 < 0) continue;
      const z = w0 * a.z + w1 * b.z + w2 * c.z, i = y * W + x;
      if (st.zEnable && depth) {
        const d = depth[i], f = st.zFunc;
        const pass = f === 8 || (f === 4 && z <= d) || (f === 2 && z < d) || (f === 7 && z >= d) || (f === 5 && z > d) || (f === 3 && z === d) || (f === 6 && z !== d);
        if (!pass) continue;
      }
      // perspective-correct weights
      const pw0 = w0 * aw[0], pw1 = w1 * aw[1], pw2 = w2 * aw[2], ps = 1 / (pw0 + pw1 + pw2);
      const q0 = pw0 * ps, q1 = pw1 * ps, q2 = pw2 * ps;
      for (let k = 0; k < 4; k++) dif[k] = q0 * ad[k] + q1 * bd[k] + q2 * cd[k];
      cur.set(dif); temp.fill(0);
      for (let s = 0; s < st.stages.length; s++) {
        const stg = st.stages[s];
        if (images[s]) {
          const ta = at_[s], tb = bt_[s], tc = ct_[s], u = q0 * ta[0] + q1 * tb[0] + q2 * tc[0], v = q0 * ta[1] + q1 * tb[1] + q2 * tc[1];
          sample(images[s], u, v, stg.sampler, texc);
        } else texc.fill(1);
        fetch(stg.c1, arg[0]); fetch(stg.c2, arg[1]); fetch(stg.c0, arg[2]);
        res.fill(0);
        for (let k = 0; k < 3; k++) res[k] = op(stg.colorOp, arg[0], arg[1], arg[2], k);
        fetch(stg.a1, arg[0]); fetch(stg.a2, arg[1]); fetch(stg.a0, arg[2]);
        res[3] = stg.alphaOp === 1 ? cur[3] : op(stg.alphaOp, arg[0], arg[1], arg[2], 3);
        if (stg.result === 5) temp.set(res); else cur.set(res);
      }
      // specular add (D3DRS_SPECULARENABLE is not tracked separately; vertex specular is usually zero)
      let R = cur[0], G = cur[1], B = cur[2], A = cur[3];
      if (st.alphaTest) {
        const f = st.alphaFunc, ref = st.alphaRef;
        const pass = f === 8 || (f === 7 && A >= ref) || (f === 5 && A > ref) || (f === 4 && A <= ref) || (f === 2 && A < ref) || (f === 3 && A === ref) || (f === 6 && A !== ref);
        if (!pass) continue;
      }
      if (st.fog) { const fg = q0 * a.v.fog + q1 * b.v.fog + q2 * c.v.fog; R = R * fg + st.fogColor[0] * (1 - fg); G = G * fg + st.fogColor[1] * (1 - fg); B = B * fg + st.fogColor[2] * (1 - fg); }
      const o = i * 4;
      if (st.blend) {
        const dr = color[o] / 255, dg = color[o + 1] / 255, db = color[o + 2] / 255, da = color[o + 3] / 255;
        const sR = R, sG = G, sB = B, sA = A;
        R = sR * bf(st.src, 0, sR, sG, sB, sA, dr, dg, db, da) + dr * bf(st.dst, 0, sR, sG, sB, sA, dr, dg, db, da);
        G = sG * bf(st.src, 1, sR, sG, sB, sA, dr, dg, db, da) + dg * bf(st.dst, 1, sR, sG, sB, sA, dr, dg, db, da);
        B = sB * bf(st.src, 2, sR, sG, sB, sA, dr, dg, db, da) + db * bf(st.dst, 2, sR, sG, sB, sA, dr, dg, db, da);
        A = sA * bf(st.src, 3, sR, sG, sB, sA, dr, dg, db, da) + da * bf(st.dst, 3, sR, sG, sB, sA, dr, dg, db, da);
      }
      const m = st.writeMask;
      if (m & 1) color[o] = R * 255; if (m & 2) color[o + 1] = G * 255; if (m & 4) color[o + 2] = B * 255; if (m & 8) color[o + 3] = A * 255;
      if (st.zEnable && depth && st.zWrite) depth[i] = z;
      stats.pixels++;
    }
    }
  }
  return r;
}

// Shared with the WebGL renderer (src/webgl-renderer.js).
export {RS, TSS, SAMP, TS, RS_DEFAULT, bitsToFloat, color4, IDENT, mul4, vertexElements, readElement};
