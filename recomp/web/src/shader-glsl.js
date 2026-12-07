// Direct3D 9 vertex shader bytecode (parsed by src/shader-vm.js) -> GLSL ES 3.00 statements, so the game's
// vertex shaders (skinned peds, etc.) run on the GPU. Semantics follow runVertexShader(): the interpreter
// stays as the reference and as the fallback for programs this translator rejects (subroutines,
// predication, unknown registers or modifiers). The caller declares the inputs/uniforms and consumes:
//   oPos, oFog (float) + bool fogSet, oD[2], oT[8]   (vs_3_0 outputs are mapped to these by their dcl usage)
// Uniforms: vec4 c[256] (float constants, with the shader's own `def`s merged by the caller),
//           ivec4 ci[16], int cb[16]. Inputs: vec4 v<N> for each dcl'd input register.
import {REG} from './shader-vm.js';

const OP = {NOP:0, MOV:1, ADD:2, SUB:3, MAD:4, MUL:5, RCP:6, RSQ:7, DP3:8, DP4:9, MIN:10, MAX:11, SLT:12, SGE:13, EXP:14, LOG:15,
  LIT:16, DST:17, LRP:18, FRC:19, M4x4:20, M4x3:21, M3x4:22, M3x3:23, M3x2:24, LOOP:27, ENDLOOP:29, POW:32, CRS:33, SGN:34, ABS:35,
  NRM:36, SINCOS:37, REP:38, ENDREP:39, IF:40, IFC:41, ELSE:42, ENDIF:43, BREAK:44, BREAKC:45, MOVA:46, EXPP:78, LOGP:79, CND:80,
  CMP:88, DP2ADD:90};
const C = 'xyzw';
const CMP = {1:'>', 2:'==', 3:'>=', 4:'<', 5:'!=', 6:'<='};

export class Unsupported extends Error {}

/** Returns {source, inputs:[{num, usage, index}], temps} or {error} when the program needs the CPU path. */
export function translateVertexShader(program) {
  try { return translate(program); } catch (e) { if (e instanceof Unsupported) return {error:e.message}; throw e; }
}

