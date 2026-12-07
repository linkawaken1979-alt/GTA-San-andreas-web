// Win32 API layer for the guest. Every entry declares its stdcall argument count and
// a real contract (structure sizes, error codes). Unknown APIs are NOT stubbed: the
// runtime stops with `blocked-on-win32-api` so each missing function is visible.
import {hex} from './pe.js';
import {installUser32} from './user32.js';
import {installKernel32Io} from './kernel32-io.js';
import {installDirectX} from './directx.js';
import {installDllLoader} from './dll-loader.js';
import {createHeap} from './heap.js';

// Explicit guest Windows profile (Windows XP SP3, the era San Andreas targets).
// It is deliberately independent from the host OS.
export const GUEST_WINDOWS = Object.freeze({
  major:5, minor:1, build:2600, platform:2, servicePack:'Service Pack 3',
  commandLine:'"C:\\Program Files\\Rockstar Games\\GTA San Andreas\\gta_sa.exe"',
  moduleDirectory:'C:\\Program Files\\Rockstar Games\\GTA San Andreas',
  acp:1252,
});

export const ERROR = Object.freeze({
  SUCCESS:0, FILE_NOT_FOUND:2, INVALID_HANDLE:6, NOT_ENOUGH_MEMORY:8, INVALID_PARAMETER:87,
  INSUFFICIENT_BUFFER:122, MOD_NOT_FOUND:126, PROC_NOT_FOUND:127,
});

const HEAP_BASE = 0x10000000, HEAP_CHUNK = 0x1000000, HEAP_LIMIT = 0x50000000;
const HEAP_ZERO_MEMORY = 8;
const TLS_MINIMUM = 64, TLS_OUT_OF_INDEXES = 0xffffffff;
const STD_INPUT = 0xfffffff6, STD_OUTPUT = 0xfffffff5, STD_ERROR = 0xfffffff4;
const align = (v, a) => Math.ceil(v / a) * a;

/**
 * @param mem  guest memory access {read32,write32,readBytes,writeBytes,map(address,size)}
 * @param ctx  {imageBase, tebAddress}
 */
