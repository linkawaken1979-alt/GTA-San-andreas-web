// Loader for the game's own x86 DLLs (eax.dll, vorbisFile.dll, vorbis.dll, ogg.dll): the original
// code is mapped into guest memory, relocated, its imports are bound (other game DLLs recursively,
// Windows APIs through host gateways) and its DllMain runs as guest code.
// Difference from Windows, documented: the EXE's static imports of these DLLs are bound lazily on
// first call (like delay-load), so their DllMain runs then instead of before WinMain.
import {parsePE} from './pe.js';
import {call} from './user32.js';

const MODULE_BASE = 0x65000000, MODULE_LIMIT = 0x6f000000;
// The game's DLLs always load at these bases, so the static recompiler (recomp/) can lift them
// at the same addresses. Unknown DLLs get sequential bases from MODULE_BASE.
export const FIXED_DLL_BASES = Object.freeze({'eax.dll':0x61000000, 'ogg.dll':0x62000000, 'vorbis.dll':0x63000000, 'vorbisfile.dll':0x64000000});
const align = (v, a) => Math.ceil(v / a) * a;

export function installDllLoader({define, mem, state, files, setError, exeImports}) {
  const loader = state.loader = {modules:new Map(), nextBase:MODULE_BASE, log:[]};
  const fileName = dll => dll.replace(/^.*[\\/]/, '');
  loader.isLocal = dll => { const st = files.stat(fileName(dll)); return !!st && !st.directory && /\.dll$/i.test(dll); };
  loader.byBase = base => [...loader.modules.values()].find(m => m.base === base) ?? null;

  function exportAddress(mod, {name, ordinal}, ctl) {
    const e = name ? mod.pe.exports.find(x => x.names.includes(name)) : mod.pe.exports.find(x => x.ordinal === ordinal);
    if (!e) return 0;
    if (e.forwarder) { ctl.unsupported(`export forwarder ${mod.name}!${name ?? '#' + ordinal} -> ${e.forwarder}`); return 0; }
    return mod.base + e.rva;
  }
  loader.exportAddress = exportAddress;

  /** Generator: loads (once) a game DLL and everything it needs; returns the module record. */
  function* load(dll, ctl) {
    const key = fileName(dll).toLowerCase();
    if (loader.modules.has(key)) return loader.modules.get(key);
    const src = files.open(fileName(dll));
    if (!src) { setError(126); return null; }
    const bytes = new Uint8Array(src.size); src.read(0, bytes); src.close();
    const pe = parsePE(bytes);
    const size = align(pe.imageSize, 0x10000), base = FIXED_DLL_BASES[key] ?? loader.nextBase;
    if (base + size > MODULE_LIMIT) throw new Error('module address space exhausted');
    if (!FIXED_DLL_BASES[key]) loader.nextBase += size;
    mem.mapCode(base, align(pe.imageSize, 4096));
    mem.writeBytes(base, bytes.subarray(0, pe.headerSize));
    for (const s of pe.sections) if (s.rawSize) mem.writeBytes(base + s.rva, bytes.subarray(s.rawOffset, s.rawOffset + Math.min(s.rawSize, s.extent)));
    const delta = (base - pe.imageBase) | 0;
    for (const rva of pe.relocations) mem.write32(base + rva, (mem.read32(base + rva) + delta) >>> 0);
    const mod = {name:key, base, pe, size, initialized:false};
    loader.modules.set(key, mod);
    loader.log.push(`${key} @0x${base.toString(16)} (${pe.relocations.length} relocations)`);
    for (const group of pe.imports) {
      if (group.delayed) continue;
      const local = loader.isLocal(group.dll), dep = local ? yield* load(group.dll, ctl) : null;
      for (const sym of group.symbols) {
        const address = dep ? exportAddress(dep, sym, ctl) : ctl.gateway(group.dll, sym.name ?? `#${sym.ordinal}`);
        if (!address) throw new Error(`${key}: unresolved import ${group.dll}!${sym.name ?? '#' + sym.ordinal}`);
        mem.write32(base + sym.iatRva, address);
      }
    }
    if (pe.tls) ctl.unsupported(`${key} has a TLS directory (static TLS for DLLs is not implemented)`);
    if (pe.entryRva) {
      const ok = yield call(base + pe.entryRva, [base, 1 /* DLL_PROCESS_ATTACH */, 0]);
      if (!ok) { loader.modules.delete(key); setError(1114); return null; } // ERROR_DLL_INIT_FAILED
    }
    mod.initialized = true;
    return mod;
  }
  loader.load = load;

  // Lazy binding of the EXE's static imports from game DLLs: load, patch every IAT slot of that
  // DLL with the real export, then continue into the real function with the caller's stack intact.
  loader.lazyEntry = imported => ({argc:0, dll:imported.dll, name:imported.name ?? `#${imported.ordinal}`, fn:function* (arg, ctl) {
    const mod = yield* load(imported.dll, ctl);
    if (!mod) { ctl.unsupported(`loading ${imported.dll} failed (DllMain or missing file)`); return 0; }
    for (const group of exeImports) if (group.dll.toLowerCase() === imported.dll.toLowerCase())
      for (const sym of group.symbols) { const a = exportAddress(mod, sym, ctl); if (a) mem.write32(sym.iatVA, a); }
    const target = exportAddress(mod, imported, ctl);
    if (!target) { ctl.unsupported(`${imported.dll} has no export ${imported.name ?? '#' + imported.ordinal}`); return 0; }
    return {jumpTo:target};
  }});
  return loader;
}
