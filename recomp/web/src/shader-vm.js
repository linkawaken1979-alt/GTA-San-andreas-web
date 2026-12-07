// Interpreter for Direct3D 9 vertex shader bytecode (vs_1_1 .. vs_3_0): the shaders the game
// creates are parsed once into an instruction list and run per vertex by the software renderer.
// Format: https://learn.microsoft.com/en-us/windows-hardware/drivers/display/shader-code-format
// Unsupported opcodes are reported (not silently skipped) through `program.unsupported`.
const OP = {NOP:0, MOV:1, ADD:2, SUB:3, MAD:4, MUL:5, RCP:6, RSQ:7, DP3:8, DP4:9, MIN:10, MAX:11, SLT:12, SGE:13, EXP:14, LOG:15,
  LIT:16, DST:17, LRP:18, FRC:19, M4x4:20, M4x3:21, M3x4:22, M3x3:23, M3x2:24, CALL:25, CALLNZ:26, LOOP:27, RET:28, ENDLOOP:29,
  LABEL:30, DCL:31, POW:32, CRS:33, SGN:34, ABS:35, NRM:36, SINCOS:37, REP:38, ENDREP:39, IF:40, IFC:41, ELSE:42, ENDIF:43,
  BREAK:44, BREAKC:45, MOVA:46, DEFB:47, DEFI:48, EXPP:78, LOGP:79, CND:80, DEF:81, CMP:88, DP2ADD:90, SETP:94, TEXLDL:95, END:0xffff};
// Parameter counts (destination + sources) for SM1 shaders, whose instruction tokens carry no length.
const PARAMS = {0:0, 1:2, 2:3, 3:3, 4:4, 5:3, 6:2, 7:2, 8:3, 9:3, 10:3, 11:3, 12:3, 13:3, 14:2, 15:2, 16:2, 17:3, 18:4, 19:2,
  20:3, 21:3, 22:3, 23:3, 24:3, 31:2, 32:3, 33:3, 34:4, 35:2, 36:2, 37:4, 46:2, 78:2, 79:2, 81:5, 47:2, 48:5};
export const REG = {TEMP:0, INPUT:1, CONST:2, ADDR:3, RASTOUT:4, ATTROUT:5, TEXCRDOUT:6, CONSTINT:7, OUTPUT:6, LOOP:15, CONSTBOOL:14, PREDICATE:19};
const regType = t => ((t >>> 28) & 7) | ((t >>> 8) & 0x18);

export function parseShader(words) {
  const version = words[0], major = (version >>> 8) & 0xff, minor = version & 0xff, isVS = (version >>> 16) === 0xfffe;
  const program = {version:`${isVS ? 'vs' : 'ps'}_${major}_${minor}`, isVS, major, inputs:[], outputs:[], defs:[], defi:[], defb:[], code:[], unsupported:new Set()};
  let i = 1;
  const src = () => {
    const t = words[i++], p = {type:regType(t), num:t & 0x7ff, swizzle:(t >>> 16) & 0xff, mod:(t >>> 24) & 0xf, relative:!!(t & 0x2000), rel:null};
    if (p.relative) p.rel = major >= 2 ? (() => { const r = words[i++]; return {type:regType(r), num:r & 0x7ff, comp:(r >>> 16) & 3}; })() : {type:REG.ADDR, num:0, comp:0};
    return p;
  };
  const dst = () => { const t = words[i++]; return {type:regType(t), num:t & 0x7ff, mask:(t >>> 16) & 0xf, sat:!!((t >>> 20) & 1), relative:!!(t & 0x2000)}; };
  while (i < words.length) {
    const token = words[i], op = token & 0xffff;
    if (op === 0xfffe) { i += 1 + ((token >>> 16) & 0x7fff); continue; } // comment block
    if (op === OP.END) break;
    i++;
    const length = major >= 2 ? (token >>> 24) & 0xf : (PARAMS[op] ?? -1);
    if (length < 0) { program.unsupported.add(`opcode ${op}`); break; }
    const end = i + length;
    if (op === OP.DCL) {
      const usageToken = words[i++], d = dst();
      const decl = {usage:usageToken & 0x1f, index:(usageToken >>> 16) & 0xf, reg:d};
      (d.type === REG.INPUT ? program.inputs : program.outputs).push(decl);
    } else if (op === OP.DEF || op === OP.DEFI) {
      const d = dst(), v = [words[i], words[i + 1], words[i + 2], words[i + 3]]; i += 4;
      if (op === OP.DEF) program.defs.push({num:d.num, value:new Float32Array(new Uint32Array(v).buffer)}); else program.defi.push({num:d.num, value:new Int32Array(new Uint32Array(v).buffer)});
    } else if (op === OP.DEFB) { const d = dst(); program.defb.push({num:d.num, value:words[i++]}); }
    else {
      const ins = {op, dst:null, src:[], predicated:!!(token & 0x10000000)};
      const noDst = op === OP.REP || op === OP.LOOP || op === OP.IF || op === OP.IFC || op === OP.BREAKC || op === OP.CALL || op === OP.CALLNZ || op === OP.LABEL || op === OP.ENDREP || op === OP.ENDLOOP || op === OP.ELSE || op === OP.ENDIF || op === OP.BREAK || op === OP.RET || op === OP.NOP;
      if (!noDst && length > 0) ins.dst = dst();
      while (i < end) ins.src.push(src());
      ins.compare = (token >>> 16) & 7;
      program.code.push(ins);
    }
    i = end;
  }
  return program;
}