function translate(program) {
  if (!program.isVS) throw new Unsupported('not a vertex shader');
  if (program.unsupported.size) throw new Unsupported([...program.unsupported].join(', '));
  const vs3 = program.major >= 3;
  let maxTemp = 0;
  const out = [], loops = [];
  let depth = 1;
  const emit = s => out.push('  '.repeat(depth) + s);

  function regExpr(p, numOffset = 0) {
    const num = p.num + numOffset;
    if (p.relative && p.type !== REG.CONST) throw new Unsupported(`relative addressing of register type ${p.type}`);
    switch (p.type) {
      case REG.TEMP: maxTemp = Math.max(maxTemp, num + 1); return `r[${num}]`;
      case REG.INPUT: return `v${num}`;
      case REG.CONST: {
        if (!p.relative) { if (num > 255) throw new Unsupported(`constant c${num}`); return `c[${num}]`; }
        const rel = p.rel.type === REG.LOOP ? 'aL' : p.rel.type === REG.ADDR ? `int(floor(a0.${C[p.rel.comp]}))` : null;
        if (!rel) throw new Unsupported(`relative register type ${p.rel.type}`);
        return `c[clamp(${rel} + ${num}, 0, 255)]`;
      }
      case REG.ADDR: return 'a0';
      case REG.CONSTINT: if (num > 15) throw new Unsupported(`i${num}`); return `vec4(ci[${num}])`;
      case REG.CONSTBOOL: if (num > 15) throw new Unsupported(`b${num}`); return `vec4(float(cb[${num}]), 0.0, 0.0, 0.0)`;
      case REG.LOOP: return 'vec4(float(aL), 0.0, 0.0, 0.0)';
      default: throw new Unsupported(`source register type ${p.type}`);
    }
  }
  function read(p, numOffset = 0) {
    let e = regExpr(p, numOffset);
    if (p.swizzle !== 0xe4) e = `${e}.${C[p.swizzle & 3]}${C[(p.swizzle >> 2) & 3]}${C[(p.swizzle >> 4) & 3]}${C[(p.swizzle >> 6) & 3]}`;
    switch (p.mod) {
      case 0: return e;
      case 1: return `(-${e})`;
      case 2: return `(${e} - 0.5)`;
      case 3: return `(0.5 - ${e})`;
      case 4: return `(2.0 * ${e} - 1.0)`;
      case 5: return `(1.0 - 2.0 * ${e})`;
      case 6: return `(1.0 - ${e})`;
      case 7: return `(2.0 * ${e})`;
      case 8: return `(-2.0 * ${e})`;
      case 11: return `abs(${e})`;
      case 12: return `(-abs(${e}))`;
      default: throw new Unsupported(`source modifier ${p.mod}`);
    }
  }
  function write(d, value) {
    if (d.relative) throw new Unsupported('relative destination');
    let target;
    switch (d.type) {
      case REG.TEMP: maxTemp = Math.max(maxTemp, d.num + 1); target = `r[${d.num}]`; break;
      case REG.ADDR: target = 'a0'; break;
      case REG.RASTOUT:
        if (d.num === 0) target = 'oPos';
        else if (d.num === 1) { emit(`oFog = (${value}).x; fogSet = true;`); return; }
        else return; // point size: ignored, like the interpreter
        break;
      case REG.ATTROUT: if (d.num > 1) throw new Unsupported(`oD${d.num}`); target = `oD[${d.num}]`; break;
      case REG.OUTPUT: if (d.num > 11) throw new Unsupported(`o${d.num}`); target = vs3 ? `o[${d.num}]` : (d.num > 7 ? null : `oT[${d.num}]`); break;
      default: throw new Unsupported(`destination register type ${d.type}`);
    }
    if (!target) throw new Unsupported(`output ${d.num}`);
    const mask = [0, 1, 2, 3].filter(k => d.mask & (1 << k)).map(k => C[k]).join('');
    if (!mask) return;
    const v = d.sat ? `clamp(${value}, 0.0, 1.0)` : value;
    emit(mask === 'xyzw' ? `${target} = ${v};` : `${target}.${mask} = (${v}).${mask};`);
  }
  const scalar = e => `vec4(${e})`;
  for (const ins of program.code) {
    if (ins.predicated) throw new Unsupported('predicated instruction');
    const s = ins.src, a = () => read(s[0]), b = () => read(s[1]), c = () => read(s[2]);
    switch (ins.op) {
      case OP.NOP: break;
      case OP.MOV: write(ins.dst, a()); break;
      case OP.MOVA: write(ins.dst, `floor(${a()} + 0.5)`); break;
      case OP.ADD: write(ins.dst, `(${a()} + ${b()})`); break;
      case OP.SUB: write(ins.dst, `(${a()} - ${b()})`); break;
      case OP.MUL: write(ins.dst, `(${a()} * ${b()})`); break;
      case OP.MAD: write(ins.dst, `(${a()} * ${b()} + ${c()})`); break;
      case OP.RCP: write(ins.dst, scalar(`1.0 / (${a()}).x`)); break;
      case OP.RSQ: write(ins.dst, scalar(`inversesqrt(abs((${a()}).x))`)); break;
      case OP.DP3: write(ins.dst, scalar(`dot((${a()}).xyz, (${b()}).xyz)`)); break;
      case OP.DP4: write(ins.dst, scalar(`dot(${a()}, ${b()})`)); break;
      case OP.MIN: write(ins.dst, `min(${a()}, ${b()})`); break;
      case OP.MAX: write(ins.dst, `max(${a()}, ${b()})`); break;
      case OP.SLT: write(ins.dst, `vec4(lessThan(${a()}, ${b()}))`); break;
      case OP.SGE: write(ins.dst, `vec4(greaterThanEqual(${a()}, ${b()}))`); break;
      case OP.EXP: case OP.EXPP: write(ins.dst, scalar(`exp2((${a()}).x)`)); break;
      case OP.LOG: case OP.LOGP: write(ins.dst, scalar(`log2(abs((${a()}).x))`)); break;
      case OP.POW: write(ins.dst, scalar(`pow(abs((${a()}).x), (${b()}).x)`)); break;
      case OP.FRC: write(ins.dst, `fract(${a()})`); break;
      case OP.ABS: write(ins.dst, `abs(${a()})`); break;
      case OP.SGN: write(ins.dst, `sign(${a()})`); break;
      case OP.LRP: emit(`{ vec4 t = ${a()}, p = ${b()}, q = ${c()};`); depth++; write(ins.dst, 'q + t * (p - q)'); depth--; emit('}'); break;
      case OP.NRM: emit(`{ vec4 t = ${a()}; float l = length(t.xyz);`); depth++; write(ins.dst, 't / (l == 0.0 ? 1.0 : l)'); depth--; emit('}'); break;
      case OP.CRS: write(ins.dst, `vec4(cross((${a()}).xyz, (${b()}).xyz), 0.0)`); break;
      case OP.LIT:
        emit(`{ vec4 t = ${a()};`); depth++;
        write(ins.dst, 'vec4(1.0, max(t.x, 0.0), t.x > 0.0 ? pow(max(t.y, 0.0), clamp(t.w, -128.0, 128.0)) : 0.0, 1.0)');
        depth--; emit('}'); break;
      case OP.DST: emit(`{ vec4 p = ${a()}, q = ${b()};`); depth++; write(ins.dst, 'vec4(1.0, p.y * q.y, p.z, q.w)'); depth--; emit('}'); break;
      case OP.SINCOS: emit(`{ float t = (${a()}).x;`); depth++; write(ins.dst, 'vec4(cos(t), sin(t), 0.0, 0.0)'); depth--; emit('}'); break;
      case OP.M4x4: case OP.M4x3: case OP.M3x4: case OP.M3x3: case OP.M3x2: {
        const n = {20:4, 21:4, 22:3, 23:3, 24:3}[ins.op], rows = {20:4, 21:3, 22:4, 23:3, 24:2}[ins.op];
        const sw = n === 4 ? '' : '.xyz', dotOf = k => `dot(t${sw}, (${read(s[1], k)})${sw})`;
        emit(`{ vec4 t = ${a()};`); depth++;
        write(ins.dst, `vec4(${Array.from({length:4}, (_, k) => (k < rows ? dotOf(k) : '0.0')).join(', ')})`);
        depth--; emit('}'); break;
      }
      case OP.CMP: case OP.CND: {
        const test = ins.op === OP.CMP ? k => `t.${C[k]} >= 0.0` : k => `t.${C[k]} > 0.5`;
        emit(`{ vec4 t = ${a()}, p = ${b()}, q = ${c()};`); depth++;
        write(ins.dst, `vec4(${[0, 1, 2, 3].map(k => `${test(k)} ? p.${C[k]} : q.${C[k]}`).join(', ')})`);
        depth--; emit('}'); break;
      }
      case OP.DP2ADD: write(ins.dst, scalar(`dot((${a()}).xy, (${b()}).xy) + (${c()}).x`)); break;
      case OP.REP: {
        const k = loops.length;
        loops.push('rep');
        emit(`for (int k${k} = 0, n${k} = min(int((${a()}).x), 255); k${k} < n${k}; k${k}++) {`); depth++;
        break;
      }
      case OP.ENDREP: if (loops.pop() !== 'rep') throw new Unsupported('unbalanced rep'); depth--; emit('}'); break;
      case OP.LOOP: {
        const k = loops.length;
        loops.push('loop');
        emit(`{ int savedL${k} = aL; ivec4 L${k} = ivec4(${read(s[1])}); aL = L${k}.y;`); depth++;
        emit(`for (int k${k} = 0; k${k} < min(L${k}.x, 255); k${k}++) {`); depth++;
        break;
      }
      case OP.ENDLOOP: {
        const k = loops.length - 1;
        if (loops.pop() !== 'loop') throw new Unsupported('unbalanced loop');
        emit(`aL += L${k}.z;`); depth--; emit('}'); emit(`aL = savedL${k};`); depth--; emit('}');
        break;
      }
      case OP.IF: emit(`if ((${a()}).x != 0.0) {`); depth++; break;
      case OP.IFC: emit(`if ((${a()}).x ${CMP[ins.compare] ?? (() => { throw new Unsupported('comparison'); })()} (${b()}).x) {`); depth++; break;
      case OP.ELSE: depth--; emit('} else {'); depth++; break;
      case OP.ENDIF: depth--; emit('}'); break;
      case OP.BREAK: if (!loops.length) throw new Unsupported('break outside a loop'); emit('break;'); break;
      case OP.BREAKC: if (!loops.length) throw new Unsupported('break outside a loop'); emit(`if ((${a()}).x ${CMP[ins.compare]} (${b()}).x) break;`); break;
      default: throw new Unsupported(`opcode ${ins.op}`);
    }
  }
  if (loops.length || depth !== 1) throw new Unsupported('unbalanced control flow');
  // vs_3_0 outputs are matched by their declared usage
  if (vs3) for (const d of program.outputs) {
    const n = d.reg.num;
    if (d.usage === 0) emit(`oPos = o[${n}];`);
    else if (d.usage === 10 && d.index < 2) emit(`oD[${d.index}] = o[${n}];`);
    else if (d.usage === 5 && d.index < 8) emit(`oT[${d.index}] = o[${n}];`);
    else if (d.usage === 11) emit(`oFog = o[${n}].x; fogSet = true;`);
  }
  const inputs = program.inputs.map(d => ({num:d.reg.num, usage:d.usage, index:d.index}));
  if (inputs.some(d => d.num > 15)) throw new Unsupported('input register above v15');
  const decl = [`vec4 r[${Math.max(1, maxTemp)}];`, 'vec4 a0 = vec4(0.0);', 'int aL = 0;', ...(vs3 ? ['vec4 o[12];'] : [])];
  const init = [`for (int i = 0; i < ${Math.max(1, maxTemp)}; i++) r[i] = vec4(0.0);`, ...(vs3 ? ['for (int i = 0; i < 12; i++) o[i] = vec4(0.0, 0.0, 0.0, 1.0);'] : [])];
  return {source:[...decl.map(l => '  ' + l), ...init.map(l => '  ' + l), ...out].join('\n'), inputs, temps:maxTemp};
}