export function createWin32(mem, ctx, profile = GUEST_WINDOWS) {
  const state = {
    lastError:0, heaps:new Map(), nextHeapHandle:HEAP_BASE - 0x1000, tls:new Array(TLS_MINIMUM).fill(null),
    calls:new Map(), strings:new Map(), criticalSections:new Set(), threadId:0x1000, processId:0x0f00,
    environment:null, commandLine:null, exceptionFilter:0,
  };
  const encoder = new TextEncoder();
  const setError = code => { state.lastError = code; };

  // src/heap.js: blocks are 16-aligned and keep their old contents when reused (zeroed only on request, like a
  // real heap); freed neighbours are merged so the window does not fill up with unusable free memory.
  const heap = state.heap = createHeap({base:HEAP_BASE, limit:HEAP_LIMIT, chunk:HEAP_CHUNK, map:(address, size) => mem.map(address, size)});
  state.heapOrigin = {host:{n:0, bytes:0}, guest:{n:0, bytes:0}}; // who asks for memory: the host's own objects or the game's HeapAlloc
  function allocateFor(origin, size, flags) {
    const pointer = heap.allocate(size);
    if (pointer && (flags & HEAP_ZERO_MEMORY)) mem.writeBytes(pointer, new Uint8Array(size));
    if (pointer) { origin.n++; origin.bytes += size; }
    return pointer;
  }
  const heapAllocate = (size, flags = 0) => allocateFor(state.heapOrigin.host, size, flags);
  const heapFree = pointer => heap.free(pointer);
  // Persistent guest string (kept alive for the process lifetime).
  function internString(key, text) {
    if (state.strings.has(key)) return state.strings.get(key);
    const bytes = encoder.encode(text + '\0');
    const pointer = heapAllocate(bytes.length);
    mem.writeBytes(pointer, bytes); state.strings.set(key, pointer); return pointer;
  }

  // Each handler receives (arg, ctl). arg(i) is the i-th 32-bit stack argument.
  // It returns the 32-bit value for EAX, or {eax, edx} for 64-bit results.
  const table = new Map();
  const define = (dll, name, argc, fn) => { const entry = {argc, fn, dll, name}; table.set(`${dll.toLowerCase()}!${name}`, entry); return entry; };

  define('kernel32.dll', 'GetVersionExA', 1, arg => {
    const out = arg(0), size = mem.read32(out);
    if (size !== 148 && size !== 156) { setError(ERROR.INVALID_PARAMETER); return 0; }
    const info = new Uint8Array(size), view = new DataView(info.buffer);
    view.setUint32(0, size, true); view.setUint32(4, profile.major, true);
    view.setUint32(8, profile.minor, true); view.setUint32(12, profile.build, true);
    view.setUint32(16, profile.platform, true);
    info.set(encoder.encode(profile.servicePack), 20);
    mem.writeBytes(out, info); return 1;
  });
  define('kernel32.dll', 'GetLastError', 0, () => state.lastError);
  define('kernel32.dll', 'SetLastError', 1, arg => { setError(arg(0)); return 0; });
  define('kernel32.dll', 'GetCurrentThreadId', 0, () => state.threadId);
  define('kernel32.dll', 'GetCurrentProcessId', 0, () => state.processId);
  define('kernel32.dll', 'GetCurrentProcess', 0, () => 0xffffffff);
  define('kernel32.dll', 'GetCurrentThread', 0, () => 0xfffffffe);
  define('kernel32.dll', 'GetACP', 0, () => profile.acp);
  define('kernel32.dll', 'GetOEMCP', 0, () => 437);

  define('kernel32.dll', 'GetCommandLineA', 0, () => internString('commandLine', profile.commandLine));
  define('kernel32.dll', 'GetModuleHandleA', 1, arg => {
    if (arg(0) === 0) return ctx.imageBase;
    const name = mem.readCString(arg(0)).toLowerCase();
    if (name === 'gta_sa.exe' || name === 'gta_sa') return ctx.imageBase;
    const m = state.moduleFor?.(name); if (m != null) return m;
    const local = state.loader?.modules.get(name.replace(/^.*[\\/]/, '').replace(/(\.dll)?$/i, '.dll')); if (local) return local.base;
    setError(ERROR.MOD_NOT_FOUND); return 0; // other modules need a real loader
  });
  define('kernel32.dll', 'GetModuleFileNameA', 3, arg => {
    if (arg(0) !== 0 && arg(0) !== ctx.imageBase) { setError(ERROR.MOD_NOT_FOUND); return 0; }
    const path = encoder.encode(profile.commandLine.replaceAll('"', '')), size = arg(2);
    if (size === 0) return 0;
    const n = Math.min(path.length, size - 1), out = new Uint8Array(n + 1);
    out.set(path.subarray(0, n)); mem.writeBytes(arg(1), out);
    if (n < path.length) { setError(ERROR.INSUFFICIENT_BUFFER); return size; }
    return n;
  });
  define('kernel32.dll', 'GetStartupInfoA', 1, arg => {
    const info = new Uint8Array(68); new DataView(info.buffer).setUint32(0, 68, true);
    mem.writeBytes(arg(0), info); return 0; // dwFlags=0: no show window / std handles
  });
  define('kernel32.dll', 'GetEnvironmentStrings', 0, () =>
    state.environment ??= (() => { const b = encoder.encode('SystemRoot=C:\\WINDOWS\0\0'), p = heapAllocate(b.length); mem.writeBytes(p, b); return p; })());
  define('kernel32.dll', 'GetEnvironmentStringsA', 0, () => table.get('kernel32.dll!GetEnvironmentStrings').fn());
  define('kernel32.dll', 'FreeEnvironmentStringsA', 1, () => 1);
  define('kernel32.dll', 'GetStdHandle', 1, arg => {
    const which = arg(0);
    return which === STD_INPUT ? 3 : which === STD_OUTPUT ? 7 : which === STD_ERROR ? 11 : (setError(ERROR.INVALID_HANDLE), 0xffffffff);
  });
  define('kernel32.dll', 'GetFileType', 1, arg => ([3, 7, 11].includes(arg(0)) ? 2 /* FILE_TYPE_CHAR */ : (setError(ERROR.INVALID_HANDLE), 0)));
  define('kernel32.dll', 'SetHandleCount', 1, arg => arg(0));
  define('kernel32.dll', 'SetUnhandledExceptionFilter', 1, arg => { const old = state.exceptionFilter; state.exceptionFilter = arg(0); return old; });

  // Heap: every HeapCreate/GetProcessHeap handle shares the one allocator (src/heap.js).
  define('kernel32.dll', 'HeapCreate', 3, () => {
    const handle = (state.nextHeapHandle += 0x10); state.heaps.set(handle, {destroyed:false}); return handle;
  });
  define('kernel32.dll', 'GetProcessHeap', 0, () => {
    if (!state.processHeap) { state.processHeap = (state.nextHeapHandle += 0x10); state.heaps.set(state.processHeap, {destroyed:false}); }
    return state.processHeap;
  });
  define('kernel32.dll', 'HeapDestroy', 1, arg => { const h = state.heaps.get(arg(0)); if (!h) { setError(ERROR.INVALID_HANDLE); return 0; } h.destroyed = true; return 1; });
  define('kernel32.dll', 'HeapAlloc', 3, arg => {
    if (!state.heaps.has(arg(0))) { setError(ERROR.INVALID_HANDLE); return 0; }
    const p = allocateFor(state.heapOrigin.guest, arg(2), arg(1)); if (!p) setError(ERROR.NOT_ENOUGH_MEMORY); return p;
  });
  define('kernel32.dll', 'HeapFree', 3, arg => {
    if (arg(2) === 0) return 1;
    if (!heapFree(arg(2))) { setError(ERROR.INVALID_PARAMETER); return 0; }
    return 1;
  });
  define('kernel32.dll', 'HeapSize', 3, arg => heap.sizeOf(arg(2)) ?? 0xffffffff);
  define('kernel32.dll', 'HeapReAlloc', 4, arg => {
    const old = arg(2), oldSize = heap.sizeOf(old), size = arg(3), flags = arg(1);
    if (oldSize === undefined) { setError(ERROR.INVALID_PARAMETER); return 0; }
    // In place when the block's capacity still fits or the free memory right after it can be taken;
    // HEAP_REALLOC_IN_PLACE_ONLY (0x10) never moves it.
    if (heap.growInPlace(old, size)) {
      if ((flags & HEAP_ZERO_MEMORY) && size > oldSize) mem.writeBytes(old + oldSize, new Uint8Array(size - oldSize));
      return old;
    }
    if (flags & 0x10) { setError(ERROR.NOT_ENOUGH_MEMORY); return 0; }
    const p = allocateFor(state.heapOrigin.guest, size, flags); if (!p) return 0;
    mem.writeBytes(p, mem.readBytes(old, Math.min(oldSize, size))); heapFree(old); return p;
  });
  define('kernel32.dll', 'GlobalAlloc', 2, arg => allocateFor(state.heapOrigin.guest, arg(1), arg(0) & 0x40 ? HEAP_ZERO_MEMORY : 0));
  define('kernel32.dll', 'GlobalFree', 1, arg => { heapFree(arg(0)); return 0; });
  define('kernel32.dll', 'LocalAlloc', 2, arg => allocateFor(state.heapOrigin.guest, arg(1), arg(0) & 0x40 ? HEAP_ZERO_MEMORY : 0));
  define('kernel32.dll', 'LocalFree', 1, arg => { heapFree(arg(0)); return 0; });

  // Thread-local storage: slot allocation is process-wide, values are per thread (state.tls is
  // swapped by the scheduler on every context switch).
  state.tlsSlots = new Set();
  const tlsSlot = i => state.tlsSlots.has(i);
  define('kernel32.dll', 'TlsAlloc', 0, () => {
    for (let i = 0; i < TLS_MINIMUM; i++) if (!tlsSlot(i)) { state.tlsSlots.add(i); state.tls[i] = 0; return i; }
    setError(ERROR.NOT_ENOUGH_MEMORY); return TLS_OUT_OF_INDEXES;
  });
  define('kernel32.dll', 'TlsFree', 1, arg => { if (!tlsSlot(arg(0))) { setError(ERROR.INVALID_PARAMETER); return 0; } state.tlsSlots.delete(arg(0)); state.tls[arg(0)] = null; return 1; });
  define('kernel32.dll', 'TlsSetValue', 2, arg => { if (!tlsSlot(arg(0))) { setError(ERROR.INVALID_PARAMETER); return 0; } state.tls[arg(0)] = arg(1); return 1; });
  define('kernel32.dll', 'TlsGetValue', 1, arg => {
    if (!tlsSlot(arg(0))) { setError(ERROR.INVALID_PARAMETER); return 0; }
    setError(ERROR.SUCCESS); return state.tls[arg(0)] ?? 0;
  });
  define('kernel32.dll', 'GetVersion', 0, () => ((profile.build << 16) | (profile.minor << 8) | profile.major) >>> 0);

  // Critical sections are single-threaded: validate pointers, keep a recursion count.
  // CRITICAL_SECTION (24 bytes): +4 LockCount (-1 free), +8 RecursionCount, +0xC OwningThread. With guest
  // threads, entering a section owned by another thread blocks (the call is retried when this thread runs).
  define('kernel32.dll', 'InitializeCriticalSection', 1, arg => {
    const b = new Uint8Array(24); new DataView(b.buffer).setInt32(4, -1, true); mem.writeBytes(arg(0), b); state.criticalSections.add(arg(0)); return 0;
  });
  const enterSection = (cs, tryOnly) => {
    const owner = mem.read32(cs + 12), tid = state.threadId;
    if (owner === 0 || owner === tid) {
      mem.write32(cs + 12, tid); mem.write32(cs + 8, mem.read32(cs + 8) + 1); mem.write32(cs + 4, (mem.read32(cs + 4) + 1) >>> 0);
      return tryOnly ? 1 : 0;
    }
    return tryOnly ? 0 : {block:true, reason:`critical section ${hex(cs)} owned by thread ${hex(owner)}`};
  };
  define('kernel32.dll', 'EnterCriticalSection', 1, arg => enterSection(arg(0), false));
  define('kernel32.dll', 'TryEnterCriticalSection', 1, arg => enterSection(arg(0), true));
  define('kernel32.dll', 'LeaveCriticalSection', 1, arg => {
    const cs = arg(0);
    if (mem.read32(cs + 12) !== state.threadId) return 0; // not the owner: ignored (undefined behaviour in Windows)
    const n = mem.read32(cs + 8) - 1;
    mem.write32(cs + 8, Math.max(0, n)); mem.write32(cs + 4, (mem.read32(cs + 4) - 1) >>> 0);
    if (n <= 0) { mem.write32(cs + 12, 0); mem.write32(cs + 4, 0xffffffff); }
    return 0;
  });
  define('kernel32.dll', 'DeleteCriticalSection', 1, arg => { state.criticalSections.delete(arg(0)); return 0; });

  // ---- Process, environment and code pages --------------------------------------
  define('kernel32.dll', 'ExitProcess', 1, (arg, ctl) => { ctl.exit(arg(0)); return 0; });
  define('kernel32.dll', 'TerminateProcess', 2, (arg, ctl) => { if (arg(0) === 0xffffffff) ctl.exit(arg(1)); return 1; });
  define('kernel32.dll', 'GetEnvironmentStringsW', 0, () => state.environmentW ??= (() => {
    const text = 'SystemRoot=C:\\WINDOWS\0\0', b = new Uint8Array(text.length * 2);
    for (let i = 0; i < text.length; i++) new DataView(b.buffer).setUint16(i * 2, text.charCodeAt(i), true);
    const p = heapAllocate(b.length); mem.writeBytes(p, b); return p;
  })());
  define('kernel32.dll', 'FreeEnvironmentStringsW', 1, () => 1);
  define('kernel32.dll', 'IsValidCodePage', 1, arg => (arg(0) === 1252 || arg(0) === 437 || arg(0) === 65001 ? 1 : 0));
  define('kernel32.dll', 'IsValidLocale', 2, arg => (arg(0) === 0x409 ? 1 : 0));
  define('kernel32.dll', 'GetUserDefaultLCID', 0, () => 0x409);
  define('kernel32.dll', 'GetSystemDefaultLCID', 0, () => 0x409);
  define('kernel32.dll', 'GetCPInfo', 2, arg => {
    if (![1252, 437].includes(arg(0))) { setError(ERROR.INVALID_PARAMETER); return 0; }
    const info = new Uint8Array(20); const v = new DataView(info.buffer);
    v.setUint32(0, 1, true); info[4] = 0x3f; mem.writeBytes(arg(1), info); return 1; // single-byte code page
  });
  // Code pages 1252 / 437 are treated as Latin-1 for 0x00-0x7f and 0xa0-0xff;
  // 0x80-0x9f (cp1252 extras) map to '?' until a full table is needed.
  const toWide = b => (b < 0x80 || b >= 0xa0 ? b : 0x3f);
  const fromWide = c => (c < 0x100 && (c < 0x80 || c >= 0xa0) ? c : 0x3f);
  define('kernel32.dll', 'MultiByteToWideChar', 6, arg => {
    const [cp, , src, cb, out, cch] = [0, 1, 2, 3, 4, 5].map(arg);
    if (!(cp === 0 || cp === 1252 || cp === 437 || cp === 65001)) { setError(ERROR.INVALID_PARAMETER); return 0; }
    const len = (cb | 0) === -1 ? mem.readCString(src, 1 << 20).length + 1 : cb;
    if (cch === 0) return len;
    if (cch < len) { setError(ERROR.INSUFFICIENT_BUFFER); return 0; }
    const bytes = mem.readBytes(src, len), outBytes = new Uint8Array(len * 2), v = new DataView(outBytes.buffer);
    bytes.forEach((b, i) => v.setUint16(i * 2, toWide(b), true));
    mem.writeBytes(out, outBytes); return len;
  });
  define('kernel32.dll', 'WideCharToMultiByte', 8, arg => {
    const [cp, , src, cwc, out, cb] = [0, 1, 2, 3, 4, 5].map(arg);
    if (!(cp === 0 || cp === 1252 || cp === 437)) { setError(ERROR.INVALID_PARAMETER); return 0; }
    let len = cwc | 0;
    if (len === -1) { len = 0; while (mem.readBytes(src + len * 2, 2).some(Boolean)) len++; len++; }
    if (cb === 0) return len;
    if (cb < len) { setError(ERROR.INSUFFICIENT_BUFFER); return 0; }
    const raw = mem.readBytes(src, len * 2), v = new DataView(raw.buffer, raw.byteOffset), result = new Uint8Array(len);
    for (let i = 0; i < len; i++) result[i] = fromWide(v.getUint16(i * 2, true));
    mem.writeBytes(out, result);
    if (arg(7)) mem.write32(arg(7), 0); return len;
  });
  const ctype = c => {
    let f = 0; const ch = String.fromCharCode(c);
    if (/[A-Z\xc0-\xde]/.test(ch) && c !== 0xd7) f |= 0x1;
    if (/[a-z\xdf-\xff]/.test(ch) && c !== 0xf7) f |= 0x2;
    if (/[0-9]/.test(ch)) f |= 0x4;
    if (/[ \t\n\v\f\r]/.test(ch)) f |= 0x8;
    if (c === 0x20 || c === 0x09) f |= 0x40;
    if (/[!-\/:-@\[-`{-~]/.test(ch)) f |= 0x10;
    if (c < 0x20 || c === 0x7f) f |= 0x20;
    if (/[0-9A-Fa-f]/.test(ch)) f |= 0x80;
    if (/[A-Za-z\xc0-\xff]/.test(ch) && c !== 0xd7 && c !== 0xf7) f |= 0x100;
    return f;
  };
  const stringType = (info, src, count, out, wide) => {
    if (info !== 1) { setError(ERROR.INVALID_PARAMETER); return 0; } // only CT_CTYPE1 implemented
    const n = (count | 0) === -1 ? (wide ? 0 : mem.readCString(src, 1 << 20).length + 1) : count;
    const raw = mem.readBytes(src, n * (wide ? 2 : 1)), v = new DataView(raw.buffer, raw.byteOffset);
    const result = new Uint8Array(n * 2), rv = new DataView(result.buffer);
    for (let i = 0; i < n; i++) rv.setUint16(i * 2, ctype(wide ? v.getUint16(i * 2, true) : raw[i]), true);
    mem.writeBytes(out, result); return 1;
  };
  define('kernel32.dll', 'GetStringTypeA', 5, arg => stringType(arg(1), arg(2), arg(3), arg(4), false));
  define('kernel32.dll', 'GetStringTypeW', 4, arg => stringType(arg(0), arg(1), arg(2), arg(3), true));
  const mapString = (flags, src, cchSrc, dest, cchDest, wide) => {
    const unit = wide ? 2 : 1, n = (cchSrc | 0) === -1 ? (wide ? 0 : mem.readCString(src, 1 << 20).length + 1) : cchSrc;
    if (cchDest === 0) return n;
    if (cchDest < n) { setError(ERROR.INSUFFICIENT_BUFFER); return 0; }
    const raw = mem.readBytes(src, n * unit), out = new Uint8Array(raw), v = new DataView(out.buffer);
    for (let i = 0; i < n; i++) {
      let c = wide ? v.getUint16(i * 2, true) : out[i];
      if ((flags & 0x200) && c >= 0x61 && c <= 0x7a) c -= 0x20;
      if ((flags & 0x100) && c >= 0x41 && c <= 0x5a) c += 0x20;
      if (wide) v.setUint16(i * 2, c, true); else out[i] = c;
    }
    mem.writeBytes(dest, out); return n;
  };
  define('kernel32.dll', 'LCMapStringA', 6, arg => mapString(arg(1), arg(2), arg(3), arg(4), arg(5), false));
  define('kernel32.dll', 'LCMapStringW', 6, arg => mapString(arg(1), arg(2), arg(3), arg(4), arg(5), true));

  // ---- Time, atomics, virtual memory ----------------------------------------------
  const clock = ctx.clock ?? (() => performance.now());
  const t0 = clock();
  define('kernel32.dll', 'GetTickCount', 0, () => Math.floor(clock() - t0) + 60000);
  // 64-bit results written as two halves (these run thousands of times per frame: no BigInt, no buffers)
  const write64 = (ptr, v) => { mem.write32(ptr, v % 4294967296); mem.write32(ptr + 4, Math.floor(v / 4294967296)); };
  define('kernel32.dll', 'QueryPerformanceFrequency', 1, arg => { write64(arg(0), 1000000); return 1; });
  define('kernel32.dll', 'QueryPerformanceCounter', 1, arg => { write64(arg(0), Math.floor((clock() - t0) * 1000)); return 1; });
  define('kernel32.dll', 'GetSystemTimeAsFileTime', 1, arg => {
    // 100 ns units since 1601. Both terms are multiples of 16, so the sum stays exact in a double below 2^57.
    write64(arg(0), Date.now() * 10000 + 116444736000000000); return 0;
  });
  define('kernel32.dll', 'InterlockedIncrement', 1, arg => { const v = (mem.read32(arg(0)) + 1) >>> 0; mem.write32(arg(0), v); return v; });
  define('kernel32.dll', 'InterlockedDecrement', 1, arg => { const v = (mem.read32(arg(0)) - 1) >>> 0; mem.write32(arg(0), v); return v; });
  define('kernel32.dll', 'InterlockedExchange', 2, arg => { const old = mem.read32(arg(0)); mem.write32(arg(0), arg(1)); return old; });

  const VIRTUAL_BASE = 0x50000000, VIRTUAL_LIMIT = 0x6f000000;
  // Released regions go to a list sorted by address (neighbours merged) and are reused first-fit.
  state.virtualCursor = VIRTUAL_BASE; state.virtualRegions = new Map(); state.virtualFree = [];
  function virtualRelease(base, size) {
    const free = state.virtualFree; let i = 0;
    while (i < free.length && free[i].base < base) i++;
    free.splice(i, 0, {base, size});
    if (i + 1 < free.length && free[i].base + free[i].size === free[i + 1].base) { free[i].size += free[i + 1].size; free.splice(i + 1, 1); }
    if (i > 0 && free[i - 1].base + free[i - 1].size === free[i].base) { free[i - 1].size += free[i].size; free.splice(i, 1); }
  }
  function virtualTake(length) {
    const free = state.virtualFree, i = free.findIndex(r => r.size >= length);
    if (i < 0) return 0;
    const base = free[i].base;
    if (free[i].size === length) free.splice(i, 1); else { free[i].base += length; free[i].size -= length; }
    return base;
  }
  define('kernel32.dll', 'VirtualAlloc', 4, arg => {
    const [address, size, type] = [arg(0), arg(1), arg(2)];
    if (size === 0 || !(type & 0x3000)) { setError(ERROR.INVALID_PARAMETER); return 0; }
    if (address) { // commit inside an earlier reservation only
      for (const [base, region] of state.virtualRegions) if (address >= base && address + size <= base + region.size) return address;
      setError(ERROR.INVALID_PARAMETER); return 0;
    }
    const length = align(size, 0x10000);
    let base = virtualTake(length);
    if (!base) {
      if (state.virtualCursor + length > VIRTUAL_LIMIT) { setError(ERROR.NOT_ENOUGH_MEMORY); return 0; }
      base = state.virtualCursor; state.virtualCursor += length;
    }
    mem.map(base, length); state.virtualRegions.set(base, {size:length}); return base;
  });
  define('kernel32.dll', 'VirtualFree', 3, arg => {
    if (!(arg(2) & 0xc000)) { setError(ERROR.INVALID_PARAMETER); return 0; }
    if (arg(2) & 0x8000) { // MEM_RELEASE: the whole region (Windows requires its base address and size 0)
      const region = state.virtualRegions.get(arg(0));
      if (region) { state.virtualRegions.delete(arg(0)); virtualRelease(arg(0), region.size); }
    }
    return 1;
  });

  state.clock = clock;
  state.hasApi = (d, n) => table.has(`${d.toLowerCase()}!${n}`);
  const files = ctx.files ?? {open:() => null, stat:() => null, list:() => null};
  installKernel32Io({define, mem, state, setError, files, heapAllocate, encoder, profile});
  state.heapFree = heapFree; if (ctx.renderer) state.renderer = ctx.renderer;
  state.shadows = !!ctx.shadows;
  installDllLoader({define, mem, state, files, setError, exeImports:ctx.exeImports ?? []});
  installDirectX({define, mem, state, heapAllocate});
  installUser32({define, mem, state, setError, internString, heapAllocate, encoder});

  return {
    state, table, heapAllocate, heapFree,
    lookup: (dll, name, imported) => table.get(`${dll.toLowerCase()}!${name}`)
      ?? (imported && state.loader.isLocal(dll) ? state.loader.lazyEntry(imported) : undefined),
    describe: () => ({implemented:[...table.keys()].sort(), calls:Object.fromEntries(state.calls)}),
  };
}

export const hexArgs = (arg, n) => Array.from({length:n}, (_, i) => hex(arg(i)));
