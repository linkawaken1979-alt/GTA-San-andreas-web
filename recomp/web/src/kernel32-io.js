// Handles, synchronisation objects, files and system queries for the guest (single thread).
// Files come from a host provider: files.open(path) -> {size, read(offset, bytes), close()} | null,
// files.stat(path) -> {directory, size} | null, files.list(dir) -> names[]. Writes go to an in-memory
// overlay (state.io.overlay, keyed by lower-case full path); the embedder may preload it and set
// state.io.onPersist(key, bytes | null) to keep files the game wrote (on close) or deleted.
const ERR = {FILE_NOT_FOUND:2, PATH_NOT_FOUND:3, ACCESS_DENIED:5, INVALID_HANDLE:6, NO_MORE_FILES:18, HANDLE_EOF:38, INVALID_PARAMETER:87, ALREADY_EXISTS:183};
const INVALID_HANDLE_VALUE = 0xffffffff, WAIT_TIMEOUT = 0x102, WAIT_FAILED = 0xffffffff;
export const GAME_DIRECTORY = 'C:\\Program Files\\Rockstar Games\\GTA San Andreas';
// "My Documents" (registry Shell Folders\Personal, src/user32.js): outside the game directory, so the game's
// user files folder below it exists only in the overlay
export const USER_DOCUMENTS = 'C:\\Users\\Player\\Documents';