const NEG = 1;
export function runVertexShader(program, inputs, consts) {
  // inputs: Map regNum -> Float32-like [4]; consts: {f:Float32Array(1024), i:Int32Array, b:Int32Array}
  const r = [], c = consts.f, out = {pos:[0, 0, 0, 1], fog:null, color:[[1, 1, 1, 1], [0, 0, 0, 0]], tex:[], o:[]};
  const a0 = [0, 0, 0, 0]; let aL = 0;
  const local = new Map(); for (const d of program.defs) local.set(d.num, d.value);
  const localI = new Map(); for (const d of program.defi) localI.set(d.num, d.value);
  const temp = n => (r[n] ??= [0, 0, 0, 0]);
  function regValue(p) {
    let num = p.num;
    if (p.relative) num += p.rel.type === REG.LOOP ? aL : Math.floor(a0[p.rel.comp]);
    switch (p.type) {
      case REG.TEMP: return temp(num);
      case REG.INPUT: return inputs.get(num) ?? [0, 0, 0, 1];
      case REG.CONST: { const l = local.get(num); return l ? [...l] : [c[num * 4] ?? 0, c[num * 4 + 1] ?? 0, c[num * 4 + 2] ?? 0, c[num * 4 + 3] ?? 0]; }
      case REG.ADDR: return a0;
      case REG.CONSTINT: { const l = localI.get(num) ?? consts.i?.subarray(num * 4, num * 4 + 4) ?? [0, 0, 0, 0]; return [...l]; }
      case REG.CONSTBOOL: return [consts.b?.[num] ? 1 : 0, 0, 0, 0];
      case REG.LOOP: return [aL, 0, 0, 0];
      default: return [0, 0, 0, 0];
    }
  }
  function read(p) {
    const v = regValue(p), s = p.swizzle;
    let x = [v[s & 3], v[(s >> 2) & 3], v[(s >> 4) & 3], v[(s >> 6) & 3]];
    switch (p.mod) {
      case 0: break; case NEG: x = x.map(e => -e); break;
      case 11: x = x.map(Math.abs); break; case 12: x = x.map(e => -Math.abs(e)); break;
      case 2: x = x.map(e => e - 0.5); break; case 3: x = x.map(e => 0.5 - e); break;
      case 4: x = x.map(e => 2 * e - 1); break; case 5: x = x.map(e => 1 - 2 * e); break;
      case 6: x = x.map(e => 1 - e); break; case 7: x = x.map(e => 2 * e); break; case 8: x = x.map(e => -2 * e); break;
      default: program.unsupported.add(`source modifier ${p.mod}`);
    }
    return x;
  }
  function write(d, v) {
    let target;
    switch (d.type) {
      case REG.TEMP: target = temp(d.num); break;
      case REG.ADDR: target = a0; break;
      case REG.RASTOUT: if (d.num === 0) target = out.pos; else if (d.num === 1) { out.fog = v[0]; return; } else return; break;
      case REG.ATTROUT: target = out.color[d.num] ??= [0, 0, 0, 0]; break;
      case REG.OUTPUT: if (program.major >= 3) target = out.o[d.num] ??= [0, 0, 0, 1]; else target = out.tex[d.num] ??= [0, 0, 0, 1]; break;
      default: program.unsupported.add(`destination register type ${d.type}`); return;
    }
    for (let k = 0; k < 4; k++) if (d.mask & (1 << k)) target[k] = d.sat ? Math.min(1, Math.max(0, v[k])) : v[k];
  }
  const dot = (a, b, n) => { let s = 0; for (let k = 0; k < n; k++) s += a[k] * b[k]; return s; };
  const code = program.code;
  const loops = [];
  for (let pc = 0, steps = 0; pc < code.length; pc++) {
    if (++steps > 100000) { program.unsupported.add('instruction limit'); break; }
    const ins = code[pc], s = ins.src;
    switch (ins.op) {
      case OP.NOP: break;
      case OP.MOV: write(ins.dst, read(s[0])); break;
      case OP.MOVA: write(ins.dst, read(s[0]).map(Math.round)); break;
      case OP.ADD: { const a = read(s[0]), b = read(s[1]); write(ins.dst, a.map((x, k) => x + b[k])); break; }
      case OP.SUB: { const a = read(s[0]), b = read(s[1]); write(ins.dst, a.map((x, k) => x - b[k])); break; }
      case OP.MUL: { const a = read(s[0]), b = read(s[1]); write(ins.dst, a.map((x, k) => x * b[k])); break; }
      case OP.MAD: { const a = read(s[0]), b = read(s[1]), e = read(s[2]); write(ins.dst, a.map((x, k) => x * b[k] + e[k])); break; }
      case OP.RCP: { const x = read(s[0])[0]; const v = x === 0 ? Infinity : 1 / x; write(ins.dst, [v, v, v, v]); break; }
      case OP.RSQ: { const x = Math.abs(read(s[0])[0]); const v = x === 0 ? Infinity : 1 / Math.sqrt(x); write(ins.dst, [v, v, v, v]); break; }
      case OP.DP3: { const v = dot(read(s[0]), read(s[1]), 3); write(ins.dst, [v, v, v, v]); break; }
      case OP.DP4: { const v = dot(read(s[0]), read(s[1]), 4); write(ins.dst, [v, v, v, v]); break; }
      case OP.MIN: { const a = read(s[0]), b = read(s[1]); write(ins.dst, a.map((x, k) => Math.min(x, b[k]))); break; }
      case OP.MAX: { const a = read(s[0]), b = read(s[1]); write(ins.dst, a.map((x, k) => Math.max(x, b[k]))); break; }
      case OP.SLT: { const a = read(s[0]), b = read(s[1]); write(ins.dst, a.map((x, k) => (x < b[k] ? 1 : 0))); break; }
      case OP.SGE: { const a = read(s[0]), b = read(s[1]); write(ins.dst, a.map((x, k) => (x >= b[k] ? 1 : 0))); break; }
      case OP.EXP: case OP.EXPP: { const v = 2 ** read(s[0])[0]; write(ins.dst, [v, v, v, v]); break; }
      case OP.LOG: case OP.LOGP: { const x = Math.abs(read(s[0])[0]); const v = x === 0 ? -Infinity : Math.log2(x); write(ins.dst, [v, v, v, v]); break; }
      case OP.POW: { const v = Math.abs(read(s[0])[0]) ** read(s[1])[0]; write(ins.dst, [v, v, v, v]); break; }
      case OP.FRC: write(ins.dst, read(s[0]).map(x => x - Math.floor(x))); break;
      case OP.ABS: write(ins.dst, read(s[0]).map(Math.abs)); break;
      case OP.SGN: write(ins.dst, read(s[0]).map(Math.sign)); break;
      case OP.LRP: { const t = read(s[0]), a = read(s[1]), b = read(s[2]); write(ins.dst, t.map((x, k) => b[k] + x * (a[k] - b[k]))); break; }
      case OP.NRM: { const a = read(s[0]), l = Math.hypot(a[0], a[1], a[2]) || 1; write(ins.dst, [a[0] / l, a[1] / l, a[2] / l, a[3] / l]); break; }
      case OP.CRS: { const a = read(s[0]), b = read(s[1]); write(ins.dst, [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0], 0]); break; }
      case OP.LIT: { const a = read(s[0]), d = Math.max(0, a[0]), p = Math.min(128, Math.max(-128, a[3])); write(ins.dst, [1, d, a[0] > 0 ? Math.max(0, a[1]) ** p : 0, 1]); break; }
      case OP.DST: { const a = read(s[0]), b = read(s[1]); write(ins.dst, [1, a[1] * b[1], a[2], b[3]]); break; }
      case OP.SINCOS: { const x = read(s[0])[0]; write(ins.dst, [Math.cos(x), Math.sin(x), 0, 0]); break; }
      case OP.M4x4: case OP.M4x3: case OP.M3x4: case OP.M3x3: case OP.M3x2: {
        const n = {20:4, 21:4, 22:3, 23:3, 24:3}[ins.op], rows = {20:4, 21:3, 22:4, 23:3, 24:2}[ins.op], v = read(s[0]), res = [0, 0, 0, 0];
        for (let k = 0; k < rows; k++) res[k] = dot(v, read({...s[1], num:s[1].num + k}), n);
        write(ins.dst, res); break;
      }
      case OP.CMP: { const a = read(s[0]), b = read(s[1]), e = read(s[2]); write(ins.dst, a.map((x, k) => (x >= 0 ? b[k] : e[k]))); break; }
      case OP.CND: { const a = read(s[0]), b = read(s[1]), e = read(s[2]); write(ins.dst, a.map((x, k) => (x > 0.5 ? b[k] : e[k]))); break; }
      case OP.DP2ADD: { const a = read(s[0]), b = read(s[1]), v = a[0] * b[0] + a[1] * b[1] + read(s[2])[0]; write(ins.dst, [v, v, v, v]); break; }
      case OP.REP: { const n = read(s[0])[0]; loops.push({start:pc, left:n}); if (n <= 0) pc = skipTo(code, pc, OP.REP, OP.ENDREP); break; }
      case OP.ENDREP: { const l = loops[loops.length - 1]; if (--l.left > 0) pc = l.start; else loops.pop(); break; }
      case OP.LOOP: { const v = read(s[1]); const saved = aL; aL = v[1]; loops.push({start:pc, left:v[0], step:v[2], saved}); if (v[0] <= 0) { pc = skipTo(code, pc, OP.LOOP, OP.ENDLOOP); aL = saved; loops.pop(); } break; }
      case OP.ENDLOOP: { const l = loops[loops.length - 1]; aL += l.step; if (--l.left > 0) pc = l.start; else { aL = l.saved; loops.pop(); } break; }
      case OP.IF: if (!read(s[0])[0]) pc = skipToElse(code, pc); break;
      case OP.IFC: { const a = read(s[0])[0], b = read(s[1])[0]; if (!compare(ins.compare, a, b)) pc = skipToElse(code, pc); break; }
      case OP.ELSE: pc = skipTo(code, pc, OP.IF, OP.ENDIF, true); break;
      case OP.ENDIF: break;
      default: program.unsupported.add(`opcode ${ins.op}`);
    }
  }
  // vs_3_0 outputs are matched by their declared usage
  if (program.major >= 3) for (const d of program.outputs) {
    const v = out.o[d.reg.num]; if (!v) continue;
    if (d.usage === 0) out.pos = v; else if (d.usage === 10) out.color[d.index] = v; else if (d.usage === 5) out.tex[d.index] = v; else if (d.usage === 11) out.fog = v[0];
  }
  return out;
}
function compare(c, a, b) { return c === 1 ? a > b : c === 2 ? a === b : c === 3 ? a >= b : c === 4 ? a < b : c === 5 ? a !== b : c === 6 ? a <= b : false; }
function skipTo(code, pc, open, close, fromElse = false) {
  let depth = 0;
  for (let k = pc + 1; k < code.length; k++) {
    const op = code[k].op;
    if (op === open || (open === OP.IF && op === OP.IFC)) depth++;
    else if (op === close) { if (depth === 0) return k; depth--; }
  }
  return code.length;
}
function skipToElse(code, pc) {
  let depth = 0;
  for (let k = pc + 1; k < code.length; k++) {
    const op = code[k].op;
    if (op === OP.IF || op === OP.IFC) depth++;
    else if (op === OP.ENDIF) { if (depth === 0) return k; depth--; }
    else if (op === OP.ELSE && depth === 0) return k;
  }
  return code.length;
}
