// Step 4 of the static recompiler: runs recomp/out/gta_sa.wasm (lifted gta_sa.exe) against the existing
// JS Win32/DirectX layer (src/win32.js). Guest memory is the wasm linear memory (2 GB, identity mapped).
// Runs both in Node (recomp/node-process.mjs passes the bytes) and in a browser worker (recomp/web/).
import {parsePE, mapPE, bindImports, hex} from '../src/pe.js';
import {PROCESS_LAYOUT} from '../src/x86.js';
import {createWin32} from '../src/win32.js';

export class GuestStop extends Error {
  constructor(info) { super(info.kind); this.info = info; }
}
export function requireThreadSupport() {
  if (typeof WebAssembly.Suspending !== 'function' || typeof WebAssembly.promising !== 'function') {
    throw new GuestStop({kind:'jspi-unavailable', detail:'Your browser does not support WebAssembly JSPI, which is required to run GTA San Andreas. On iPhone/iPad, please update to iOS/iPadOS 27 or later. On PC, Mac, or Android, please use an updated version of Chrome, Edge, or Safari.'});
  }
}
const REG = {EAX:0, ECX:1, EDX:2, EBX:3, ESP:4, EBP:5, ESI:6, EDI:7};
const OFF = {df:0x20, fs_base:0x24, top:0x28, fcw:0x2c, fsw:0x30, eflags:0x34, cur_va:0x38, ret_to:0x3c, fo:0x40};