export function installKernel32Io({define, mem, state, setError, files, heapAllocate, encoder, profile}) {
  const k = state.io = {handles:new Map(), nextHandle:0x100, overlay:new Map(), cwd:GAME_DIRECTORY, errorMode:0, debugOutput:[]};
  const dll = 'kernel32.dll';
  const newHandle = obj => { const h = k.nextHandle; k.nextHandle += 4; k.handles.set(h, obj); return h; };

  // directories outside the game directory: Documents and its parents, and those holding overlay entries
  const overlayDir = full => {
    const key = full.toLowerCase().replace(/\\$/, '') + '\\', docs = USER_DOCUMENTS.toLowerCase() + '\\';
    return docs.startsWith(key) || [...k.overlay.keys()].some(o => o.startsWith(key));
  };
  // Windows path -> host-relative path inside the game directory (null when outside it).
  function resolve(path) {
    let p = path.replaceAll('/', '\\');
    if (!/^[a-z]:\\/i.test(p) && !p.startsWith('\\\\')) p = `${k.cwd}\\${p}`;
    // Win32 path normalisation drops trailing spaces and dots of each component: "DEFAULT.IDE " opens DEFAULT.IDE.
    const parts = [];
    for (const raw of p.split('\\')) {
      const part = raw === '.' || raw === '..' ? raw : raw.replace(/[ .]+$/, '');
      if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part);
    }
    p = parts.join('\\');
    const root = GAME_DIRECTORY.replace(/^[a-z]:\\/i, '').toLowerCase();
    const bare = p.replace(/^[a-z]:\\/i, '');
    const full = `${p.slice(0, 2)}\\${bare}`;
    if (bare.toLowerCase() === root) return {full, relative:''};
    if (bare.toLowerCase().startsWith(root + '\\')) return {full, relative:bare.slice(root.length + 1)};
    return {full, relative:null};
  }

  // ---- synchronisation objects: one guest thread, so waits either succeed or are deadlocks --------
  define(dll, 'CreateEventA', 4, arg => newHandle({kind:'event', manual:!!arg(1), signaled:!!arg(2)}));
  define(dll, 'CreateSemaphoreA', 4, arg => arg(2) <= 0 || arg(1) > arg(2) ? (setError(ERR.INVALID_PARAMETER), 0) : newHandle({kind:'semaphore', count:arg(1), max:arg(2)}));
  define(dll, 'ReleaseSemaphore', 3, arg => {
    const s = k.handles.get(arg(0)); if (s?.kind !== 'semaphore') { setError(ERR.INVALID_HANDLE); return 0; }
    if (s.count + arg(1) > s.max) { setError(298); return 0; }
    if (arg(2)) mem.write32(arg(2), s.count); s.count += arg(1); return 1;
  });
  // mutexes are owned by a thread and recursive, like critical sections
  define(dll, 'CreateMutexA', 3, arg => newHandle({kind:'mutex', owner:arg(1) ? state.threadId : 0, count:arg(1) ? 1 : 0}));
  define(dll, 'ReleaseMutex', 1, arg => {
    const m = k.handles.get(arg(0)); if (m?.kind !== 'mutex') { setError(ERR.INVALID_HANDLE); return 0; }
    if (m.owner !== state.threadId) { setError(288); return 0; } // ERROR_NOT_OWNER
    if (--m.count <= 0) { m.count = 0; m.owner = 0; } return 1;
  });
  function wait(handle, ms, ctl) {
    const o = k.handles.get(handle); if (!o) { setError(ERR.INVALID_HANDLE); return WAIT_FAILED; }
    switch (o.kind) {
      case 'event': if (o.signaled) { if (!o.manual) o.signaled = false; return 0; } break;
      case 'semaphore': if (o.count > 0) { o.count--; return 0; } break;
      case 'mutex': if (!o.owner || o.owner === state.threadId) { o.owner = state.threadId; o.count++; return 0; } break;
      case 'thread': if (o.finished) return 0; break;
      default: return 0;
    }
    if (ms === 0) return WAIT_TIMEOUT;
    return {block:true, reason:`wait on unsignalled ${o.kind} ${handle.toString(16)}`, timeoutValue:ms === 0xffffffff ? undefined : WAIT_TIMEOUT};
  }
  define(dll, 'WaitForSingleObject', 2, (arg, ctl) => wait(arg(0), arg(1), ctl));
  define(dll, 'WaitForSingleObjectEx', 3, (arg, ctl) => wait(arg(0), arg(1), ctl));
  define(dll, 'CloseHandle', 1, arg => {
    const o = k.handles.get(arg(0)); if (!o) { setError(ERR.INVALID_HANDLE); return 0; }
    o.source?.close?.(); k.handles.delete(arg(0));
    if (o.dirty) k.onPersist?.(o.key, o.data.bytes.slice(0, o.data.length));
    return 1;
  });
  define(dll, 'Sleep', 1, () => ({eax:0, yield:true})); // cooperative scheduling: let other guest threads run
  define(dll, 'CreateThread', 6, (arg, ctl) => {
    const t = ctl.sched.create(arg(2), arg(3), !!(arg(4) & 4), arg(1));
    if (arg(5)) mem.write32(arg(5), t.id);
    return newHandle(t.handle);
  });
  define(dll, 'ResumeThread', 1, arg => { const t = k.handles.get(arg(0)); if (t?.kind !== 'thread') { setError(ERR.INVALID_HANDLE); return 0xffffffff; } const was = t.suspended ? 1 : 0; t.suspended = false; return was; });
  define(dll, 'SuspendThread', 1, arg => { const t = k.handles.get(arg(0)); if (t?.kind !== 'thread') { setError(ERR.INVALID_HANDLE); return 0xffffffff; } const was = t.suspended ? 1 : 0; t.suspended = true; return was; });
  define(dll, 'TerminateThread', 2, arg => { const t = k.handles.get(arg(0)); if (t?.kind !== 'thread') { setError(ERR.INVALID_HANDLE); return 0; } t.finished = true; t.exitCode = arg(1); return 1; });
  define(dll, 'SetThreadPriority', 2, () => 1);
  define(dll, 'GetThreadPriority', 1, () => 0);
  define(dll, 'SetErrorMode', 1, arg => { const old = k.errorMode; k.errorMode = arg(0); return old; });
  define(dll, 'OutputDebugStringA', 1, arg => { if (k.debugOutput.length < 200) k.debugOutput.push(mem.readCString(arg(0))); return 0; });

  // ---- files ------------------------------------------------------------------------------------------
  const GENERIC_WRITE = 0x40000000, CREATE_NEW = 1, CREATE_ALWAYS = 2, OPEN_EXISTING = 3, OPEN_ALWAYS = 4, TRUNCATE_EXISTING = 5;
  define(dll, 'CreateFileA', 7, arg => {
    const name = mem.readCString(arg(0)), access = arg(1), disposition = arg(4), {full, relative} = resolve(name);
    (k.opened ??= []).push({name, access:access.toString(16), disposition});
    const wantsWrite = !!(access & GENERIC_WRITE), key = full.toLowerCase();
    const overlay = k.overlay.get(key);
    let source = null, host = null;
    if (!overlay && relative !== null) host = files.open(relative);
    const exists = !!overlay || !!host;
    host?.close?.();
    if (disposition === CREATE_NEW && exists) { setError(ERR.ALREADY_EXISTS); return INVALID_HANDLE_VALUE; }
    if ((disposition === OPEN_EXISTING || disposition === TRUNCATE_EXISTING) && !exists) { setError(ERR.FILE_NOT_FOUND); return INVALID_HANDLE_VALUE; }
    if (!wantsWrite && disposition !== CREATE_ALWAYS && disposition !== CREATE_NEW && disposition !== OPEN_ALWAYS) {
      if (overlay) return newHandle({kind:'file', key, data:overlay, position:0, writable:false});
      source = files.open(relative); return newHandle({kind:'file', key, source, size:() => source.size, position:0, writable:false});
    }
    // writable file: copy-on-open into the volatile overlay (game data files are never modified on the host)
    let data = overlay;
    if (!data || disposition === CREATE_ALWAYS || disposition === TRUNCATE_EXISTING) {
      data = {bytes:new Uint8Array(0), length:0};
      if (!overlay && host !== null && exists && disposition !== CREATE_ALWAYS && disposition !== TRUNCATE_EXISTING) {
        const src = files.open(relative); const b = new Uint8Array(src.size); src.read(0, b); src.close(); data = {bytes:b, length:b.length};
      }
      k.overlay.set(key, data);
    }
    if (exists && (disposition === OPEN_ALWAYS || disposition === CREATE_ALWAYS)) setError(ERR.ALREADY_EXISTS); else setError(0);
    return newHandle({kind:'file', key, data, position:0, writable:true, dirty:data !== overlay});
  });
  const fileSize = f => (f.data ? f.data.length ?? f.data.bytes.length : f.size());
  define(dll, 'GetFileSize', 2, arg => {
    const f = k.handles.get(arg(0)); if (f?.kind !== 'file') { setError(ERR.INVALID_HANDLE); return INVALID_HANDLE_VALUE; }
    const size = f.data?.bytes ? f.data.length : f.data ? f.data.length : f.size();
    if (arg(1)) mem.write32(arg(1), Math.floor(size / 2 ** 32)); return size >>> 0;
  });
  define(dll, 'SetFilePointer', 4, arg => {
    const f = k.handles.get(arg(0)); if (f?.kind !== 'file') { setError(ERR.INVALID_HANDLE); return INVALID_HANDLE_VALUE; }
    const high = arg(2) ? mem.read32(arg(2)) | 0 : (arg(1) | 0) < 0 ? -1 : 0, delta = high * 2 ** 32 + arg(1);
    const base = arg(3) === 0 ? 0 : arg(3) === 1 ? f.position : (f.data?.bytes ? f.data.length : f.data ? f.data.length : f.size());
    const target = base + (arg(1) >= 0x80000000 && !arg(2) ? arg(1) - 2 ** 32 : delta);
    if (target < 0) { setError(ERR.INVALID_PARAMETER); return INVALID_HANDLE_VALUE; }
    f.position = target; if (arg(2)) mem.write32(arg(2), Math.floor(target / 2 ** 32)); return target >>> 0;
  });
  define(dll, 'ReadFile', 5, (arg, ctl) => {
    const f = k.handles.get(arg(0)); if (f?.kind !== 'file') { setError(ERR.INVALID_HANDLE); return 0; }
    // Overlapped reads complete synchronously (legal: ReadFile may return TRUE); the OVERLAPPED
    // block gets Offset-based position, byte count and its event is signalled.
    const ov = arg(4);
    if (ov) f.position = mem.read32(ov + 8) + mem.read32(ov + 12) * 2 ** 32;
    const total = f.data?.bytes ? f.data.length : f.data ? f.data.length : f.size();
    const n = Math.max(0, Math.min(arg(2), total - f.position));
    // Data still on the network: park this thread (host.js retries the call when it has arrived) while the others
    // keep running, as a thread waiting on a slow disk would, instead of freezing the whole game.
    if (n && !f.data && f.source.prepare) { const pending = f.source.prepare(f.position, n); if (pending) return {block:true, io:pending, reason:'file read'}; }
    const buf = new Uint8Array(n);
    if (n) { if (f.data) buf.set((f.data.bytes ?? f.data).subarray(f.position, f.position + n)); else f.source.read(f.position, buf); mem.writeBytes(arg(1), buf); }
    f.position += n;
    if (ov) { mem.write32(ov, 0); mem.write32(ov + 4, n); const ev = k.handles.get(mem.read32(ov + 16)); if (ev?.kind === 'event') ev.signaled = true; }
    if (arg(3)) mem.write32(arg(3), n); return 1;
  });
  define(dll, 'GetOverlappedResult', 4, arg => { if (!arg(1)) { setError(ERR.INVALID_PARAMETER); return 0; } if (arg(2)) mem.write32(arg(2), mem.read32(arg(1) + 4)); return 1; });
  define(dll, 'WriteFile', 5, (arg, ctl) => {
    const f = k.handles.get(arg(0));
    if (!f) { setError(ERR.INVALID_HANDLE); return 0; }
    if (f.kind !== 'file') { ctl.unsupported('WriteFile on a standard handle'); return 0; }
    if (!f.writable) { setError(ERR.ACCESS_DENIED); return 0; }
    const n = arg(2), end = f.position + n, d = f.data;
    if (end > d.bytes.length) { const nb = new Uint8Array(Math.max(end, d.bytes.length * 2)); nb.set(d.bytes.subarray(0, d.length)); d.bytes = nb; }
    d.bytes.set(mem.readBytes(arg(1), n), f.position); d.length = Math.max(d.length, end); f.position = end; f.dirty = true;
    if (arg(3)) mem.write32(arg(3), n); return 1;
  });
  define(dll, 'GetFileType', 1, arg => { if ([3, 7, 11].includes(arg(0))) return 2; const f = k.handles.get(arg(0)); if (f?.kind === 'file') return 1; setError(ERR.INVALID_HANDLE); return 0; });
  define(dll, 'FlushFileBuffers', 1, () => 1);
  define(dll, 'SetEndOfFile', 1, arg => { const f = k.handles.get(arg(0)); if (!f?.writable) { setError(ERR.ACCESS_DENIED); return 0; } f.data.length = f.position; f.dirty = true; return 1; });
  define(dll, 'SetStdHandle', 2, () => 1);
  define(dll, 'DeleteFileA', 1, arg => { const key = resolve(mem.readCString(arg(0))).full.toLowerCase(); if (k.overlay.delete(key)) { k.onPersist?.(key, null); return 1; } setError(ERR.FILE_NOT_FOUND); return 0; });
  define(dll, 'GetFileAttributesA', 1, arg => {
    const {full, relative} = resolve(mem.readCString(arg(0)));
    if (k.overlay.has(full.toLowerCase())) return 0x20;
    if (relative === null && overlayDir(full)) return 0x10;
    const st = relative === null ? null : files.stat(relative);
    if (!st) { setError(ERR.FILE_NOT_FOUND); return INVALID_HANDLE_VALUE; }
    return st.directory ? 0x10 : 0x20;
  });
  define(dll, 'CreateDirectoryA', 2, arg => { k.overlay.set(resolve(mem.readCString(arg(0))).full.toLowerCase() + '\\', {bytes:new Uint8Array(0), length:0}); return 1; });

  // ---- directory enumeration -------------------------------------------------------------------------
  const matcher = pattern => new RegExp('^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i');
  function writeFindData(ptr, name, st) {
    const b = new Uint8Array(320), v = new DataView(b.buffer);
    v.setUint32(0, st.directory ? 0x10 : 0x20, true); v.setUint32(28, Math.floor(st.size / 2 ** 32), true); v.setUint32(32, st.size >>> 0, true);
    b.set(encoder.encode(name).subarray(0, 259), 44); mem.writeBytes(ptr, b);
  }
  define(dll, 'FindFirstFileA', 2, arg => {
    const {full, relative} = resolve(mem.readCString(arg(0)));
    const prefix = full.slice(0, full.lastIndexOf('\\') + 1).toLowerCase();
    if (relative === null && !overlayDir(prefix)) { setError(ERR.PATH_NOT_FOUND); return INVALID_HANDLE_VALUE; }
    const pattern = full.slice(prefix.length), re = matcher(pattern);
    const cut = relative?.lastIndexOf('\\') ?? -1, dir = relative === null ? null : cut < 0 ? '' : relative.slice(0, cut);
    const entries = dir === null ? [] : files.list(dir)?.filter(n => re.test(n)) ?? [];
    // files the game wrote (saves) exist only in the overlay
    for (const key of k.overlay.keys()) {
      const name = key.slice(prefix.length);
      if (key.startsWith(prefix) && name && !name.includes('\\') && re.test(name) && !entries.some(e => e.toLowerCase() === name)) entries.push(name);
    }
    if (!entries.length) { setError(ERR.FILE_NOT_FOUND); return INVALID_HANDLE_VALUE; }
    const h = newHandle({kind:'find', dir, prefix, entries, index:1});
    writeFindData(arg(1), entries[0], findStat(k.handles.get(h), entries[0])); return h;
  });
  function findStat(f, name) {
    const o = k.overlay.get(f.prefix + name.toLowerCase());
    if (o) return {directory:false, size:o.length};
    if (f.dir === null) return {directory:true, size:0};
    return files.stat(f.dir ? `${f.dir}\\${name}` : name) ?? {directory:false, size:0};
  }
  define(dll, 'FindNextFileA', 2, arg => {
    const f = k.handles.get(arg(0)); if (f?.kind !== 'find') { setError(ERR.INVALID_HANDLE); return 0; }
    if (f.index >= f.entries.length) { setError(ERR.NO_MORE_FILES); return 0; }
    const name = f.entries[f.index++]; writeFindData(arg(1), name, findStat(f, name)); return 1;
  });
  define(dll, 'FindClose', 1, arg => (k.handles.delete(arg(0)) ? 1 : (setError(ERR.INVALID_HANDLE), 0)));

  // ---- paths, drives, system information -------------------------------------------------------------------
  const putString = (ptr, cap, text) => { const b = encoder.encode(text); if (cap <= b.length) return b.length + 1; mem.writeBytes(ptr, new Uint8Array([...b, 0])); return b.length; };
  define(dll, 'GetCurrentDirectoryA', 2, arg => putString(arg(1), arg(0), k.cwd));
  define(dll, 'SetCurrentDirectoryA', 1, arg => { const {full, relative} = resolve(mem.readCString(arg(0))); if (relative === null && !overlayDir(full)) { setError(ERR.PATH_NOT_FOUND); return 0; } k.cwd = full; return 1; });
  define(dll, 'GetFullPathNameA', 4, arg => { const full = resolve(mem.readCString(arg(0))).full, n = putString(arg(2), arg(1), full); if (arg(3) && n < arg(1)) mem.write32(arg(3), arg(2) + full.lastIndexOf('\\') + 1); return n; });
  define(dll, 'GetSystemDirectoryA', 2, arg => putString(arg(0), arg(1), 'C:\\WINDOWS\\system32'));
  define(dll, 'GetDriveTypeA', 1, arg => (/^c:/i.test(mem.readCString(arg(0))) ? 3 : 1)); // DRIVE_FIXED / DRIVE_NO_ROOT_DIR
  define(dll, 'GetLogicalDriveStringsA', 2, arg => { if (arg(0) < 5) return 4; mem.writeBytes(arg(1), encoder.encode('C:\\\0\0')); return 4; });
  define(dll, 'GetDiskFreeSpaceA', 5, arg => { mem.write32(arg(1), 8); mem.write32(arg(2), 512); mem.write32(arg(3), 0x1000000); mem.write32(arg(4), 0x2000000); return 1; });
  define(dll, 'GetVolumeInformationA', 8, arg => {
    if (arg(1)) putString(arg(1), arg(2), 'GTA_SA'); if (arg(3)) mem.write32(arg(3), 0x1234abcd);
    if (arg(4)) mem.write32(arg(4), 255); if (arg(5)) mem.write32(arg(5), 3); if (arg(6)) putString(arg(6), arg(7), 'NTFS'); return 1;
  });
  define(dll, 'GlobalMemoryStatus', 1, arg => {
    const b = new Uint8Array(32), v = new DataView(b.buffer), total = 0x40000000;
    v.setUint32(0, 32, true); v.setUint32(4, 30, true); [total, total - 0x10000000, total * 2, total * 2 - 0x10000000, 0x7fff0000, 0x7ffe0000].forEach((n, i) => v.setUint32(8 + i * 4, n >>> 0, true));
    mem.writeBytes(arg(0), b); return 0;
  });
  define(dll, 'GetSystemInfo', 1, arg => {
    const b = new Uint8Array(36), v = new DataView(b.buffer);
    v.setUint16(0, 0, true); v.setUint32(4, 4096, true); v.setUint32(8, 0x10000, true); v.setUint32(12, 0x7ffeffff, true);
    v.setUint32(16, 1, true); v.setUint32(20, 1, true); v.setUint32(24, 586, true); v.setUint32(28, 0x10000, true); v.setUint16(32, 6, true);
    mem.writeBytes(arg(0), b); return 0;
  });
  define(dll, 'IsProcessorFeaturePresent', 1, arg => ([0, 6, 7, 10].includes(arg(0)) ? 1 : 0)); // FP errata absent, SSE/MMX/SSE2 present
  define(dll, 'GetLocalTime', 1, arg => {
    const d = new Date(), b = new Uint8Array(16), v = new DataView(b.buffer);
    [d.getFullYear(), d.getMonth() + 1, d.getDay(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()].forEach((n, i) => v.setUint16(i * 2, n, true));
    mem.writeBytes(arg(0), b); return 0;
  });
  define(dll, 'GetTimeZoneInformation', 1, arg => { mem.writeBytes(arg(0), new Uint8Array(172)); return 0; });
  define(dll, 'GetDateFormatA', 6, arg => { const t = '01/01/2005'; if (!arg(5)) return t.length + 1; return putString(arg(4), arg(5), t) + 1; });
  define(dll, 'GetTimeFormatA', 6, arg => { const t = '12:00:00'; if (!arg(5)) return t.length + 1; return putString(arg(4), arg(5), t) + 1; });

  // ---- C-string helpers (lstr*) and pointer validation ---------------------------------------------------------
  define(dll, 'lstrlenA', 1, arg => (arg(0) ? mem.readCString(arg(0), 1 << 20).length : 0));
  define(dll, 'lstrcpyA', 2, arg => { mem.writeBytes(arg(0), encoder.encode(mem.readCString(arg(1), 1 << 20) + '\0')); return arg(0); });
  define(dll, 'lstrcatA', 2, arg => { const at = arg(0) + mem.readCString(arg(0), 1 << 20).length; mem.writeBytes(at, encoder.encode(mem.readCString(arg(1), 1 << 20) + '\0')); return arg(0); });
  define(dll, 'lstrcmpiA', 2, arg => { const a = mem.readCString(arg(0), 1 << 20).toLowerCase(), b = mem.readCString(arg(1), 1 << 20).toLowerCase(); return a < b ? -1 : a > b ? 1 : 0; });
  const probe = (ptr, size) => { try { if (size) mem.readBytes(ptr, 1); return 0; } catch { return 1; } };
  define(dll, 'IsBadReadPtr', 2, arg => probe(arg(0), arg(1)));
  define(dll, 'IsBadWritePtr', 2, arg => probe(arg(0), arg(1)));
  define(dll, 'IsBadCodePtr', 1, arg => probe(arg(0), 1));

  // ---- environment, locale, modules, memory queries ---------------------------------------------------------
  k.env = new Map(); k.modules = new Map(); k.nextModule = 0x70000000;
  define(dll, 'SetEnvironmentVariableA', 2, arg => { const n = mem.readCString(arg(0)); if (arg(1)) k.env.set(n.toLowerCase(), mem.readCString(arg(1))); else k.env.delete(n.toLowerCase()); return 1; });
  define(dll, 'SetConsoleCtrlHandler', 2, () => 1);
  define(dll, 'GetEnvironmentVariableA', 3, arg => {
    const name = mem.readCString(arg(0)).toLowerCase(), defaults = {systemroot:'C:\\WINDOWS', windir:'C:\\WINDOWS'};
    const value = k.env.get(name) ?? defaults[name];
    if (value === undefined) { setError(203); return 0; } // ERROR_ENVVAR_NOT_FOUND
    if (arg(2) <= value.length) return value.length + 1;
    mem.writeBytes(arg(1), encoder.encode(value + '\0')); return value.length;
  });
  const LOCALE_TEXT = {0xe: '.', 0xf: ',', 0x10: '\u0003;0', 0x1: '0409', 0x2: 'English (United States)', 0x3: 'English', 0x4: 'English (United States)', 0x5: 'United States', 0x6: 'USA', 0x7: 'ENU', 0x8: 'ENU', 0x15: '0', 0x1004: '1252', 0x1003: '1252'};
  const localeInfo = (arg, ctl, wide) => {
    const type = arg(1) & 0x7fffffff, text = LOCALE_TEXT[type & 0xffff] ?? LOCALE_TEXT[type];
    if (text === undefined) { ctl.unsupported(`GetLocaleInfo type 0x${type.toString(16)}`); return 0; }
    const need = text.length + 1, cap = arg(3);
    if (!cap) return need; if (cap < need) { setError(122); return 0; }
    if (wide) { const b = new Uint8Array(need * 2), v = new DataView(b.buffer); for (let i = 0; i < text.length; i++) v.setUint16(i * 2, text.charCodeAt(i), true); mem.writeBytes(arg(2), b); } else mem.writeBytes(arg(2), encoder.encode(text + '\0'));
    return need;
  };
  define(dll, 'GetLocaleInfoA', 4, (arg, ctl) => localeInfo(arg, ctl, false));
  define(dll, 'GetLocaleInfoW', 4, (arg, ctl) => localeInfo(arg, ctl, true));
  define(dll, 'EnumSystemLocalesA', 2, function* (arg) { const text = heapAllocate(16); mem.writeBytes(text, encoder.encode('00000409\0')); yield { guestCall: { fn: arg(0), args: [text] } }; return 1; });
  const cmp = (a, b, flags) => { if (flags & 1) { a = a.toLowerCase(); b = b.toLowerCase(); } return a < b ? 1 : a > b ? 3 : 2; };
  const readSized = (p, n, wide) => { if (n === 0xffffffff) return wide ? '' : mem.readCString(p, 1 << 20); const raw = mem.readBytes(p, n * (wide ? 2 : 1)); return wide ? String.fromCharCode(...new Uint16Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length))) : String.fromCharCode(...raw); };
  define(dll, 'CompareStringA', 6, arg => cmp(readSized(arg(2), arg(3), false), readSized(arg(4), arg(5), false), arg(1)));
  define(dll, 'CompareStringW', 6, arg => cmp(readSized(arg(2), arg(3), true), readSized(arg(4), arg(5), true), arg(1)));
  define(dll, 'VirtualProtect', 4, arg => { if (arg(3)) mem.write32(arg(3), 4); return 1; }); // protections are not enforced for dynamic regions yet
  define(dll, 'VirtualQuery', 3, (arg, ctl) => {
    if (arg(2) < 28) { setError(ERR.INVALID_PARAMETER); return 0; }
    try { mem.readBytes(arg(0), 1); } catch { const b = new Uint8Array(28); new DataView(b.buffer).setUint32(0, arg(0) & ~0xfff, true); new DataView(b.buffer).setUint32(16, 0x10000, true); mem.writeBytes(arg(1), b); return 28; }
    const b = new Uint8Array(28), v = new DataView(b.buffer), base = arg(0) & ~0xfff;
    [base, base, 4, 0x1000, 0x1000, 4, 0x20000].forEach((n, i) => v.setUint32(i * 4, n, true)); mem.writeBytes(arg(1), b); return 28;
  });
  // Modules: the EXE plus built-in system DLLs whose exports are the host API table.
  const SYSTEM_DLLS = ['kernel32.dll', 'user32.dll', 'gdi32.dll', 'advapi32.dll', 'winmm.dll', 'ole32.dll', 'ntdll.dll', 'shell32.dll',
    'ddraw.dll', 'd3d8.dll', 'd3d9.dll', 'dpnhpast.dll', 'dinput8.dll', 'dsound.dll']; // DirectX DLLs are implemented by the host
  const ORDINALS = {'dsound.dll': {1: 'DirectSoundCreate', 11: 'DirectSoundCreate8'}};
  const moduleFor = name => {
    let n = name.toLowerCase(); if (!n.endsWith('.dll') && !n.endsWith('.exe')) n += '.dll';
    if (!SYSTEM_DLLS.includes(n)) return null;
    if (!k.modules.has(n)) { k.modules.set(n, k.nextModule); k.nextModule += 0x100000; }
    return k.modules.get(n);
  };
  state.moduleFor = moduleFor;
  define(dll, 'LoadLibraryA', 1, function* (arg, ctl) {
    const name = mem.readCString(arg(0)), m = moduleFor(name);
    if (m !== null) return m;
    if (state.loader.isLocal(name)) { const mod = yield* state.loader.load(name, ctl); return mod ? mod.base : 0; }
    setError(126); return 0; // ERROR_MOD_NOT_FOUND: not a system DLL and not shipped with the game
  });
  define(dll, 'FreeLibrary', 1, () => 1);
  define(dll, 'GetProcAddress', 2, (arg, ctl) => {
    const local = state.loader.byBase(arg(0));
    if (local) { const sym = arg(1) < 0x10000 ? {name:null, ordinal:arg(1)} : {name:mem.readCString(arg(1)), ordinal:null}; const a = state.loader.exportAddress(local, sym, ctl); if (!a) setError(127); return a; }
    const dllName = [...k.modules].find(([, h]) => h === arg(0))?.[0]; if (!dllName) { setError(126); return 0; }
    const proc = arg(1) < 0x10000 ? ORDINALS[dllName]?.[arg(1)] ?? null : mem.readCString(arg(1));
    if (proc === null || !state.hasApi(dllName, proc)) { setError(127); return 0; }
    return ctl.gateway(dllName, proc);
  });
  return k;
}
