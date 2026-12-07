// WebGL2 renderer for the Direct3D 9 device layer (src/d3d9-device.js): same interface as the software
// renderer (attach, clear, draw, present), but rasterization, fixed-function transform & lighting, texture
// stages, blending, depth and stencil run on the GPU.
//
// Conventions:
//  - Every render target, including the back buffer, is an FBO texture stored top row first (like D3D):
//    vertex shaders flip clip-space Y, so render-target textures sample with the same (u,v) as uploaded ones.
//    Present blits the back buffer flipped into the canvas and hands it out as an ImageBitmap.
//  - D3D9 samples pixel centres at integer coordinates: geometry is moved half a pixel in the vertex shader.
//  - D3D clip z is [0,w]; GL expects [-w,w].
//  - Vertex and index buffers have persistent GPU copies, re-uploaded in the byte ranges Lock marked dirty;
//    draws from user pointers (*UP) upload per draw. GL state, samplers and uniforms are cached.
//  - Programs are generated per combination of what changes the shader code (texture stages, mode, lighting,
//    alpha test, game vertex shader) and cached; cheaper toggles are uniforms.
//  - The game's vertex shaders (D3D bytecode) are translated to GLSL (src/shader-glsl.js), with the CPU
//    interpreter (src/shader-vm.js) as fallback; pixel shaders are approximated by the fixed-function stages.
import {RS, TSS, SAMP, TS, RS_DEFAULT, bitsToFloat, IDENT, vertexElements, readElement, decodeTexture} from './soft-renderer.js';
import {parseShader, runVertexShader} from './shader-vm.js';
import {translateVertexShader} from './shader-glsl.js';

const RSX = {SPECULARENABLE:29, ZBIAS:47, STENCILENABLE:52, STENCILFAIL:53, STENCILZFAIL:54, STENCILPASS:55, STENCILFUNC:56, STENCILREF:57,
  STENCILMASK:58, STENCILWRITEMASK:59, NORMALIZENORMALS:143, SPECULARMATERIALSOURCE:146, BLENDOP:171, SCISSORTESTENABLE:174,
  SLOPESCALEDEPTHBIAS:175, DEPTHBIAS:176, TWOSIDEDSTENCILMODE:185, CCW_STENCILFAIL:186, CCW_STENCILZFAIL:187, CCW_STENCILPASS:188, CCW_STENCILFUNC:189};
const DXT = {0x31545844:'DXT1', 0x32545844:'DXT3', 0x33545844:'DXT3', 0x34545844:'DXT5', 0x35545844:'DXT5'};
const MAX_STAGES = 4;