// wasm: WebAssembly.Module or its bytes; exe: bytes of gta_sa.exe.
export async function createRecompiledProcess({wasm, exe, files, renderer, logLimit = 0, logFilter = /Critical|TlsGetValue|LastError/, onApi = null, profile = false, taskYieldOn = [], frameHooks = {}, shadows = false} = {}) {
  // A single-threaded fallback reaches the menu but deadlocks as soon as a new game needs CdStream.
  // Refuse it before allocating 2 GB or loading the executable.
  requireThreadSupport();
  const memory = new WebAssembly.Memory({initial:32768, maximum:32768});
  const pe = parsePE(exe);
  const image = mapPE(pe, memory);
  const u8 = new Uint8Array(memory.buffer), dv = new DataView(memory.buffer);
  const read32 = a => dv.getUint32(a >>> 0, true), write32 = (a, v) => dv.setUint32(a >>> 0, v >>> 0, true);
  const mem = {
    u8, read32, write32,
    readBytes:(a, n) => u8.slice(a >>> 0, (a >>> 0) + n),
    writeBytes:(a, b) => u8.set(b, a >>> 0),
    map:(a, n) => u8.fill(0, a >>> 0, (a >>> 0) + n),
    mapCode:(a, n) => u8.fill(0, a >>> 0, (a >>> 0) + n),
    readCString(a, limit = 4096) { let e = a >>> 0; const end = e + limit; while (e < end && u8[e]) e++; return String.fromCharCode(...u8.subarray(a >>> 0, e)); },
  };

  // ---- gateways: same numbering as the emulator (src/x86.js) so logs compare 1:1 ----
  const L = PROCESS_LAYOUT, gateways = new Map();
  let nextGate = L.gateways;
  bindImports(image, (dll, symbol) => { const a = nextGate; nextGate += 16; gateways.set(a, {dll, name:symbol.name, ordinal:symbol.ordinal, iatVA:hex(symbol.iatVA)}); return a; });
  const callbackGate = nextGate; nextGate += 16;
  const threadExitGate = nextGate; nextGate += 16;
  const dynamicGates = new Map(); let dynamicNext = nextGate; nextGate += 16 * 4096; const dynamicEnd = nextGate;

  // ---- process environment ----
  const stackTop = L.stackBase + L.stackSize;
  write32(L.teb, 0xffffffff); write32(L.teb + 4, stackTop); write32(L.teb + 8, L.stackBase);
  write32(L.teb + 0x18, L.teb); write32(L.teb + 0x30, L.peb); write32(L.peb + 8, pe.imageBase);

  const win32 = createWin32(mem, {imageBase:pe.imageBase, tebAddress:L.teb, exeImports:pe.imports, files, renderer, shadows:!!shadows});
  win32.state.shadows = !!shadows;
  if (win32.state.directx) win32.state.directx.shadows = !!shadows;
  win32.state.renderer?.attach?.({mem});

  // Last error and TLS values live in the current thread's TEB, as on Windows (fs:0x34, fs:0xE10), so the C
  // runtime answers GetLastError/SetLastError/TlsGetValue/TlsSetValue without leaving wasm (recomp/rt/rt.c
  // fast_api) and a thread switch only has to change fs_base. TLS slot allocation stays process-wide.
  const TEB_LAST_ERROR = 0x34, TEB_TLS = 0xe10, FAST = {GetLastError:1, SetLastError:2, TlsGetValue:3, TlsSetValue:4};
  let cpuPtr = 0, exports = null, bootLastError = 0;
  const tebNow = () => (cpuPtr ? read32(cpuPtr + OFF.fs_base) : 0);
  Object.defineProperty(win32.state, 'lastError', {enumerable:true, configurable:true,
    get:() => { const t = tebNow(); return t ? read32(t + TEB_LAST_ERROR) : bootLastError; },
    set:v => { const t = tebNow(); if (t) write32(t + TEB_LAST_ERROR, v >>> 0); else bootLastError = v >>> 0; }});
  win32.state.tls = new Proxy([], {
    get:(target, k) => (typeof k === 'string' && /^\d+$/.test(k) ? (tebNow() && Number(k) < 64 ? read32(tebNow() + TEB_TLS + Number(k) * 4) : 0) : target[k]),
    set:(target, k, v) => { if (typeof k === 'string' && /^\d+$/.test(k)) { if (tebNow() && Number(k) < 64) write32(tebNow() + TEB_TLS + Number(k) * 4, (v ?? 0) >>> 0); } else target[k] = v; return true; },
  });
  const syncTlsSlots = () => {
    let lo = 0, hi = 0;
    for (const i of win32.state.tlsSlots) if (i < 32) lo |= 1 << i; else if (i < 64) hi |= 1 << (i - 32);
    exports?.rt_tls_slots?.(lo >>> 0, hi >>> 0);
  };
  for (const name of ['TlsAlloc', 'TlsFree']) {
    const e = win32.table.get(`kernel32.dll!${name}`), fn = e.fn;
    e.fn = (arg, ctl) => {
      const r = fn(arg, ctl);
      // like Windows, a new slot starts at 0 in every thread
      if (name === 'TlsAlloc' && r < 64) for (const t of threads) write32((t.main ? L.teb : t.teb) + TEB_TLS + r * 4, 0);
      syncTlsSlots(); return r;
    };
  }
  const registerFast = (gate, dll, name) => { if (dll.toLowerCase() === 'kernel32.dll' && FAST[name]) exports?.rt_fast_gate?.(gate, FAST[name]); };

  // ---- wasm instance ----
  const R = n => read32(cpuPtr + REG[n] * 4), W = (n, v) => write32(cpuPtr + REG[n] * 4, v);
  const apiLog = [], stats = {apiCalls:0, guestCallbacks:0}, apiTime = new Map(); // apiTime: key -> {n, ms} (profile only)
  const recentKeys = new Array(16).fill(''), recentRets = new Uint32Array(16); let recentPos = 0, deadline = Infinity;
  const recentList = () => Array.from({length:Math.min(16, recentPos)}, (_, i) => { const k = (recentPos - Math.min(16, recentPos) + i) & 15; return `${recentKeys[k]} @${hex(recentRets[k])}`; });
  // ---- guest threads (cooperative, like the emulator) ----
  // Each thread runs as its own JSPI "promising" call, i.e. on its own wasm stack. A thread gives up the CPU
  // only inside API calls: unsatisfied waits suspend it (the call is retried when it runs again), Sleep and
  // a few polling APIs yield. The single `cpu` struct, the C shadow stack pointer and the per-thread Win32
  // state (thread id, last error, TLS values) are saved and restored on every switch.
  const CPU_BYTES = 0xa8, YIELDERS = new Set(['com!IDirect3DDevice9.Present', 'USER32.dll!PeekMessageA', 'KERNEL32.dll!SwitchToThread']);
  let callP = null, current = null, blockedStreak = 0, fatal = null, fatalNotify = null;
  let nextThreadId = 0x2000, nextTeb = 0x7ffdc000, nextStack = 0x0e000000, nextShadow = 0x05000000;
  const threads = [];
  const mainThread = {id:0, main:true, started:true, handle:{kind:'thread', finished:false, exitCode:0, suspended:false}, ctx:null};
  threads.push(mainThread);
  // A thread whose file read waits for the network (`io`) is not run until the data arrives; the others keep going.
  // When every other thread is blocked too, the host waits (ioIdle) for any such read to finish instead of declaring a deadlock.
  const runnable = t => !t.handle.finished && !t.handle.suspended && !t.io;
  const ioIdle = [], anyIo = () => threads.some(t => t.io);
  const ioFinished = t => { t.io = false; for (const r of ioIdle.splice(0)) r(); };
  const waitForIo = () => new Promise(r => ioIdle.push(r));
  const sched = {
    create(start, param, suspended, stackSize) {
      const size = Math.max(stackSize || 0x100000, 0x10000), stackBase = nextStack - size; nextStack = stackBase - 0x10000;
      mem.map(stackBase, size);
      const teb = nextTeb; nextTeb -= 0x2000; mem.map(teb, 4096);
      write32(teb, 0xffffffff); write32(teb + 4, stackBase + size); write32(teb + 8, stackBase); write32(teb + 0x18, teb); write32(teb + 0x30, L.peb);
      const sp = stackBase + size - 16; write32(sp, threadExitGate); write32(sp + 4, param);
      const shadow = nextShadow += 0x40000; // C shadow stack region for this thread (grows down from here)
      const t = {id:nextThreadId += 4, start, param, teb, sp, shadow, started:false, ctx:null,
        handle:{kind:'thread', finished:false, exitCode:0, suspended:!!suspended}};
      threads.push(t); return t;
    },
    current:() => ({id:win32.state.threadId}), threads,
  };
  function saveCtx(t) {
    t.runMs = (t.runMs ?? 0) + performance.now() - sliceStart; // wall time of the slice that ends here
    t.ctx = u8.slice(cpuPtr, cpuPtr + CPU_BYTES);
    t.sp0 = exports.__stack_pointer?.value;
    t.win = {threadId:win32.state.threadId}; // last error and TLS values stay in the thread's TEB
  }
  const QUANTUM_MS = Number(globalThis.process?.env?.RC_QUANTUM ?? 4); let sliceStart = performance.now();
  function restoreCtx(t) {
    sliceStart = performance.now();
    u8.set(t.ctx, cpuPtr);
    if (exports.__stack_pointer && t.sp0 !== undefined) exports.__stack_pointer.value = t.sp0;
    Object.assign(win32.state, t.win);
    current = t;
  }
  function initialCtx(t) { // registers of a new thread: a copy of the creator's FPU/flags state, fresh stack and TEB
    const ctx = u8.slice(cpuPtr, cpuPtr + CPU_BYTES), v = new DataView(ctx.buffer);
    for (let i = 0; i < 8; i++) v.setUint32(i * 4, 0, true);
    v.setUint32(REG.ESP * 4, t.sp, true); v.setUint32(OFF.fs_base, t.teb, true); v.setUint32(OFF.ret_to, 0, true); v.setUint32(OFF.df, 0, true);
    t.ctx = ctx; t.sp0 = t.shadow;
    t.win = {threadId:t.id}; // its TEB (zeroed at creation) holds a clear last error and TLS values
  }
  // the other thread to run after `t` (round robin), or null
  function pickNext(t) {
    const i = threads.indexOf(t);
    for (let k = 1; k <= threads.length; k++) { const n = threads[(i + k) % threads.length]; if (n !== t && runnable(n)) return n; }
    return null;
  }
  const fail = e => { if (!fatal) { fatal = e; fatalNotify?.(e); } };
  // Switch away from the current thread; resolves when it is scheduled again (with its context restored).
  function switchFrom(t, next) {
    saveCtx(t);
    const back = new Promise(res => { t.wake = res; });
    queueMicrotask(() => resume(next));  // after this wasm stack has really suspended
    return back.then(() => { if (fatal) throw fatal; restoreCtx(t); });
  }
  function resume(n) {
    if (fatal) return;
    if (!n.started) { n.started = true; initialCtx(n); restoreCtx(n); threadMain(n); }
    else n.wake();
  }
  async function threadMain(t) {
    try {
      await callP(t.start >>> 0);
      for (let n = 0; read32(cpuPtr + OFF.ret_to) !== threadExitGate; n++) {
        if (n > 100000) throw new GuestStop({kind:'resume-limit', thread:t.id});
        await callP(read32(cpuPtr + OFF.ret_to));
      }
      t.handle.finished = true; t.handle.exitCode = R('EAX');
    } catch (e) { fail(e); return; }
    let next = pickNext(t);
    while (!next && anyIo()) { await waitForIo(); next = pickNext(t); }
    if (next) resume(next); else fail(new GuestStop({kind:'deadlock', detail:`thread ${t.id} finished and no thread can run`}));
  }
  // Host -> guest calls (window procedures, enumeration callbacks, lazily bound DLL entry points). With JSPI
  // they run as their own suspendable calls (V8 refuses a suspending import below a plain export call), so
  // the API that makes them becomes asynchronous.
  function pushCall(args) {
    const esp0 = R('ESP');
    let sp = esp0 - 16;
    for (let i = args.length - 1; i >= 0; i--) { sp -= 4; write32(sp, args[i]); }
    sp -= 4; write32(sp, callbackGate);
    W('ESP', sp);
    stats.guestCallbacks++;
    return esp0;
  }
  async function guestCallAsync(fn, args) {
    const esp0 = pushCall(args);
    await callGuestAsync(fn, callbackGate);
    const eax = R('EAX'); W('ESP', esp0); return eax;
  }
  // Runs guest code at fn until it returns to `expect` (following push/ret jumps through the dispatcher).
  async function callGuestAsync(fn, expect) {
    await callP(fn >>> 0);
    for (let n = 0; read32(cpuPtr + OFF.ret_to) !== expect >>> 0; n++) {
      if (n > 100000) throw new GuestStop({kind:'resume-limit', at:hex(read32(cpuPtr + OFF.ret_to)), expect:hex(expect)});
      await callP(read32(cpuPtr + OFF.ret_to));
    }
  }

  function api(gate) {
    gate >>>= 0;
    const imported = gateways.get(gate);
    const esp = R('ESP');
    if (!imported) throw new GuestStop({kind:'unknown-gateway', gate:hex(gate), returnVA:hex(read32(esp))});
    // handler and key are cached per gateway (this path runs ~1 M times per second)
    const entry = imported.entry ??= win32.lookup(imported.dll, imported.name, imported);
    const returnVA = read32(esp), key = imported.key ??= `${imported.dll}!${imported.name}`;
    if (!entry) { imported.entry = undefined; throw new GuestStop({kind:'win32-import', api:key, returnVA:hex(returnVA), args:Array.from({length:6}, (_, i) => hex(read32(esp + 4 + i * 4)))}); }
    stats.apiCalls++;
    if ((stats.apiCalls & 0x3ff) === 0 && performance.now() > deadline) throw new GuestStop({kind:'time-budget', api:key, returnVA:hex(returnVA), recent:recentList()});
    recentKeys[recentPos & 15] = key; recentRets[recentPos & 15] = returnVA; recentPos++;
    if (current) { current.lastKey = key; current.lastRet = returnVA; current.calls = (current.calls ?? 0) + 1; }
    if (apiLog.length < logLimit && !logFilter.test(key)) apiLog.push(`${key}(${Array.from({length:Math.max(entry.argc, 1)}, (_, i) => hex(read32(esp + 4 + i * 4))).join(', ')}) @${hex(returnVA)}`);
    onApi?.(key, returnVA);
    let stop = null;
    const ctl = {
      gateway(dll, name) {
        const id = `${dll.toLowerCase()}!${name}`; if (dynamicGates.has(id)) return dynamicGates.get(id);
        if (dynamicNext >= dynamicEnd) throw new Error('dynamic gateway pool exhausted');
        const a = dynamicNext; dynamicNext += 16; dynamicGates.set(id, a); gateways.set(a, {dll, name, ordinal:null, iatVA:'dynamic'}); registerFast(a, dll, name); return a;
      },
      sched, returnVA, esp,
      exit:code => { stop = {kind:'exit', code, api:key}; },
      unsupported:detail => { stop = {kind:'unsupported-api-variant', api:key, detail, returnVA:hex(returnVA)}; },
    };
    const t0 = profile ? performance.now() : 0;
    const result = entry.fn(i => read32(esp + 4 + i * 4), ctl);
    if (profile) {
      const p = apiTime.get(key) ?? (apiTime.set(key, {n:0, ms:0, callers:new Map()}), apiTime.get(key)); p.n++; p.ms += performance.now() - t0;
      // caller = return address, plus the next code address found on the stack (usually the caller's caller)
      let outer = 0;
      for (let o = 8; o <= 0x40 && !outer; o += 4) { const v = read32(esp + o); if (v >= 0x401000 && v < 0x857000) outer = v; }
      const ck = outer ? `${hex(returnVA)}<${hex(outer)}` : hex(returnVA);
      p.callers.set(ck, (p.callers.get(ck) ?? 0) + 1);
    }
    if (result && typeof result.next === 'function') {
      return (async () => {
        const gen = result; let step = gen.next(undefined);
        while (!step.done && !stop) { const {fn, args} = step.value.guestCall; step = gen.next(await guestCallAsync(fn, args)); }
        return finish(step.value);
      })();
    }
    return finish(result);

    // completes the call: registers, stdcall stack cleanup, and thread switches (block / yield)
    function finish(result) {
      if (stop) throw new GuestStop(stop);
      const canSwitch = callP && current;
      if (result && result.block && result.io) {
        // A read waiting for the network: park this thread, run the others, retry the call when it has arrived.
        const t = current; t.io = true; t.blocked = result.reason ?? key;
        result.io.then(() => ioFinished(t), () => ioFinished(t));
        const next = canSwitch ? pickNext(t) : null;
        if (next) return switchFrom(t, next).then(() => api(gate));
        return waitForIo().then(() => api(gate)); // nobody else can run: wait here for it
      }
      if (result && result.block) {
        // Another thread may satisfy the wait: suspend this one and retry the call when it runs again.
        const next = canSwitch ? pickNext(current) : null;
        current.blocked = result.reason ?? key;
        if (canSwitch && anyIo()) {
          // A parked read is fed by network callbacks, and guest threads switch on microtasks, which never let the event
          // loop run: give it a turn before going on, or the threads would trade places forever while the data waits.
          if (!next) return waitForIo().then(() => api(gate)); // only a parked read can help: wait for it
          const t = current;
          return eventTurn().then(() => { const n2 = pickNext(t); return n2 ? switchFrom(t, n2) : undefined; }).then(() => api(gate));
        }
        if (next && ++blockedStreak <= threads.length * 8 + 8) return switchFrom(current, next).then(() => api(gate));
        blockedStreak = 0;
        if (result.timeoutValue !== undefined) result = result.timeoutValue;
        else throw new GuestStop({kind:'deadlock', api:key, detail:result.reason ?? 'blocked', threads:threads.length, thread:current?.id});
      } else { blockedStreak = 0; if (current) current.blocked = null; }
      // Time slices: a thread that polls without waiting (e.g. the main thread waiting for audio state that
      // the audio threads produce) yields after ~4 ms, like Windows' preemptive scheduler would.
      let yieldAfter = YIELDERS.has(key) || (canSwitch && (stats.apiCalls & 127) === 0 && performance.now() - sliceStart > QUANTUM_MS);
      if (result && typeof result === 'object' && result.yield) { result = result.eax; yieldAfter = true; }
      if (result && typeof result === 'object' && result.jumpTo) { // continue into a guest function as if called directly
        return callGuestAsync(result.jumpTo, returnVA).then(() => { write32(cpuPtr + OFF.ret_to, returnVA); });
      }
      const eax = (typeof result === 'object' && result ? result.eax : result ?? 0) >>> 0;
      W('EAX', eax);
      if (typeof result === 'object' && result && result.edx !== undefined) W('EDX', result.edx);
      W('ESP', esp + (entry.cdecl ? 4 : 4 + entry.argc * 4));
      write32(cpuPtr + OFF.ret_to, returnVA); // the API "ret" popped this
      const switchAfter = () => { if (yieldAfter && canSwitch) { const next = pickNext(current); if (next) return switchFrom(current, next); } };
      const hook = frameHooks[key];
      const after = taskYield.has(key) ? () => nextTask().then(switchAfter) : switchAfter;
      return hook ? runHook(hook).then(after) : after();
    }
  }
  // Guest threads switch on microtasks, so the embedder's event loop never runs a task by itself. APIs in
  // taskYieldOn (the browser worker: Present) also wait for one task: there the browser frees the frame
  // ImageBitmaps the page has consumed, which otherwise pile up in the GPU process (~4 MB per frame).
  // frameHooks[key]: async host code run when that API returns (e.g. at Present),
  // on the calling guest thread. guest.call(fn, args, ecx) runs a guest function (stdcall, cdecl or thiscall);
  // the thread's registers are restored afterwards, so the game continues as if the API had just returned.
  const guest = {call(fn, args = [], ecx) { if (ecx !== undefined) W('ECX', ecx); return guestCallAsync(fn, args); }};
  async function runHook(hook) {
    const saved = u8.slice(cpuPtr, cpuPtr + CPU_BYTES);
    try { await hook(guest); } finally { u8.set(saved, cpuPtr); }
  }
  const taskYield = new Set(taskYieldOn), channel = taskYield.size ? new MessageChannel() : null, taskWaiters = [];
  if (channel) channel.port1.onmessage = () => taskWaiters.shift()?.();
  const nextTask = () => new Promise(res => { taskWaiters.push(res); channel.port2.postMessage(0); });
  const eventTurn = () => channel ? nextTask() : new Promise(res => setTimeout(res, 0)); // one turn of the event loop
  const t0 = performance.now();
  const imports = {env:{
    memory, api:new WebAssembly.Suspending(api),
    null_access:(va, addr) => { throw new GuestStop({kind:'null-access', va:hex(va >>> 0), address:hex(addr >>> 0), thread:current?.id}); },
    resume_limit:(at, expect) => { throw new GuestStop({kind:'resume-limit', at:hex(at >>> 0), expect:hex(expect >>> 0)}); },
    missing:(t, site) => { throw new GuestStop({kind:'missing-code', target:hex(t >>> 0), site:hex(site >>> 0), returnVA:hex(read32(R('ESP')))}); },
    trap:(va, kind) => { throw new GuestStop({kind:'trap', va:hex(va >>> 0), trap:['', 'unimplemented', 'int3', 'invalid', 'divide', 'noreturn', 'privileged', 'indirect-jmp'][kind] ?? kind}); },
    cpuid() {
      const leaf = R('EAX');
      const set = (a, b, c, d) => { W('EAX', a); W('EBX', b); W('ECX', c); W('EDX', d); };
      if (leaf === 0) set(1, 0x756e6547, 0x6c65746e, 0x49656e69);        // GenuineIntel
      else if (leaf === 1) set(0x633, 0, 0, 0x8111);                       // FPU TSC CX8 CMOV; no MMX/SSE
      else if (leaf === 0x80000000) set(0x80000000, 0, 0, 0);
      else set(0, 0, 0, 0);
    },
    rdtsc() { const t = BigInt(Math.floor((performance.now() - t0) * 1e6)); W('EAX', Number(t & 0xffffffffn)); W('EDX', Number((t >> 32n) & 0xffffffffn)); },
  }};
  const result = await WebAssembly.instantiate(wasm, imports);
  const instance = result.instance ?? result; // bytes -> {module, instance}; Module -> Instance
  exports = instance.exports;
  callP = WebAssembly.promising(exports.rt_call);
  cpuPtr = exports.rt_init();
  for (const [gate, g] of gateways) registerFast(gate, g.dll, g.name);
  syncTlsSlots();
  W('ESP', stackTop - 16); W('EBP', 0);
  write32(cpuPtr + OFF.fs_base, L.teb);
  mainThread.id = win32.state.threadId;

  const threadStates = () => threads.map(t => ({id:t.id, start:hex(t.start ?? pe.entryVA), started:!!t.started,
    finished:t.handle.finished, suspended:t.handle.suspended, calls:t.calls ?? 0,
    runMs:Math.round((t.runMs ?? 0) + (t === current ? performance.now() - sliceStart : 0)),
    last:t.lastKey ? `${t.lastKey} @${hex(t.lastRet)}` : null, blocked:t.blocked ?? null}));

  // Runs the process until it stops (any thread); every guest thread runs as a suspendable JSPI call.
  async function run({seconds = 60} = {}) {
    const started = performance.now();
    deadline = started + seconds * 1000;
    let stop = null;
    current = mainThread;
    try {
      const failed = new Promise((_, reject) => { fatalNotify = reject; });
      const main = callP(pe.entryVA);
      await Promise.race([main, failed]);
      stop = fatal ? null : {kind:'returned-from-entry'};
      if (fatal) throw fatal;
    } catch (e) {
      if (e instanceof GuestStop) stop = e.info;
      else stop = {kind:'host-error', message:String(e?.stack ?? e).split('\n').slice(0, globalThis.process?.env?.RC_STACK ? 5000 : 6).join(' | ')};
    }
    fatal ??= new GuestStop(stop); // other suspended threads must not continue
    const ms = performance.now() - started, icount = Number(dv.getBigUint64(cpuPtr + 0xa0, true));
    return {stop, ms:Math.round(ms), stats:{...stats, threads:threads.length, threadsStarted:threads.filter(t => t.started).length, jspi:true},
      threadStates:threadStates(),
      thread:current?.id, maxDepth:(d => ({dispatch:d & 0xffff, resume:d >>> 16}))(exports.rt_depths?.() ?? 0),
      ...(icount ? {guestInstructions:icount, millionInstructionsPerSecond:Math.round(icount / ms / 1000)} : {}),
      registers:Object.fromEntries(Object.keys(REG).map(n => [n, hex(R(n))])), lastSite:hex(read32(cpuPtr + OFF.cur_va)), apiLog};
  }
  // registers and last site of the running thread (with the --check build, cur_va is the current instruction)
  const debugState = () => ({curVa:hex(read32(cpuPtr + OFF.cur_va)), retTo:hex(read32(cpuPtr + OFF.ret_to)), thread:current?.id,
    fcw:read32(cpuPtr + OFF.fcw) & 0xffff, regs:Object.fromEntries(Object.keys(REG).map(n => [n, hex(R(n))]))});
  return {run, win32, mem, memory, read32, write32, exports, gateways, R, stats, threadStates, apiTime, debugState};
}