export function createWebGLRenderer(canvas, {onPresent = null, profile = false, gpuVertexShaders = true, shadows = false} = {}) {
  const gl = canvas.getContext('webgl2', {antialias:false, depth:false, stencil:false, alpha:false, premultipliedAlpha:false, preserveDrawingBuffer:false});
  if (!gl) throw new Error('WebGL2 no disponible');
  const shadowsEnabled = !!shadows;
  const s3tc = gl.getExtension('WEBGL_compressed_texture_s3tc');
  const aniso = gl.getExtension('EXT_texture_filter_anisotropic');
  let mem = null, u8 = null;
  const stats = {clears:0, draws:0, primitives:0, presents:0, programs:0, textureUploads:0, cpuVertexShaderDraws:0, cpuVertices:0, gpuVertexShaderDraws:0, bufferBytes:0, skipped:0, unsupported:{},
    ms:{draw:0, cpuVS:0, clear:0, present:0}};
  const note = f => { stats.unsupported[f] = (stats.unsupported[f] ?? 0) + 1; };
  // optional timing of the renderer's own JS work (WebGL calls are asynchronous: this is CPU submission time)
  const timed = (name, fn) => profile ? function (...a) { const t = performance.now(); try { return fn(...a); } finally { stats.ms[name] += performance.now() - t; } } : fn;
  const r = {name:'WebGL2 (GPU)', stats, width:0, height:0, gl,
    attach(api) { mem = api.mem; u8 = api.mem.u8 ?? null; },
    clear:timed('clear', clear), draw:timed('draw', draw), present:timed('present', present), readTarget};

  // ---------------------------------------------------------------- resources
  const textures = new WeakMap();   // D3D texture data -> {tex, version, rt}
  const targets = new WeakMap();    // D3D surface data -> {tex, w, h}
  const depths = new WeakMap();     // D3D depth surface data -> renderbuffer
  const fbos = new Map();           // "colorId:depthId" -> fbo
  let nextId = 1; const ids = new WeakMap(); const idOf = o => { let i = ids.get(o); if (!i) ids.set(o, i = nextId++); return i; };
  const guestBytes = (addr, n) => u8 ? u8.subarray(addr, addr + n) : mem.readBytes(addr, n);

  function rtTexture(w, h) {
    const t = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, t); boundTex[activeUnit] = t;
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    return t;
  }
  // GL texture holding a render-target surface (back buffer, offscreen surface or level 0 of a texture)
  function targetOf(surf) {
    if (surf.container) {
      const c = surf.container.data;
      let e = textures.get(c);
      if (!e || !e.rt || e.w !== c.width || e.h !== c.height) {
        e = {tex:rtTexture(c.width, c.height), version:-1, rt:true, w:c.width, h:c.height, id:nextId++};
        textures.set(c, e);
      }
      return {tex:e.tex, w:c.width, h:c.height, id:e.id};
    }
    let t = targets.get(surf);
    if (!t || t.w !== surf.width || t.h !== surf.height) {
      t = {tex:rtTexture(surf.width, surf.height), w:surf.width, h:surf.height, id:nextId++};
      targets.set(surf, t);
    }
    return {tex:t.tex, w:t.w, h:t.h, id:t.id};
  }
  function depthOf(ds, w, h) {
    if (!ds) return null;
    let d = depths.get(ds);
    if (!d || d.w !== ds.width || d.h !== ds.height) {
      const rb = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
      gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH24_STENCIL8, ds.width, ds.height);
      d = {rb, w:ds.width, h:ds.height, id:nextId++};
      depths.set(ds, d);
    }
    return d;
  }
  let boundKey = null, boundTarget = null;
  function fboFor(color, depth, key = `${color.id}:${depth && depth.w === color.w && depth.h === color.h ? depth.id : 0}`) {
    if (!color || !color.tex) return null;
    let fbo = fbos.get(key);
    if (!fbo) {
      fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color.tex, 0);
      if (depth && depth.w === color.w && depth.h === color.h) {
        gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_STENCIL_ATTACHMENT, gl.RENDERBUFFER, depth.rb);
      }
      fbos.set(key, fbo); boundKey = key;
    }
    return fbo;
  }
  let lastRT = null, lastDS = null;
  function bindTarget(dev) {
    const rt = (dev.renderTargets?.[0] ?? dev.backBuffers[0]).data;
    const dsSurf = (dev.depthStencil ?? dev.autoDepth)?.data;
    if (rt === lastRT && dsSurf === lastDS && boundKey !== null && boundTarget) return boundTarget;
    lastRT = rt; lastDS = dsSurf;
    const color = targetOf(rt);
    const depth = dsSurf && dsSurf.width === color.w && dsSurf.height === color.h ? depthOf(dsSurf) : null;
    const validDepth = depth && depth.w === color.w && depth.h === color.h ? depth : null;
    const key = `${color.id}:${validDepth?.id ?? 0}`;
    const fbo = fboFor(color, validDepth, key);
    if (boundKey !== key) { gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); boundKey = key; }
    boundTarget = {color, depth:validDepth, isBack:rt === dev.backBuffers[0].data};
    return boundTarget;
  }
  function viewportOf(dev, t) {
    const v = dev.viewport; // SetViewport stores a new array each time: parse it once
    if (!v) return (t.fullViewport ??= {x:0, y:0, w:t.color.w, h:t.color.h, minZ:0, maxZ:1});
    if (v.parsed) return v.parsed;
    const d = new DataView(v.buffer, v.byteOffset, 24);
    return (v.parsed = {x:d.getUint32(0, true), y:d.getUint32(4, true), w:d.getUint32(8, true), h:d.getUint32(12, true), minZ:d.getFloat32(16, true), maxZ:d.getFloat32(20, true)});
  }

  // textures uploaded from guest memory, re-uploaded when LockRect bumps the version
  function textureOf(tdata) {
    let e = textures.get(tdata);
    if (e?.rt) return e.tex;
    if (e && e.version === (tdata.version ?? 0)) return e.tex;
    if (!tdata.levels || !tdata.base) return null;
    if (!e) { e = {tex:gl.createTexture(), version:-1}; textures.set(tdata, e); }
    e.version = tdata.version ?? 0;
    gl.bindTexture(gl.TEXTURE_2D, e.tex); boundTex[activeUnit] = e.tex;
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const fmt = tdata.format, levels = tdata.levels;
    let uploaded = 0;
    // all levels compressed or all decoded (mixing formats makes the texture incomplete)
    const compressed = !!(DXT[fmt] && s3tc && levels[0].width % 4 === 0 && levels[0].height % 4 === 0);
    for (let i = 0; i < levels.length; i++) {
      const l = levels[i], bytes = guestBytes(tdata.base + l.offset, l.size);
      if (compressed) {
        const f = DXT[fmt] === 'DXT1' ? s3tc.COMPRESSED_RGBA_S3TC_DXT1_EXT : DXT[fmt] === 'DXT3' ? s3tc.COMPRESSED_RGBA_S3TC_DXT3_EXT : s3tc.COMPRESSED_RGBA_S3TC_DXT5_EXT;
        gl.compressedTexImage2D(gl.TEXTURE_2D, i, f, l.width, l.height, 0, bytes);
      } else {
        const px = decodeTexture(fmt, l.width, l.height, bytes.slice());
        if (!px) { if (i === 0) note(`texture format 0x${fmt.toString(16)}`); break; }
        gl.texImage2D(gl.TEXTURE_2D, i, gl.RGBA8, l.width, l.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
      }
      uploaded++;
    }
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, Math.max(0, uploaded - 1));
    stats.textureUploads++;
    return uploaded ? e.tex : null;
  }

  // ---------------------------------------------------------------- programs
  const programs = new Map(), vsTranslations = new Map(); // shader id -> translateVertexShader() result
  const ATTR = {pos:0, normal:1, diffuse:2, specular:3, tex:4}; // tex0..7 -> 4..11

  function argExpr(code, alpha) {
    const base = ['vDiffuse', 'cur', 'tex', 'uTFactor', 'vSpecular', 'tmp', 'vec4(0.0)', 'vec4(0.0)'][code & 7] ?? 'vec4(0.0)';
    let e = base;
    if (code & 0x10) e = `(vec4(1.0) - ${e})`;
    if (code & 0x20) e = `vec4((${e}).a)`;
    return e;
  }
  function opExpr(op) { // x = arg1, y = arg2, z = arg0
    switch (op) {
      case 2: return 'x'; case 3: return 'y'; case 4: return 'x * y'; case 5: return 'x * y * 2.0'; case 6: return 'x * y * 4.0';
      case 7: return 'x + y'; case 8: return 'x + y - 0.5'; case 9: return '(x + y - 0.5) * 2.0'; case 10: return 'x - y';
      case 11: return 'x + y - x * y'; case 12: return 'mix(y, x, vDiffuse.a)'; case 13: return 'mix(y, x, tex.a)';
      case 14: return 'mix(y, x, uTFactor.a)'; case 15: return 'x + y * (1.0 - tex.a)'; case 16: return 'mix(y, x, cur.a)';
      case 17: return 'x'; case 18: return 'vec4(x.rgb + x.a * y.rgb, x.a)'; case 19: return 'vec4(x.rgb * y.rgb + x.a, x.a * y.a)';
      case 20: return 'vec4((1.0 - x.a) * y.rgb + x.rgb, x.a)'; case 21: return 'vec4((1.0 - x.rgb) * y.rgb + x.a, x.a)';
      case 24: return 'vec4(clamp(4.0 * dot(x.rgb - 0.5, y.rgb - 0.5), 0.0, 1.0))';
      case 25: return 'z + x * y'; case 26: return 'mix(y, x, z)';
      default: note(`texture op ${op}`); return 'x * y';
    }
  }

  // The game's own vertex shader, translated to GLSL (src/shader-glsl.js), followed by the same output
  // conventions as the CPU path ('clip' mode): D3D clip space -> GL, colours clamped, fog in specular alpha.
  function d3dVertexSource(k) {
    const st = k.stages, t = vsTranslations.get(k.vs);
    return `#version 300 es
precision highp float; precision highp int;
${t.inputs.map(i => `layout(location=${i.num}) in vec4 a_v${i.num};`).join('\n')}
uniform vec4 c[256]; uniform ivec4 ci[16]; uniform int cb[16];
uniform vec2 uHalf; uniform vec4 uFog; uniform int uFogSrc;
out vec4 vDiffuse; out vec4 vSpecular; out float vFog;
${st.map((_, i) => `out vec4 vTex${i};`).join('\n')}
void main() {
  vec4 oPos = vec4(0.0, 0.0, 0.0, 1.0), oD[2], oT[8]; float oFog = 0.0; bool fogSet = false;
  oD[0] = vec4(1.0); oD[1] = vec4(0.0); for (int i = 0; i < 8; i++) oT[i] = vec4(0.0, 0.0, 0.0, 1.0);
${t.inputs.map(i => `  vec4 v${i.num} = a_v${i.num}${(k.vsBgra >> i.num) & 1 ? '.zyxw' : ''};`).join('\n')}
${t.source}
  if (fogSet) oD[1].w = oFog;
  vec4 clip = oPos; float eyeZ = clip.w; clip.z = clip.z * 2.0 - clip.w; clip.y = -clip.y; clip.xy += uHalf * clip.w;
  gl_Position = clip; gl_PointSize = 1.0;
  vDiffuse = clamp(oD[0], 0.0, 1.0); vSpecular = clamp(oD[1], 0.0, 1.0);
${st.map((_, i) => `  vTex${i} = oT[${k.vsTex[i] & 7}];`).join('\n')}
${FOG_VS}}
`;
  }

  function buildProgram(k) {
    const st = k.stages;
    const vs = k.mode === 'vs' ? d3dVertexSource(k) : ffVertexSource(k);
    return linkProgram(k, st, vs);
  }
  function ffVertexSource(k) {
    const st = k.stages;
    let vs = `#version 300 es
precision highp float;
layout(location=0) in vec4 aPos;
layout(location=1) in vec3 aNormal;
layout(location=2) in vec4 aDiffuse;
layout(location=3) in vec4 aSpecular;
${Array.from({length:8}, (_, i) => `layout(location=${4 + i}) in vec4 aTex${i};`).join('\n')}
uniform mat4 uWVP, uWorld, uWorldView, uView;
uniform mat4 uTexMat[${MAX_STAGES}];
uniform vec4 uViewport; uniform vec2 uDepth, uHalf;
uniform vec4 uMatDiffuse, uMatAmbient, uMatEmissive, uAmbient;
uniform int uNumLights;
uniform ivec4 uLightType[8 / 4 + 1];
uniform vec4 uLightDiffuse[8], uLightAmbient[8], uLightPos[8], uLightDir[8], uLightAtt[8];
uniform vec4 uFog; // start, end, density, mode
uniform int uFogSrc; uniform vec2 uBgra; uniform ivec3 uMatSrc; // BGRA vertex colours; material sources: 0 material, 1 diffuse, 2 specular
out vec4 vDiffuse; out vec4 vSpecular; out float vFog;
${st.map((_, i) => `out vec4 vTex${i};`).join('\n')}
vec4 tc(int i) {
  ${Array.from({length:8}, (_, i) => `if (i == ${i}) return aTex${i};`).join(' ')}
  return vec4(0.0, 0.0, 0.0, 1.0);
}
void main() {
  vec4 clip; float eyeZ = 0.0; vec3 viewPos = vec3(0.0), viewN = vec3(0.0, 0.0, 1.0);
`;
    if (k.mode === 'pretransformed') vs += `
  float w = aPos.w != 0.0 ? 1.0 / aPos.w : 1.0;
  float zr = uDepth.y > uDepth.x ? (aPos.z - uDepth.x) / (uDepth.y - uDepth.x) : aPos.z;
  vec3 ndc = vec3((aPos.x + 0.5 - uViewport.x) / uViewport.z * 2.0 - 1.0, (aPos.y + 0.5 - uViewport.y) / uViewport.w * 2.0 - 1.0, zr * 2.0 - 1.0);
  clip = vec4(ndc * w, w);
`;
    else if (k.mode === 'clip') vs += `
  clip = aPos; eyeZ = aPos.w; clip.z = clip.z * 2.0 - clip.w; clip.y = -clip.y; clip.xy += uHalf * clip.w;
`;
    else vs += `
  clip = uWVP * vec4(aPos.xyz, 1.0); eyeZ = (uWorldView * vec4(aPos.xyz, 1.0)).z;
  viewPos = (uWorldView * vec4(aPos.xyz, 1.0)).xyz; viewN = normalize((uWorldView * vec4(aNormal, 0.0)).xyz);
  clip.z = clip.z * 2.0 - clip.w; clip.y = -clip.y; clip.xy += uHalf * clip.w;
`;
    vs += `  gl_Position = clip; gl_PointSize = 1.0;\n`;
    // absent colour attributes read their constant defaults (diffuse 1, specular 0)
    vs += `  vec4 vcol = mix(aDiffuse, aDiffuse.zyxw, uBgra.x), vspec = mix(aSpecular, aSpecular.zyxw, uBgra.y);\n`;
    if (k.mode === 'clip') vs += `  vDiffuse = clamp(aDiffuse, 0.0, 1.0); vSpecular = clamp(aSpecular, 0.0, 1.0);\n`;
    else if (k.lighting) {
      vs += `
  vec4 dm = uMatSrc.x == 1 ? vcol : uMatSrc.x == 2 ? vspec : uMatDiffuse;
  vec4 am = uMatSrc.y == 1 ? vcol : uMatSrc.y == 2 ? vspec : uMatAmbient;
  vec4 em = uMatSrc.z == 1 ? vcol : uMatSrc.z == 2 ? vspec : uMatEmissive;
  vec3 wp = (uWorld * vec4(aPos.xyz, 1.0)).xyz, n = normalize((uWorld * vec4(aNormal, 0.0)).xyz);
  vec3 sumD = vec3(0.0), sumA = uAmbient.rgb;
  for (int i = 0; i < 8; i++) {
    if (i >= uNumLights) break;
    int t = uLightType[i / 4][i % 4];
    vec3 L; float att = 1.0;
    if (t == 3) L = normalize(-uLightDir[i].xyz);
    else { vec3 d = uLightPos[i].xyz - wp; float dist = length(d); if (dist > uLightPos[i].w) continue; L = d / max(dist, 1e-6);
      att = 1.0 / max(uLightAtt[i].x + uLightAtt[i].y * dist + uLightAtt[i].z * dist * dist, 1e-6); }
    sumD += uLightDiffuse[i].rgb * max(dot(n, L), 0.0) * att; sumA += uLightAmbient[i].rgb * att;
  }
  vDiffuse = vec4(clamp(em.rgb + am.rgb * sumA + dm.rgb * sumD, 0.0, 1.0), clamp(dm.a, 0.0, 1.0));
  vSpecular = vec4(0.0, 0.0, 0.0, vspec.a);
`;
    } else vs += `  vDiffuse = vcol; vSpecular = vspec;\n`;
    // texture coordinates
    st.forEach((s, i) => {
      if (k.mode === 'clip') { vs += `  vTex${i} = aTex${i};\n`; return; }
      let t = `tc(${s.tci & 7})`;
      const gen = s.tci >> 16;
      if (gen === 1) t = 'vec4(viewN, 1.0)'; else if (gen === 2) t = 'vec4(viewPos, 1.0)';
      else if (gen === 3) t = 'vec4(reflect(normalize(viewPos), viewN), 1.0)';
      if (s.ttf & 0xff) {
        const inCoord = gen !== 0 ? t : `vec4(${t}.xy, ${(s.ttf & 0xff) >= 3 ? `${t}.z` : '1.0'}, 1.0)`;
        t = `(uTexMat[${i}] * ${inCoord})`;
      }
      vs += `  vTex${i} = ${t};\n`;
    });
    vs += FOG_VS + '}\n';
    return vs;
  }

  const FOG_VS = `  // fog factor (uFogSrc): 0 none, 1 from eye depth (vertex or table fog), 2 from specular alpha
  if (uFogSrc == 1) {
    float fz = abs(eyeZ), f = 1.0;
    if (uFog.w == 3.0) f = clamp((uFog.y - fz) / max(uFog.y - uFog.x, 1e-6), 0.0, 1.0);
    else if (uFog.w == 1.0) f = exp(-fz * uFog.z); else f = exp(-(fz * uFog.z) * (fz * uFog.z));
    vFog = f;
  } else vFog = uFogSrc == 2 ? vSpecular.a : 1.0;
`;
  function linkProgram(k, st, vs) {
    let fs = `#version 300 es
precision highp float;
in vec4 vDiffuse; in vec4 vSpecular; in float vFog;
${st.map((_, i) => `in vec4 vTex${i}; uniform sampler2D uTex${i};`).join('\n')}
uniform vec4 uTFactor, uFogColor; uniform float uAlphaRef, uSpecAdd; uniform int uAlphaFunc;
out vec4 outColor;
void main() {
  vec4 cur = vDiffuse, tmp = vec4(0.0), tex = vec4(1.0), x, y, z, res;
`;
    st.forEach((s, i) => {
      if (!s.hasTex) {
        fs += '  tex = vec4(1.0);\n';
      } else if (s.projected || s.border) {
        const div = (s.ttf & 0xff) === 4 ? `vTex${i}.w` : `vTex${i}.z`;
        fs += `  float div${i} = ${s.projected ? div : '1.0'};\n`;
        if (s.projected) {
          fs += `  if (div${i} <= 0.0001) discard;\n`;
        }
        fs += `  vec2 uv${i} = vTex${i}.xy / div${i};\n`;
        if (s.projected) {
          fs += `  if (uv${i}.x < 0.0 || uv${i}.x > 1.0 || uv${i}.y < 0.0 || uv${i}.y > 1.0) discard;\n`;
          fs += `  tex = texture(uTex${i}, uv${i});\n`;
        } else {
          fs += `  if (uv${i}.x < 0.0 || uv${i}.x > 1.0 || uv${i}.y < 0.0 || uv${i}.y > 1.0) {\n`;
          fs += `    tex = vec4(0.0);\n`;
          fs += `  } else {\n`;
          fs += `    tex = texture(uTex${i}, uv${i});\n`;
          fs += `  }\n`;
        }
      } else {
        fs += `  tex = texture(uTex${i}, vTex${i}.xy);\n`;
      }
      fs += `  x = ${argExpr(s.c1)}; y = ${argExpr(s.c2)}; z = ${argExpr(s.c0)}; res.rgb = clamp((${opExpr(s.colorOp)}).rgb, 0.0, 1.0);\n`;
      if (s.alphaOp === 1) fs += '  res.a = cur.a;\n';
      else fs += `  x = ${argExpr(s.a1)}; y = ${argExpr(s.a2)}; z = ${argExpr(s.a0)}; res.a = clamp((${opExpr(s.alphaOp)}).a, 0.0, 1.0);\n`;
      fs += s.result === 5 ? '  tmp = res;\n' : '  cur = res;\n';
    });
    fs += '  cur.rgb = clamp(cur.rgb + vSpecular.rgb * uSpecAdd, 0.0, 1.0);\n';
    fs += '  cur.rgb = mix(uFogColor.rgb, cur.rgb, clamp(vFog, 0.0, 1.0));\n'; // vFog is 1 without fog
    if (k.alphaTest) fs += `  float a = cur.a;
  bool pass = uAlphaFunc == 2 ? a < uAlphaRef : uAlphaFunc == 3 ? a == uAlphaRef : uAlphaFunc == 4 ? a <= uAlphaRef :
    uAlphaFunc == 5 ? a > uAlphaRef : uAlphaFunc == 6 ? a != uAlphaRef : uAlphaFunc == 7 ? a >= uAlphaRef : uAlphaFunc != 1;
  if (!pass) discard;\n`;
    fs += '  outColor = cur;\n}\n';

    const compile = (type, src) => {
      const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh);
      if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(`GLSL: ${gl.getShaderInfoLog(sh)}\n${src}`);
      return sh;
    };
    const p = gl.createProgram();
    gl.attachShader(p, compile(gl.VERTEX_SHADER, vs)); gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs));
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('link: ' + gl.getProgramInfoLog(p));
    const loc = new Map(), n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
    for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name.replace(/\[0\]$/, ''); loc.set(name, gl.getUniformLocation(p, name)); }
    gl.useProgram(p);
    st.forEach((_, i) => { const l = loc.get(`uTex${i}`); if (l) gl.uniform1i(l, i); });
    stats.programs++;
    const prog = {p, loc};
    S.prog = prog; // bound now: keep the state cache truthful
    return prog;
  }

  // ---------------------------------------------------------------- GL state cache
  // A WebGL call costs far more than a comparison, and consecutive draws mostly repeat state: everything
  // below is only sent when it changes. clear() and present() touch state directly and update the cache.
  const S = {caps:new Map(), prog:null, depthFunc:-1, depthMask:null, cullFace:-1, blendFunc:-1, blendEq:-1, colorMask:-1,
    stencil:'', stencilMask:-1, scissor:'', viewport:'', arrayBuf:null, elemBuf:null,
    attrOn:new Array(16).fill(false), attrVal:new Float64Array(64).fill(NaN), attrPtr:Array.from({length:16}, () => [null, 0, 0, 0, 0, 0])};

  // Pre-warm common GTA SA fixed-function shader variants at startup to eliminate mid-gameplay compile hitches
  function prewarmShaders() {
    const sMod = (hasTex, alphaOp = 4) => ({colorOp:4, alphaOp, c1:2, c2:1, c0:1, a1:2, a2:1, a0:1, result:1, tci:0, ttf:0, projected:false, border:false, hasTex});
    const sMod0 = (hasTex, alphaOp = 2) => ({colorOp:4, alphaOp, c1:2, c2:0, c0:1, a1:2, a2:0, a0:1, result:1, tci:0, ttf:0, projected:false, border:false, hasTex});
    const sSel = (hasTex) => ({colorOp:2, alphaOp:2, c1:2, c2:1, c0:1, a1:2, a2:1, a0:1, result:1, tci:0, ttf:0, projected:false, border:false, hasTex});
    const sAdd = (hasTex) => ({colorOp:3, alphaOp:2, c1:2, c2:1, c0:1, a1:2, a2:1, a0:1, result:1, tci:0, ttf:0, projected:false, border:false, hasTex});
    const sAlphaMod = (hasTex) => ({colorOp:4, alphaOp:4, c1:2, c2:1, c0:1, a1:2, a2:2, a0:1, result:1, tci:0, ttf:0, projected:false, border:false, hasTex});
    const sProj = (hasTex) => ({colorOp:4, alphaOp:4, c1:2, c2:1, c0:1, a1:2, a2:1, a0:1, result:1, tci:0, ttf:4, projected:true, border:false, hasTex});

    const variants = [
      // 3D world (fixed-function): untextured, textured modulate (lit & unlit, alpha-tested & opaque)
      {mode:'ff', lighting:false, alphaTest:false, stages:[]},
      {mode:'ff', lighting:false, alphaTest:true, stages:[]},
      {mode:'ff', lighting:false, alphaTest:false, stages:[sMod(true, 4)]},
      {mode:'ff', lighting:false, alphaTest:true, stages:[sMod(true, 4)]},
      {mode:'ff', lighting:false, alphaTest:false, stages:[sMod(true, 2)]},
      {mode:'ff', lighting:false, alphaTest:true, stages:[sMod(true, 2)]},
      {mode:'ff', lighting:false, alphaTest:false, stages:[sMod(false, 4)]},
      {mode:'ff', lighting:false, alphaTest:false, stages:[sMod(false, 2)]},
      {mode:'ff', lighting:false, alphaTest:false, stages:[sMod0(true, 4)]},
      {mode:'ff', lighting:false, alphaTest:true, stages:[sMod0(true, 4)]},
      {mode:'ff', lighting:false, alphaTest:false, stages:[sSel(true)]},
      {mode:'ff', lighting:false, alphaTest:true, stages:[sSel(true)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[]},
      {mode:'ff', lighting:true, alphaTest:true, stages:[]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sMod(true, 4)]},
      {mode:'ff', lighting:true, alphaTest:true, stages:[sMod(true, 4)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sMod(true, 2)]},
      {mode:'ff', lighting:true, alphaTest:true, stages:[sMod(true, 2)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sMod(false, 4)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sMod(false, 2)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sMod0(true, 4)]},
      {mode:'ff', lighting:true, alphaTest:true, stages:[sMod0(true, 4)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sSel(true)]},

      // Interiors & Enclosed Buildings (dual-texture lightmaps, env specular, and alpha modulations)
      {mode:'ff', lighting:false, alphaTest:false, stages:[sMod(true, 4), sMod(true, 4)]},
      {mode:'ff', lighting:false, alphaTest:false, stages:[sMod(true, 4), sMod(true, 2)]},
      {mode:'ff', lighting:false, alphaTest:false, stages:[sMod(true, 4), sAdd(true)]},
      {mode:'ff', lighting:false, alphaTest:true, stages:[sMod(true, 4), sMod(true, 4)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sMod(true, 4), sMod(true, 4)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sMod(true, 4), sMod(true, 2)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sMod(true, 4), sAdd(true)]},
      {mode:'ff', lighting:true, alphaTest:true, stages:[sMod(true, 4), sMod(true, 4)]},
      {mode:'ff', lighting:true, alphaTest:false, stages:[sAlphaMod(true)]},
      {mode:'ff', lighting:true, alphaTest:true, stages:[sAlphaMod(true)]},

      // Vehicle Reflections, Headlights & Projective Glass
      {mode:'ff', lighting:true, alphaTest:false, stages:[sMod(true, 4), sSel(true)]},
      {mode:'ff', lighting:true, alphaTest:true, stages:[sMod(true, 4), sSel(true)]},
      {mode:'ff', lighting:false, alphaTest:false, stages:[sProj(true)]},
      {mode:'ff', lighting:false, alphaTest:true, stages:[sProj(true)]},

      // 2D HUD / menus / radar / subtitles (pretransformed)
      {mode:'pretransformed', lighting:false, alphaTest:false, stages:[]},
      {mode:'pretransformed', lighting:false, alphaTest:true, stages:[]},
      {mode:'pretransformed', lighting:false, alphaTest:false, stages:[sMod(true, 4)]},
      {mode:'pretransformed', lighting:false, alphaTest:true, stages:[sMod(true, 4)]},
      {mode:'pretransformed', lighting:false, alphaTest:false, stages:[sMod(true, 2)]},
      {mode:'pretransformed', lighting:false, alphaTest:false, stages:[sMod(false, 2)]},
      {mode:'pretransformed', lighting:false, alphaTest:false, stages:[sSel(true)]},
      {mode:'pretransformed', lighting:false, alphaTest:true, stages:[sSel(true)]},
      {mode:'pretransformed', lighting:false, alphaTest:false, stages:[sAdd(true)]},

      // Screen fades & camera overlays (clip space)
      {mode:'clip', lighting:false, alphaTest:false, stages:[]},
      {mode:'clip', lighting:false, alphaTest:false, stages:[sMod(true, 4)]},
    ];
    for (const v of variants) {
      let key = `${v.mode}|${v.lighting ? 1 : 0}|${v.alphaTest ? 1 : 0}|0,0`;
      for (const s of v.stages) key += `|${s.colorOp},${s.alphaOp},${s.c1},${s.c2},${s.c0},${s.a1},${s.a2},${s.a0},${s.result},${s.tci},${s.ttf},0,0,${s.hasTex ? 1 : 0}`;
      if (programs.has(key)) continue;
      try {
        const prog = buildProgram({mode:v.mode, lighting:v.lighting, alphaTest:v.alphaTest, vs:0, vsBgra:0, vsTex:0, stages:v.stages});
        prog.c = {mat:0};
        programs.set(key, prog);
      } catch { /* skip unsupported variant */ }
    }
    S.prog = null;
  }
  prewarmShaders();
  const cap = (c, on) => { if (S.caps.get(c) !== on) { S.caps.set(c, on); if (on) gl.enable(c); else gl.disable(c); } };
  const arrayBuffer = b => { if (S.arrayBuf !== b) { S.arrayBuf = b; gl.bindBuffer(gl.ARRAY_BUFFER, b); } };
  const elementBuffer = b => { if (S.elemBuf !== b) { S.elemBuf = b; gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b); } };
  const GL_CMP = f => 0x200 + Math.max(0, Math.min(7, (f || 8) - 1));
  const GL_BLEND = {1:gl.ZERO, 2:gl.ONE, 3:gl.SRC_COLOR, 4:gl.ONE_MINUS_SRC_COLOR, 5:gl.SRC_ALPHA, 6:gl.ONE_MINUS_SRC_ALPHA, 7:gl.DST_ALPHA,
    8:gl.ONE_MINUS_DST_ALPHA, 9:gl.DST_COLOR, 10:gl.ONE_MINUS_DST_COLOR, 11:gl.SRC_ALPHA_SATURATE, 14:gl.CONSTANT_COLOR, 15:gl.ONE_MINUS_CONSTANT_COLOR};
  const GL_BLENDOP = {1:gl.FUNC_ADD, 2:gl.FUNC_SUBTRACT, 3:gl.FUNC_REVERSE_SUBTRACT, 4:gl.MIN, 5:gl.MAX};
  const GL_STENCILOP = {1:gl.KEEP, 2:gl.ZERO, 3:gl.REPLACE, 4:gl.INCR, 5:gl.DECR, 6:gl.INVERT, 7:gl.INCR_WRAP, 8:gl.DECR_WRAP};
  const GL_PRIM = {1:gl.POINTS, 2:gl.LINES, 3:gl.LINE_STRIP, 4:gl.TRIANGLES, 5:gl.TRIANGLE_STRIP, 6:gl.TRIANGLE_FAN};
  const GL_WRAP = {1:gl.REPEAT, 2:gl.MIRRORED_REPEAT, 3:gl.CLAMP_TO_EDGE, 4:gl.CLAMP_TO_EDGE, 5:gl.MIRRORED_REPEAT};
  const color4 = c => [((c >>> 16) & 255) / 255, ((c >>> 8) & 255) / 255, (c & 255) / 255, (c >>> 24) / 255];
  gl.frontFace(gl.CCW);

  function applyState(dev, rs, t) {
    const zOn = !!(rs(RS.ZENABLE) && t.depth);
    cap(gl.DEPTH_TEST, zOn);
    if (zOn) { const f = GL_CMP(rs(RS.ZFUNC)); if (S.depthFunc !== f) { S.depthFunc = f; gl.depthFunc(f); } }
    const dm = zOn && !!rs(RS.ZWRITEENABLE);
    if (S.depthMask !== dm) { S.depthMask = dm; gl.depthMask(dm); }
    // D3D culls by screen-space winding with Y down; our flipped framebuffer has the same coordinates read Y up,
    // so D3D "counter-clockwise" is GL "clockwise".
    const cull = rs(RS.CULLMODE);
    cap(gl.CULL_FACE, cull !== 1);
    if (cull !== 1) { const face = cull === 3 ? gl.BACK : gl.FRONT; if (S.cullFace !== face) { S.cullFace = face; gl.cullFace(face); } }
    const blend = !!rs(RS.ALPHABLENDENABLE);
    cap(gl.BLEND, blend);
    if (blend) {
      let s = rs(RS.SRCBLEND), d = rs(RS.DESTBLEND);
      if (s === 12) { s = 5; d = 6; } else if (s === 13) { s = 6; d = 5; }
      const bf = s * 256 + d; if (S.blendFunc !== bf) { S.blendFunc = bf; gl.blendFunc(GL_BLEND[s] ?? gl.ONE, GL_BLEND[d] ?? gl.ZERO); }
      const eq = GL_BLENDOP[rs(RSX.BLENDOP)] ?? gl.FUNC_ADD; if (S.blendEq !== eq) { S.blendEq = eq; gl.blendEquation(eq); }
    }
    const m = rs(RS.COLORWRITEENABLE) & 15;
    if (S.colorMask !== m) { S.colorMask = m; gl.colorMask(!!(m & 1), !!(m & 2), !!(m & 4), !!(m & 8)); }
    const bias = bitsToFloat(rs(RSX.DEPTHBIAS));
    const slopeBias = bitsToFloat(rs(RSX.SLOPESCALEDEPTHBIAS));
    const zbias = rs(RSX.ZBIAS);
    const hasBias = bias !== 0 || slopeBias !== 0 || zbias !== 0;
    cap(gl.POLYGON_OFFSET_FILL, hasBias);
    if (hasBias) {
      const factor = slopeBias ? -slopeBias : 0;
      const units = bias ? -bias * 16777216.0 : (zbias ? -zbias * 16.0 : 0);
      gl.polygonOffset(factor, units);
    }
    const stencil = !!(rs(RSX.STENCILENABLE) && t.depth);
    cap(gl.STENCIL_TEST, stencil);
    if (stencil) {
      const twoSided = !!rs(RSX.TWOSIDEDSTENCILMODE);
      const func = GL_CMP(rs(RSX.STENCILFUNC)), ref = rs(RSX.STENCILREF) & 255, mask = rs(RSX.STENCILMASK) & 255;
      const sf = GL_STENCILOP[rs(RSX.STENCILFAIL)] ?? gl.KEEP, sz = GL_STENCILOP[rs(RSX.STENCILZFAIL)] ?? gl.KEEP, sp = GL_STENCILOP[rs(RSX.STENCILPASS)] ?? gl.KEEP;
      const wm = rs(RSX.STENCILWRITEMASK) & 255;
      if (twoSided) {
        const ccwFunc = GL_CMP(rs(RSX.CCW_STENCILFUNC));
        const csf = GL_STENCILOP[rs(RSX.CCW_STENCILFAIL)] ?? gl.KEEP, csz = GL_STENCILOP[rs(RSX.CCW_STENCILZFAIL)] ?? gl.KEEP, csp = GL_STENCILOP[rs(RSX.CCW_STENCILPASS)] ?? gl.KEEP;
        gl.stencilFuncSeparate(gl.FRONT, func, ref, mask);
        gl.stencilFuncSeparate(gl.BACK, ccwFunc, ref, mask);
        gl.stencilOpSeparate(gl.FRONT, sf, sz, sp);
        gl.stencilOpSeparate(gl.BACK, csf, csz, csp);
        gl.stencilMask(wm);
        S.stencil = 'twosided'; S.stencilMask = wm;
      } else {
        const key = `${func},${ref},${mask},${sf},${sz},${sp}`;
        if (S.stencil !== key) {
          S.stencil = key;
          gl.stencilFunc(func, ref, mask);
          gl.stencilOp(sf, sz, sp);
        }
        if (S.stencilMask !== wm) { S.stencilMask = wm; gl.stencilMask(wm); }
      }
    }
    const scissor = !!(rs(RSX.SCISSORTESTENABLE) && dev.scissor);
    cap(gl.SCISSOR_TEST, scissor);
    if (scissor) {
      const v = new DataView(dev.scissor.buffer, dev.scissor.byteOffset, 16), x0 = v.getInt32(0, true), y0 = v.getInt32(4, true);
      const key = `${x0},${y0},${v.getInt32(8, true)},${v.getInt32(12, true)}`;
      if (S.scissor !== key) { S.scissor = key; gl.scissor(x0, y0, Math.max(0, v.getInt32(8, true) - x0), Math.max(0, v.getInt32(12, true) - y0)); }
    }
  }

  // Texture stages: sampler objects (one per distinct sampler state) instead of texture parameters per draw
  const samplerObjects = new Map(), boundTex = [], boundSampler = [];
  let activeUnit = 0;
  const activeTexture = unit => { if (activeUnit !== unit) { activeUnit = unit; gl.activeTexture(gl.TEXTURE0 + unit); } };
  function bindStage(stage, tdata, samp) {
    const tex = textureOf(tdata); // may upload, binding on the active unit
    activeTexture(stage);
    if (boundTex[stage] !== tex) { boundTex[stage] = tex; gl.bindTexture(gl.TEXTURE_2D, tex); }
    if (!tex) return;
    const mag = samp(stage, SAMP.MAGFILTER), min = samp(stage, SAMP.MINFILTER), mip = samp(stage, SAMP.MIPFILTER);
    const mips = (textures.get(tdata)?.rt ? 1 : (tdata.levels?.length ?? 1)) > 1;
    const u = samp(stage, SAMP.ADDRESSU), v = samp(stage, SAMP.ADDRESSV), an = aniso && min === 3 ? Math.min(8, samp(stage, 10) || 1) : 0;
    const key = (((((mag & 7) * 8 + (min & 7)) * 4 + (mip & 3)) * 2 + (mips ? 1 : 0)) * 8 + (u & 7)) * 8 + (v & 7) + an * 65536;
    let smp = samplerObjects.get(key);
    if (!smp) {
      smp = gl.createSampler();
      const linMin = min !== 1;
      gl.samplerParameteri(smp, gl.TEXTURE_MAG_FILTER, mag === 1 ? gl.NEAREST : gl.LINEAR);
      gl.samplerParameteri(smp, gl.TEXTURE_MIN_FILTER, !mip || !mips ? (linMin ? gl.LINEAR : gl.NEAREST)
        : mip === 1 ? (linMin ? gl.LINEAR_MIPMAP_NEAREST : gl.NEAREST_MIPMAP_NEAREST) : (linMin ? gl.LINEAR_MIPMAP_LINEAR : gl.NEAREST_MIPMAP_LINEAR));
      gl.samplerParameteri(smp, gl.TEXTURE_WRAP_S, GL_WRAP[u] ?? gl.REPEAT);
      gl.samplerParameteri(smp, gl.TEXTURE_WRAP_T, GL_WRAP[v] ?? gl.REPEAT);
      if (an) gl.samplerParameterf(smp, aniso.TEXTURE_MAX_ANISOTROPY_EXT, an);
      samplerObjects.set(key, smp);
    }
    if (boundSampler[stage] !== smp) { boundSampler[stage] = smp; gl.bindSampler(stage, smp); }
  }

  // ---------------------------------------------------------------- vertex input
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const streamBufs = Array.from({length:8}, () => gl.createBuffer());
  const indexBuf = gl.createBuffer(), cpuBuf = gl.createBuffer();
  const GL_TYPE = { // D3DDECLTYPE -> [size, type, normalized, bgra, component bytes]
    0:[1, gl.FLOAT, false, false, 4], 1:[2, gl.FLOAT, false, false, 4], 2:[3, gl.FLOAT, false, false, 4], 3:[4, gl.FLOAT, false, false, 4],
    4:[4, gl.UNSIGNED_BYTE, true, true, 1], 5:[4, gl.UNSIGNED_BYTE, false, false, 1], 6:[2, gl.SHORT, false, false, 2], 7:[4, gl.SHORT, false, false, 2],
    8:[4, gl.UNSIGNED_BYTE, true, false, 1], 9:[2, gl.SHORT, true, false, 2], 10:[4, gl.SHORT, true, false, 2], 11:[2, gl.UNSIGNED_SHORT, true, false, 2],
    12:[4, gl.UNSIGNED_SHORT, true, false, 2], 15:[2, gl.HALF_FLOAT, false, false, 2], 16:[4, gl.HALF_FLOAT, false, false, 2]};
  const DEFAULTS = [[0, 0, 0, 1], [0, 0, 1, 0], [1, 1, 1, 1], [0, 0, 0, 0], ...Array.from({length:12}, () => [0, 0, 0, 1])];
  function attribPointer(loc, buf, ty, stride, offset) {
    if (!S.attrOn[loc]) { S.attrOn[loc] = true; gl.enableVertexAttribArray(loc); }
    const p = S.attrPtr[loc];
    if (p[0] === buf && p[1] === ty[1] && p[2] === ty[0] && p[3] === stride && p[4] === offset && p[5] === (ty[2] ? 1 : 0)) return;
    arrayBuffer(buf);
    gl.vertexAttribPointer(loc, ty[0], ty[1], ty[2], stride, offset);
    p[0] = buf; p[1] = ty[1]; p[2] = ty[0]; p[3] = stride; p[4] = offset; p[5] = ty[2] ? 1 : 0;
  }
  function attribConstant(loc, x, y, z, w) {
    if (S.attrOn[loc]) { S.attrOn[loc] = false; gl.disableVertexAttribArray(loc); }
    const a = S.attrVal, o = loc * 4;
    if (a[o] === x && a[o + 1] === y && a[o + 2] === z && a[o + 3] === w) return;
    a[o] = x; a[o + 1] = y; a[o + 2] = z; a[o + 3] = w; gl.vertexAttrib4f(loc, x, y, z, w);
  }
  function resetAttribs(used) {
    for (let i = 0; i < 16; i++) if (!used.has(i)) { const d = DEFAULTS[i]; attribConstant(i, d[0], d[1], d[2], d[3]); }
  }

  // GPU copies of the guest's vertex and index buffers: uploaded whole the first time, then only the byte
  // range that Lock calls marked dirty (src/d3d9-device.js). Freed with the D3D object (released()).
  const gpuBuffers = new WeakMap();
  function gpuBufferOf(d, target) {
    let e = gpuBuffers.get(d);
    if (e && e.version === (d.version ?? 0)) return e.buf;
    const bind = target === gl.ELEMENT_ARRAY_BUFFER ? elementBuffer : arrayBuffer;
    if (!e) {
      e = {buf:gl.createBuffer(), version:-1}; gpuBuffers.set(d, e);
      bind(e.buf);
      gl.bufferData(target, guestBytes(d.base, d.length), d.usage & 0x200 ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      stats.bufferBytes += d.length;
    } else {
      bind(e.buf);
      const lo = Math.max(0, d.dirtyLo ?? 0), hi = Math.min(d.length, d.dirtyHi ?? d.length);
      if (hi > lo) { gl.bufferSubData(target, lo, guestBytes(d.base + lo, hi - lo)); stats.bufferBytes += hi - lo; }
    }
    e.version = d.version ?? 0; d.dirtyLo = Infinity; d.dirtyHi = 0;
    return e.buf;
  }
  function released(data) {
    const b = gpuBuffers.get(data);
    if (b) {
      gpuBuffers.delete(data);
      if (S.arrayBuf === b.buf) S.arrayBuf = null;
      if (S.elemBuf === b.buf) S.elemBuf = null;
      for (const p of S.attrPtr) if (p[0] === b.buf) p[0] = null;
      gl.deleteBuffer(b.buf);
    }
    const t = textures.get(data);
    if (t && !t.rt) { textures.delete(data); for (let i = 0; i < boundTex.length; i++) if (boundTex[i] === t.tex) boundTex[i] = undefined; gl.deleteTexture(t.tex); }
  }
  r.released = released;

  // ---------------------------------------------------------------- draw
  function clear({count, rects, flags, color, z, stencil, device}) {
    stats.clears++;
    const t = bindTarget(device), vp = viewportOf(device, t);
    gl.colorMask(true, true, true, true); gl.depthMask(true); gl.stencilMask(0xff);
    S.colorMask = 15; S.depthMask = true; S.stencilMask = 255;
    gl.enable(gl.SCISSOR_TEST);
    let mask = 0;
    if (flags & 1) { gl.clearColor(...color4(color)); mask |= gl.COLOR_BUFFER_BIT; }
    if ((flags & 2) && t.depth) { gl.clearDepth(z); mask |= gl.DEPTH_BUFFER_BIT; }
    if ((flags & 4) && t.depth) { gl.clearStencil(stencil & 255); mask |= gl.STENCIL_BUFFER_BIT; }
    const areas = count && rects ? rects : [[vp.x, vp.y, vp.x + vp.w, vp.y + vp.h]];
    for (const [x0, y0, x1, y1] of areas) {
      const ax = Math.max(x0, vp.x), ay = Math.max(y0, vp.y), bx = Math.min(x1, vp.x + vp.w), by = Math.min(y1, vp.y + vp.h);
      if (bx <= ax || by <= ay) continue;
      gl.scissor(ax, ay, bx - ax, by - ay); gl.clear(mask);
    }
    gl.disable(gl.SCISSOR_TEST); S.caps.set(gl.SCISSOR_TEST, false); S.scissor = '';
  }

  const PRIM_INDEX = [0, 1, 2, 1, 3, 1, 1], PRIM_EXTRA = [0, 0, 0, 1, 0, 2, 2]; // D3DPRIMITIVETYPE -> indices = n * a + b
  const primIndexCount = (type, n) => (type >= 1 && type <= 6 ? n * PRIM_INDEX[type] + PRIM_EXTRA[type] : 0);
  const rsDefault = k => {
    if (k === RSX.STENCILMASK || k === RSX.STENCILWRITEMASK) return 0xffffffff;
    if (k === RSX.STENCILFUNC || k === RSX.CCW_STENCILFUNC) return 8; // D3DCMP_ALWAYS
    if (k === RSX.STENCILFAIL || k === RSX.STENCILZFAIL || k === RSX.STENCILPASS ||
        k === RSX.CCW_STENCILFAIL || k === RSX.CCW_STENCILZFAIL || k === RSX.CCW_STENCILPASS) return 1; // D3DSTENCILOP_KEEP
    return RS_DEFAULT[k] ?? 0;
  };
  const tssDefault = (stage, k) => (k === TSS.COLOROP ? (stage ? 1 : 4) : k === TSS.ALPHAOP ? (stage ? 1 : 2) :
    k === TSS.COLORARG1 || k === TSS.ALPHAARG1 ? 2 : k === TSS.COLORARG2 || k === TSS.ALPHAARG2 ? 1 : k === TSS.TEXCOORDINDEX ? stage : k === TSS.RESULTARG ? 1 : 0);
  const sampDefault = k => (k <= 3 ? 1 : k === SAMP.MAGFILTER || k === SAMP.MINFILTER ? 1 : 0);
  // vertex declaration / FVF -> elements, parsed once per declaration object or FVF value
  const fvfElements = new Map();
  const elementsOf = dev => {
    const decl = dev.vertexDeclaration?.data;
    if (decl?.raw) return decl.elements ??= vertexElements(dev);
    const fvf = dev.fvf ?? 0;
    let e = fvfElements.get(fvf); if (!e) fvfElements.set(fvf, e = vertexElements(dev));
    return e;
  };
  const stageScratch = Array.from({length:MAX_STAGES}, () => ({}));

  function draw(call) {
    const dev = call.device;
    if (!dev.backBuffers || !call.primitiveCount) return;
    stats.draws++; stats.primitives += call.primitiveCount;
    const RSm = dev.renderStates, TSm = dev.textureStageStates, SPm = dev.samplerStates;
    const rs = k => { const v = RSm?.get(k); return v === undefined ? rsDefault(k) : v; };
    const tss = (stage, k) => { const v = TSm?.get(stage * 256 + k); return v === undefined ? tssDefault(stage, k) : v; };
    const samp = (stage, k) => { const v = SPm?.get(stage * 256 + k); return v === undefined ? sampDefault(k) : v; };
    const elements = elementsOf(dev);
    const indexed = call.indexData !== undefined || call.startIndex !== undefined;
    const up = call.vertexData !== undefined;
    const nIdx = primIndexCount(call.type, call.primitiveCount);
    const sourceOf = el => {
      if (up) return el.stream === 0 ? {base:call.vertexData, stride:call.stride} : null;
      const s = dev.streams?.[el.stream]; return s?.vb ? {base:s.vb.data.base + s.offset, stride:s.stride} : null;
    };
    for (const e of elements) if (up ? e.stream !== 0 : !dev.streams?.[e.stream]?.vb) { stats.skipped++; note('missing vertex stream'); return; }
    if (indexed && !call.indexData && !dev.indices) { stats.skipped++; return; }
    let posEl = null;
    for (const e of elements) if ((e.usage === 0 || e.usage === 9) && e.index === 0) { posEl = e; break; }
    const t = bindTarget(dev), vp = viewportOf(dev, t);
    const vpKey = `${vp.x},${vp.y},${vp.w},${vp.h},${vp.minZ},${vp.maxZ}`;
    if (S.viewport !== vpKey) { S.viewport = vpKey; gl.viewport(vp.x, vp.y, vp.w, vp.h); gl.depthRange(vp.minZ, vp.maxZ); }

    // ---- stages
    let nStages = 0;
    for (let s = 0; s < MAX_STAGES; s++) {
      const colorOp = tss(s, TSS.COLOROP); if (colorOp === 1) break;
      const st = stageScratch[nStages++], ttf = tss(s, TSS.TEXTURETRANSFORMFLAGS);
      st.colorOp = colorOp; st.alphaOp = tss(s, TSS.ALPHAOP); st.c1 = tss(s, TSS.COLORARG1); st.c2 = tss(s, TSS.COLORARG2); st.c0 = tss(s, TSS.COLORARG0);
      st.a1 = tss(s, TSS.ALPHAARG1); st.a2 = tss(s, TSS.ALPHAARG2); st.a0 = tss(s, TSS.ALPHAARG0); st.result = tss(s, TSS.RESULTARG);
      st.tci = tss(s, TSS.TEXCOORDINDEX); st.ttf = ttf; st.projected = !!(ttf & 0x100); st.tdata = dev.textures?.[s]?.data ?? null;
      const uWrap = samp(s, SAMP.ADDRESSU), vWrap = samp(s, SAMP.ADDRESSV);
      st.border = uWrap === 4 || vWrap === 4;
    }
    const stages = stageScratch.slice(0, nStages);
    if (!shadowsEnabled) {
      // 1. Skip dynamic projected shadows (CJ & vehicle dynamic ground projections)
      if (stages.some(s => s.projected)) { stats.skipped++; return; }
      // 2. Skip stencil shadows
      if (rs(RSX.STENCILENABLE)) { stats.skipped++; return; }
      // 3. Skip untextured 3D alpha volumes (shadow volumes & bounding box indicators)
      const zTest = !!rs(RS.ZENABLE);
      const hasRealTex = stages.some(s => s.tdata && s.tdata.width > 4 && s.tdata.height > 4);
      const zWrite = rs(RS.ZWRITEENABLE);
      const alphaBlend = rs(RS.ALPHABLENDENABLE);
      if (!hasRealTex && !zWrite && alphaBlend && zTest && posEl && posEl.usage !== 9) {
        stats.skipped++;
        return;
      }
      // 4. Skip multiplicative stored & static shadow quads (vehicle chassis/wheel blobs & static pole blobs)
      const sBlend = rs(RS.SRCBLEND), dBlend = rs(RS.DESTBLEND);
      if (!zWrite && alphaBlend && zTest && sBlend === 2 && dBlend === 2) {
        stats.skipped++;
        return;
      }
    }
    if (dev.pixelShader) note('pixel shader approximated by fixed-function stages');

    let mode, used = new Set(), vsT = null, vsId = 0, vsBgra = 0, vsProgram = null, legacy = null;
    const vsDefaults = [];
    if (dev.vertexShader) {
      const sd = dev.vertexShader.data;
      vsProgram = sd.program ??= parseShader(new Uint32Array(sd.code.buffer.slice(sd.code.byteOffset, sd.code.byteOffset + sd.code.byteLength)));
      if (!vsProgram.isVS) { stats.skipped++; return; }
      if (gpuVertexShaders) {
        vsT = sd.glsl ??= translateVertexShader(vsProgram);
        if (vsT.error) { note(`vertex shader on CPU: ${vsT.error}`); vsT = null; }
        else { vsId = idOf(sd); if (!vsTranslations.has(vsId)) vsTranslations.set(vsId, vsT); }
      }
    }
    // Vertices come straight from the GPU copies of the bound vertex/index buffers (base vertex applied as an
    // attribute offset). Draws from user pointers (*UP), CPU vertex shaders and layouts WebGL cannot point
    // at (stride > 255, misaligned offsets, negative base vertex) upload the used range per draw instead.
    let direct = !up && call.indexData === undefined && !(dev.vertexShader && !vsT);
    const baseVertex = indexed ? (call.baseVertex ?? 0) : 0;
    if (direct) for (const e of elements) {
      const s = dev.streams[e.stream], ty = GL_TYPE[e.type], off = s.offset + baseVertex * s.stride + e.offset;
      if (!ty) continue;
      if (s.stride > 255 || off < 0 || off % ty[4] || s.stride % ty[4]) { direct = false; break; }
    }
    if (!direct) legacy = legacyRange(call, dev, indexed, nIdx);
    if (legacy === false) return;
    if (dev.vertexShader && !vsT) {
      // CPU vertex shader: run src/shader-vm.js per vertex, upload clip-space results
      mode = 'clip';
      if (!cpuVertexShader(dev, call, elements, sourceOf, legacy.v0, legacy.vcount, stages, tss, used)) { stats.skipped++; return; }
    } else {
      if (!vsT && !posEl) { stats.skipped++; return; }
      mode = vsT ? 'vs' : posEl.usage === 9 ? 'pretransformed' : 'ff';
      const uploaded = new Set();
      const bind = (el, loc) => {
        const ty = GL_TYPE[el.type]; if (!ty) { note(`vertex type ${el.type}`); return null; }
        if (direct) {
          const s = dev.streams[el.stream];
          attribPointer(loc, gpuBufferOf(s.vb.data, gl.ARRAY_BUFFER), ty, s.stride, s.offset + baseVertex * s.stride + el.offset);
        } else {
          const src = sourceOf(el), key = up ? 0 : el.stream, buf = streamBufs[key];
          if (!uploaded.has(key)) {
            arrayBuffer(buf);
            gl.bufferData(gl.ARRAY_BUFFER, guestBytes(src.base + legacy.v0 * src.stride, legacy.vcount * src.stride), gl.STREAM_DRAW);
            uploaded.add(key);
          }
          attribPointer(loc, buf, ty, src.stride, el.offset);
        }
        used.add(loc);
        return ty;
      };
      if (vsT) {
        // the shader's dcl'd input registers are the attribute locations; inputs without an element get the
        // interpreter's defaults (colour 1, anything else 0,0,0,1)
        stats.gpuVertexShaderDraws++;
        for (const inp of vsT.inputs) {
          let el = null; for (const e of elements) if (e.usage === inp.usage && e.index === inp.index) { el = e; break; }
          const ty = el ? bind(el, inp.num) : null;
          if (ty) { if (ty[3]) vsBgra |= 1 << inp.num; } else vsDefaults.push(inp);
        }
      } else for (const el of elements) {
        const loc = el.usage === 0 || el.usage === 9 ? (el.index === 0 ? ATTR.pos : -1) : el.usage === 3 ? ATTR.normal
          : el.usage === 10 ? (el.index === 0 ? ATTR.diffuse : el.index === 1 ? ATTR.specular : -1) : el.usage === 5 && el.index < 8 ? ATTR.tex + el.index : -1;
        if (loc < 0) continue;
        const ty = bind(el, loc); if (!ty) continue;
        if (loc === ATTR.diffuse) used.diffuseBGRA = !!ty[3];
        if (loc === ATTR.specular) used.specularBGRA = !!ty[3];
      }
    }
    for (const inp of vsDefaults) used.add(inp.num);
    resetAttribs(used);
    for (const inp of vsDefaults) { if (inp.usage === 10) attribConstant(inp.num, 1, 1, 1, 1); else attribConstant(inp.num, 0, 0, 0, 1); }

    // ---- program (key built from the same values buildProgram reads)
    const lighting = mode === 'ff' && !!rs(RS.LIGHTING) && used.has(ATTR.normal);
    const fogOn = !!rs(RS.FOGENABLE), fogMode = rs(RS.FOGTABLEMODE) || rs(RS.FOGVERTEXMODE);
    const kFogMode = fogOn && mode !== 'pretransformed' ? fogMode : 0, noTexCoords = mode === 'clip' || mode === 'vs';
    // only what changes the shader code is in the key (each new program costs a synchronous compile);
    // colour order, material sources, fog, specular and the alpha function are uniforms
    const alphaTest = !!rs(RS.ALPHATESTENABLE) && rs(RS.ALPHAFUNC) !== 8;
    let key = `${mode}|${lighting ? 1 : 0}|${alphaTest ? 1 : 0}|${vsId},${vsBgra}`;
    for (const s of stages) key += `|${s.colorOp},${s.alphaOp},${s.c1},${s.c2},${s.c0},${s.a1},${s.a2},${s.a0},${s.result},${noTexCoords ? 0 : s.tci},${noTexCoords ? 0 : s.ttf},${s.projected ? 1 : 0},${s.border ? 1 : 0},${s.tdata ? 1 : 0}${mode === 'vs' ? `,${s.tci & 0xffff}` : ''}`;
    let prog = programs.get(key);
    if (!prog) {
      const k = {mode, lighting, alphaTest, vs:vsId, vsBgra, vsTex:mode === 'vs' ? stages.map(s => s.tci & 0xffff) : 0,
        stages:stages.map(s => ({colorOp:s.colorOp, alphaOp:s.alphaOp, c1:s.c1, c2:s.c2, c0:s.c0, a1:s.a1, a2:s.a2, a0:s.a0, result:s.result,
          tci:noTexCoords ? 0 : s.tci, ttf:noTexCoords ? 0 : s.ttf, projected:s.projected, border:s.border, hasTex:!!s.tdata}))};
      try { prog = buildProgram(k); } catch (e) {
        if (mode !== 'vs') throw e;
        // a translation the GLSL compiler rejects: keep this shader on the CPU interpreter from now on
        dev.vertexShader.data.glsl = {error:`GLSL: ${String(e.message).split('\n')[0]}`};
        note(`vertex shader on CPU: ${dev.vertexShader.data.glsl.error}`);
        stats.draws--; stats.primitives -= call.primitiveCount; stats.gpuVertexShaderDraws--;
        return draw(call);
      }
      prog.c = {mat:0}; // last uniform values sent to this program (0: no material seen yet, unlike undefined)
      programs.set(key, prog);
    }
    if (S.prog !== prog) { S.prog = prog; gl.useProgram(prog.p); }
    const U = name => prog.loc.get(name), c = prog.c;
    if (c.vp !== vpKey) {
      c.vp = vpKey;
      const l = U('uViewport'); if (l) gl.uniform4f(l, vp.x, vp.y, vp.w, vp.h);
      if (U('uDepth')) gl.uniform2f(U('uDepth'), vp.minZ, vp.maxZ);
      if (U('uHalf')) gl.uniform2f(U('uHalf'), 1 / vp.w, 1 / vp.h);
    }
    if (mode === 'ff') {
      const T = dev.transforms, world = T?.get(TS.WORLD) ?? IDENT, view = T?.get(TS.VIEW) ?? IDENT, proj = T?.get(TS.PROJECTION) ?? IDENT;
      if (c.world !== world || c.view !== view || c.proj !== proj) { // SetTransform stores a new array each time
        c.world = world; c.view = view; c.proj = proj;
        mul(world, view, wvScratch); mul(wvScratch, proj, wvpScratch);
        let l = U('uWVP'); if (l) gl.uniformMatrix4fv(l, false, wvpScratch);
        if ((l = U('uWorld'))) gl.uniformMatrix4fv(l, false, world);
        if ((l = U('uWorldView'))) gl.uniformMatrix4fv(l, false, wvScratch);
        if ((l = U('uView'))) gl.uniformMatrix4fv(l, false, view);
      }
      const lt = U('uTexMat');
      if (lt) {
        let changed = false;
        for (let i = 0; i < MAX_STAGES; i++) { const m = (i < nStages && T?.get(TS.TEXTURE0 + i)) || IDENT; if (c[`tm${i}`] !== m) { c[`tm${i}`] = m; changed = true; } }
        if (changed) { for (let i = 0; i < MAX_STAGES; i++) texMatScratch.set(c[`tm${i}`], i * 16); gl.uniformMatrix4fv(lt, false, texMatScratch); }
      }
      if (lighting) setLights(dev, U, rs, c);
      else { const l = U('uMatDiffuse'); if (l && c.mat !== dev.material) { c.mat = dev.material; gl.uniform4fv(l, material(dev).diffuse); } }
    } else if (mode === 'vs') setShaderConstants(dev, vsProgram, U, c);
    const fogSrc = !fogOn ? 0 : kFogMode ? 1 : 2;
    if (c.fogSrc !== fogSrc) { c.fogSrc = fogSrc; const l = U('uFogSrc'); if (l) gl.uniform1i(l, fogSrc); }
    if (kFogMode) {
      const a = rs(RS.FOGSTART), b = rs(RS.FOGEND), d = rs(RS.FOGDENSITY), l = U('uFog');
      if (l && (c.fs !== a || c.fe !== b || c.fd !== d || c.fm !== fogMode)) { c.fs = a; c.fe = b; c.fd = d; c.fm = fogMode; gl.uniform4f(l, bitsToFloat(a), bitsToFloat(b), bitsToFloat(d), fogMode); }
    }
    if (mode === 'ff' || mode === 'pretransformed') {
      const bgra = (used.diffuseBGRA ? 1 : 0) + (used.specularBGRA ? 2 : 0);
      if (c.bgra !== bgra) { c.bgra = bgra; const l = U('uBgra'); if (l) gl.uniform2f(l, bgra & 1, bgra >> 1); }
      if (lighting) {
        const cv = !!rs(RS.COLORVERTEX), d = cv ? rs(RS.DIFFUSEMATERIALSOURCE) : 0, a = cv ? rs(RS.AMBIENTMATERIALSOURCE) : 0, e = cv ? rs(RS.EMISSIVEMATERIALSOURCE) : 0;
        const ms = d * 64 + a * 8 + e;
        if (c.ms !== ms) { c.ms = ms; const l = U('uMatSrc'); if (l) gl.uniform3i(l, d, a, e); }
      }
    }
    const spec = rs(RSX.SPECULARENABLE) ? 1 : 0;
    if (c.spec !== spec) { c.spec = spec; const l = U('uSpecAdd'); if (l) gl.uniform1f(l, spec); }
    if (alphaTest) { const f = rs(RS.ALPHAFUNC); if (c.af !== f) { c.af = f; gl.uniform1i(U('uAlphaFunc'), f); } }
    const tf = rs(RS.TEXTUREFACTOR), fc = rs(RS.FOGCOLOR), ar = rs(RS.ALPHAREF) & 255;
    if (c.tf !== tf) { c.tf = tf; const l = U('uTFactor'); if (l) gl.uniform4fv(l, color4(tf)); }
    if (c.fc !== fc) { c.fc = fc; const l = U('uFogColor'); if (l) gl.uniform4fv(l, color4(fc)); }
    if (c.ar !== ar) { c.ar = ar; const l = U('uAlphaRef'); if (l) gl.uniform1f(l, ar / 255); }
    for (let i = 0; i < nStages; i++) if (stages[i].tdata) bindStage(i, stages[i].tdata, samp);
    applyState(dev, rs, t);

    // ---- draw
    const prim = GL_PRIM[call.type];
    if (direct && indexed) {
      const ib = dev.indices.data, is32 = ib.format === 102;
      elementBuffer(gpuBufferOf(ib, gl.ELEMENT_ARRAY_BUFFER));
      gl.drawElements(prim, nIdx, is32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT, call.startIndex * (is32 ? 4 : 2));
    } else if (direct) gl.drawArrays(prim, call.startVertex ?? 0, nIdx);
    else if (legacy.indices) {
      elementBuffer(indexBuf);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, legacy.indices, gl.STREAM_DRAW);
      gl.drawElements(prim, legacy.indices.length, legacy.indices instanceof Uint16Array ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, 0);
    } else gl.drawArrays(prim, 0, Math.min(nIdx, legacy.vcount));
  }
  const wvScratch = new Float32Array(16), wvpScratch = new Float32Array(16), texMatScratch = new Float32Array(16 * MAX_STAGES);

  // Vertex range used by a draw and its indices rebased to it (for per-draw uploads); false: nothing to draw
  function legacyRange(call, dev, indexed, nIdx) {
    if (!indexed) return call.vertexData !== undefined ? {v0:0, vcount:call.vertexCount, indices:null} : {v0:call.startVertex ?? 0, vcount:call.vertexCount, indices:null};
    const ib = call.indexData ? null : dev.indices;
    const is32 = (call.indexFormat ?? ib.data.format) === 102;
    const addr = call.indexData ?? (ib.data.base + call.startIndex * (is32 ? 4 : 2));
    const raw = guestBytes(addr, nIdx * (is32 ? 4 : 2));
    const src = is32 ? new Uint32Array(raw.slice().buffer) : new Uint16Array(raw.slice().buffer);
    let lo = Infinity, hi = -1;
    for (let i = 0; i < src.length; i++) { const v = src[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
    if (hi < 0) return false;
    const indices = hi - lo < 65536 ? new Uint16Array(src.length) : new Uint32Array(src.length);
    for (let i = 0; i < src.length; i++) indices[i] = src[i] - lo;
    return {v0:(call.indexData ? 0 : (call.baseVertex ?? 0)) + lo, vcount:hi - lo + 1, indices};
  }

  function mul(a, b, out = new Float32Array(16)) { for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) { let s = 0; for (let k = 0; k < 4; k++) s += a[i * 4 + k] * b[k * 4 + j]; out[i * 4 + j] = s; } return out; }
  const NO_MATERIAL = {diffuse:[1, 1, 1, 1], ambient:[0, 0, 0, 0], emissive:[0, 0, 0, 0]};
  function material(dev) { // SetMaterial stores a new array each time: parse it once
    const m = dev.material; if (!m) return NO_MATERIAL;
    if (m.parsed) return m.parsed;
    const d = new DataView(m.buffer, m.byteOffset, 68), v = o => [0, 1, 2, 3].map(i => d.getFloat32(o + i * 4, true));
    return (m.parsed = {diffuse:v(0), ambient:v(16), emissive:v(48)});
  }
  function setLights(dev, U, rs, c) {
    const ambient = rs(139);
    if (c.mat === dev.material && c.lights === dev.lightsVersion && c.amb === ambient) return;
    c.mat = dev.material; c.lights = dev.lightsVersion; c.amb = ambient;
    const mat = material(dev);
    gl.uniform4fv(U('uMatDiffuse'), mat.diffuse); if (U('uMatAmbient')) gl.uniform4fv(U('uMatAmbient'), mat.ambient);
    if (U('uMatEmissive')) gl.uniform4fv(U('uMatEmissive'), mat.emissive);
    if (U('uAmbient')) gl.uniform4fv(U('uAmbient'), color4(ambient));
    const types = new Int32Array(12), dif = new Float32Array(32), amb = new Float32Array(32), pos = new Float32Array(32), dir = new Float32Array(32), att = new Float32Array(32);
    let n = 0;
    for (const [, l] of dev.lights ?? []) {
      if (!l.enabled || n >= 8) continue;
      const d = new DataView(l.def.buffer, l.def.byteOffset, 104), f = o => d.getFloat32(o, true);
      types[n] = d.getUint32(0, true);
      dif.set([f(4), f(8), f(12), f(16)], n * 4); amb.set([f(36), f(40), f(44), f(48)], n * 4);
      pos.set([f(52), f(56), f(60), f(76)], n * 4); dir.set([f(64), f(68), f(72), 0], n * 4); att.set([f(84), f(88), f(92), 0], n * 4);
      n++;
    }
    if (U('uNumLights')) gl.uniform1i(U('uNumLights'), n);
    if (U('uLightType')) gl.uniform4iv(U('uLightType'), types);
    for (const [name, v] of [['uLightDiffuse', dif], ['uLightAmbient', amb], ['uLightPos', pos], ['uLightDir', dir], ['uLightAtt', att]]) if (U(name)) gl.uniform4fv(U(name), v);
  }

  // Constant registers of a GPU vertex shader: the device's c/i/b registers with the shader's def/defi/defb
  // merged in (the interpreter gives local definitions priority, also under relative addressing).
  const vsC = new Float32Array(1024), vsI = new Int32Array(64), vsB = new Int32Array(16);
  function setShaderConstants(dev, program, U, c) {
    if (c.vsConst === dev.vsConstVersion && c.vsConst !== undefined) return; // unchanged since this program's last upload
    c.vsConst = dev.vsConstVersion;
    if (dev.vsConstF) vsC.set(dev.vsConstF.subarray(0, 1024)); else vsC.fill(0);
    for (const d of program.defs) if (d.num < 256) vsC.set(d.value, d.num * 4);
    const lc = U('c'); if (lc) gl.uniform4fv(lc, vsC);
    const li = U('ci');
    if (li) {
      if (dev.vsConstI) vsI.set(dev.vsConstI.subarray(0, 64)); else vsI.fill(0);
      for (const d of program.defi) if (d.num < 16) vsI.set(d.value, d.num * 4);
      gl.uniform4iv(li, vsI);
    }
    const lb = U('cb');
    if (lb) {
      if (dev.vsConstB) vsB.set(dev.vsConstB.subarray(0, 16)); else vsB.fill(0);
      for (const d of program.defb) if (d.num < 16) vsB[d.num] = d.value ? 1 : 0;
      gl.uniform1iv(lb, vsB);
    }
  }

  // Vertex shaders on the CPU: interleaved pos, diffuse, specular, tex0..3 (28 floats per vertex)
  function cpuVertexShader(dev, call, elements, sourceOf, v0, vcount, stages, tss, used) {
    const sd = dev.vertexShader.data;
    const program = sd.program ??= parseShader(new Uint32Array(sd.code.buffer.slice(sd.code.byteOffset, sd.code.byteOffset + sd.code.byteLength)));
    if (!program.isVS) return false;
    stats.cpuVertexShaderDraws++; stats.cpuVertices += vcount;
    const t0 = profile ? performance.now() : 0;
    try { return cpuVertexShaderRun(dev, call, elements, sourceOf, v0, vcount, tss, used, program); }
    finally { if (profile) stats.ms.cpuVS += performance.now() - t0; }
  }
  function cpuVertexShaderRun(dev, call, elements, sourceOf, v0, vcount, tss, used, program) {
    const out = new Float32Array(vcount * 28), consts = {f:dev.vsConstF ?? new Float32Array(1024), i:dev.vsConstI, b:dev.vsConstB};
    for (let v = 0; v < vcount; v++) {
      const attr = {};
      for (const el of elements) {
        const src = sourceOf(el), raw = guestBytes(src.base + (v0 + v) * src.stride + el.offset, 16).slice();
        const val = readElement(new DataView(raw.buffer), 0, el.type); if (val) attr[`${el.usage}:${el.index}`] = val;
      }
      const inputs = new Map();
      for (const d of program.inputs) inputs.set(d.reg.num, attr[`${d.usage}:${d.index}`] ?? (d.usage === 10 ? [1, 1, 1, 1] : [0, 0, 0, 1]));
      const o = runVertexShader(program, inputs, consts), b = v * 28;
      out.set(o.pos, b); out.set(o.color[0] ?? [1, 1, 1, 1], b + 4); out.set(o.color[1] ?? [0, 0, 0, 0], b + 8);
      for (let s = 0; s < 4; s++) out.set(o.tex[tss(s, TSS.TEXCOORDINDEX) & 0xffff] ?? [0, 0, 0, 1], b + 12 + s * 4);
      if (o.fog !== null && o.fog !== undefined) out[b + 11] = o.fog;
    }
    arrayBuffer(cpuBuf);
    gl.bufferData(gl.ARRAY_BUFFER, out, gl.STREAM_DRAW);
    const attrib = (loc, offset) => { attribPointer(loc, cpuBuf, GL_TYPE[3], 112, offset); used.add(loc); };
    attrib(ATTR.pos, 0); attrib(ATTR.diffuse, 16); attrib(ATTR.specular, 32);
    for (let s = 0; s < 4; s++) attrib(ATTR.tex + s, 48 + s * 16);
    return true;
  }

  // StretchRect between render targets (heat haze and other post effects copy the back buffer into a texture);
  // surfaces are stored top row first, the same as D3D, so rectangles map without flipping
  r.stretch = function stretch(srcSurf, srcRect, dstSurf, dstRect, filter) {
    stats.stretches = (stats.stretches ?? 0) + 1;
    const src = targetOf(srcSurf), dst = targetOf(dstSurf);
    if (!src || !dst || src.id === dst.id || src.tex === dst.tex) return 0;
    const readFbo = fboFor(src, null);
    const drawFbo = fboFor(dst, null);
    if (!readFbo || !drawFbo || readFbo === drawFbo) return 0;
    const [sx0, sy0, sx1, sy1] = srcRect ?? [0, 0, src.w, src.h], [dx0, dy0, dx1, dy1] = dstRect ?? [0, 0, dst.w, dst.h];
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, drawFbo);
    if (gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) === gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); boundKey = null; lastRT = null;
      return 0;
    }
    if (S.caps.get(gl.SCISSOR_TEST)) { gl.disable(gl.SCISSOR_TEST); S.caps.set(gl.SCISSOR_TEST, false); }
    const linear = filter === 2 && (sx1 - sx0 !== dx1 - dx0 || sy1 - sy0 !== dy1 - dy0);
    gl.blitFramebuffer(sx0, sy0, sx1, sy1, dx0, dy0, dx1, dy1, gl.COLOR_BUFFER_BIT, linear ? gl.LINEAR : gl.NEAREST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); boundKey = null; lastRT = null;
    return 0;
  };

  // Gamma ramp (SetGammaRamp, from the game's Brightness setting): the game runs in full screen, where D3D9
  // applies it to the whole image. Its default lifts dark tones a lot (input 16 -> 25, 64 -> 80): without it
  // nights were far too dark. Applied when the frame goes to the canvas, through a 256-entry lookup texture.
  let gammaPass = null;
  function gammaLut(ramp) {
    const v = new DataView(ramp.buffer, ramp.byteOffset, 1536), lut = new Uint8Array(256 * 4);
    let identity = true;
    for (let i = 0; i < 256; i++) for (let c = 0; c < 3; c++) {
      const o = Math.min(255, (v.getUint16((c * 256 + i) * 2, true) + 128) >> 8);
      lut[i * 4 + c] = o; if (o !== i) identity = false;
    }
    return identity ? null : lut;
  }
  function presentWithGamma(src, lut) {
    if (!gammaPass) {
      const shader = (type, text) => { const s = gl.createShader(type); gl.shaderSource(s, text); gl.compileShader(s); return s; };
      const prog = gl.createProgram();
      gl.attachShader(prog, shader(gl.VERTEX_SHADER, '#version 300 es\nvoid main() { vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2)); gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0); }'));
      gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float; uniform highp sampler2D image, lut; out vec4 color;\n' +
        'void main() { ivec2 size = textureSize(image, 0); vec3 c = texelFetch(image, ivec2(int(gl_FragCoord.x), size.y - 1 - int(gl_FragCoord.y)), 0).rgb;\n' +
        '  ivec3 i = ivec3(c * 255.0 + 0.5); color = vec4(texelFetch(lut, ivec2(i.r, 0), 0).r, texelFetch(lut, ivec2(i.g, 0), 0).g, texelFetch(lut, ivec2(i.b, 0), 0).b, 1.0); }'));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { note('gamma shader'); gammaPass = {failed:true}; return false; }
      const tex = gl.createTexture();
      activeTexture(1); gl.bindTexture(gl.TEXTURE_2D, tex); boundTex[1] = tex;
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 256, 1);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gammaPass = {prog, tex, vao:gl.createVertexArray(), lut:null};
      gl.useProgram(prog); gl.uniform1i(gl.getUniformLocation(prog, 'image'), 0); gl.uniform1i(gl.getUniformLocation(prog, 'lut'), 1); S.prog = null;
    }
    if (gammaPass.failed) return false;
    const p = gammaPass;
    activeTexture(1);
    if (boundTex[1] !== p.tex) { gl.bindTexture(gl.TEXTURE_2D, p.tex); boundTex[1] = p.tex; }
    if (p.lut !== lut) { gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RGBA, gl.UNSIGNED_BYTE, lut); p.lut = lut; }
    activeTexture(0);
    if (boundTex[0] !== src.tex) { gl.bindTexture(gl.TEXTURE_2D, src.tex); boundTex[0] = src.tex; }
    // a draw's sampler object (mipmapped filtering) would make these one-level textures incomplete
    for (const u of [0, 1]) if (boundSampler[u] !== null) { gl.bindSampler(u, null); boundSampler[u] = null; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null); boundKey = null;
    for (const c of [gl.DEPTH_TEST, gl.BLEND, gl.CULL_FACE, gl.SCISSOR_TEST, gl.STENCIL_TEST]) cap(c, false);
    if (S.colorMask !== 15) { S.colorMask = 15; gl.colorMask(true, true, true, true); }
    gl.viewport(0, 0, src.w, src.h); S.viewport = '';
    gl.useProgram(p.prog); S.prog = null;
    gl.bindVertexArray(p.vao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindVertexArray(vao);
    return true;
  }

  // GetRenderTargetData / GetFrontBufferData: copy a render target (the back buffer for the front buffer: it keeps the last
  // frame after Present) into a system-memory A8R8G8B8/X8R8G8B8 surface. The camera's photo reads the screen this way.
  // The target's texture rows run top to bottom, like D3D memory (present() flips them only to show them).
  function readTarget(srcObj, dstObj) {
    const s = srcObj?.data, d = dstObj?.data;
    if (!s || !d?.base || (d.format !== 21 && d.format !== 22)) return 0x8876086c; // D3DERR_INVALIDCALL
    const src = targetOf(s), w = Math.min(src.w, d.width), h = Math.min(src.h, d.height);
    if (gl.isContextLost() || w <= 0 || h <= 0) return 0x8876086c;
    const pixels = new Uint32Array(src.w * src.h);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fboFor(src, null));
    gl.readPixels(0, 0, src.w, src.h, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(pixels.buffer)); // UNSIGNED_BYTE wants a Uint8Array view
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null); boundKey = null; // the next draw binds its own target again
    const row = new Uint32Array(w), bytes = new Uint8Array(row.buffer);
    for (let y = 0; y < h; y++) {
      const at = y * src.w;
      for (let x = 0; x < w; x++) { const v = pixels[at + x]; row[x] = 0xff000000 | ((v & 0xff) << 16) | (v & 0xff00) | ((v >>> 16) & 0xff); } // RGBA bytes -> BGRA bytes
      if (u8) u8.set(bytes, d.base + y * d.pitch); else mem.writeBytes(d.base + y * d.pitch, bytes);
    }
    d.version = (d.version ?? 0) + 1;
    return 0;
  }

  function present(device) {
    if (gl.isContextLost()) throw new Error('WebGL context lost (browser GPU was reset)');
    stats.presents++;
    const back = device?.backBuffers?.[0]?.data;
    if (!back) return;
    const src = targetOf(back);
    if (canvas.width !== src.w || canvas.height !== src.h) { canvas.width = src.w; canvas.height = src.h; }
    r.width = src.w; r.height = src.h;
    if (device.gamma !== device.gammaSeen) { device.gammaSeen = device.gamma; device.gammaLut = device.gamma ? gammaLut(device.gamma) : null; }
    if (!device.gammaLut || !presentWithGamma(src, device.gammaLut)) {
      const readFbo = fboFor(src, null);
      if (!readFbo) return;
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
      if (gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) !== gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING)) {
        gl.disable(gl.SCISSOR_TEST); S.caps.set(gl.SCISSOR_TEST, false);
        gl.blitFramebuffer(0, 0, src.w, src.h, 0, src.h, src.w, 0, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null); boundKey = null;
    }
    if (onPresent && canvas.transferToImageBitmap) onPresent(canvas.transferToImageBitmap(), stats.presents);
  }
  return r;
}
