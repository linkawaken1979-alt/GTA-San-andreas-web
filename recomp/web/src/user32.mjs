// USER32 / WINMM / ADVAPI32 / ole32 / GDI32 layer on a virtual desktop.
// Windows are plain records (no host window yet); the browser canvas is attached later.
// Handlers that must run guest code (window procedures) are generators: `yield call(fn, args)`
// runs a guest stdcall function and resumes with its EAX.
import {USER_DOCUMENTS} from './kernel32-io.js';

export const call = (fn, args = []) => ({guestCall:{fn, args}});

export const DESKTOP = Object.freeze({width:1280, height:720, workArea:[0, 0, 1280, 720]});
const WM = Object.freeze({NULL:0, CREATE:1, DESTROY:2, SIZE:5, ACTIVATE:6, SETFOCUS:7, NCCREATE:0x81, NCCALCSIZE:0x83,
  GETMINMAXINFO:0x24, WINDOWPOSCHANGING:0x46, WINDOWPOSCHANGED:0x47, SHOWWINDOW:0x18, ERASEBKGND:0x14, QUIT:0x12, MOVE:3});
const WS_VISIBLE = 0x10000000;
const ERROR = {FILE_NOT_FOUND:2, INVALID_WINDOW_HANDLE:1400, CLASS_DOES_NOT_EXIST:1407, CLASS_ALREADY_EXISTS:1410, INVALID_PARAMETER:87};

export function installUser32({define, mem, state, setError, internString, heapAllocate, encoder}) {
  const u = state.user32 = {
    classes:new Map(), atoms:new Map(), nextAtom:0xc000, windows:new Map(), nextHwnd:0x00010010,
    queue:[], cursorVisible:1, cursorPos:[640, 360], capture:0, focus:0, keys:new Uint8Array(256), timers:new Map(),
    registry:new Map(), nextRegKey:0x80000100, quitPosted:false, timeResolution:0,
  };
  const dll = 'user32.dll';
  const cstr = p => (p === 0 ? '' : p < 0x10000 ? `#${p}` : mem.readCString(p));
  const rect = (x, y, w, h) => { const b = new Uint8Array(16), v = new DataView(b.buffer); [x, y, x + w, y + h].forEach((n, i) => v.setInt32(i * 4, n, true)); return b; };
  const s32 = n => n | 0;

  // ---- system parameters -----------------------------------------------------------
  define(dll, 'SystemParametersInfoA', 4, (arg, ctl) => {
    const [action, param, pv] = [arg(0), arg(1), arg(2)];
    switch (action) {
      case 0x30: if (!pv) { setError(ERROR.INVALID_PARAMETER); return 0; } mem.writeBytes(pv, rect(...DESKTOP.workArea.slice(0, 2), DESKTOP.width, DESKTOP.height)); return 1; // GETWORKAREA
      case 0x10: case 0x11: case 0x2001: case 0x56: case 0x55: // screensaver / lowpower / accessibility toggles: accepted, no effect in the guest
        if (action === 0x10 && pv) mem.write32(pv, 0);
        return 1;
      case 0x3a: case 0x3b: // STICKYKEYS / TOGGLEKEYS: size checked, state recorded
        if (!pv || mem.read32(pv) !== param) { setError(ERROR.INVALID_PARAMETER); return 0; }
        if (action === 0x3a) { u.stickyKeys = mem.read32(pv + 4); } else { u.toggleKeys = mem.read32(pv + 4); }
        return 1;
      default: ctl.unsupported(`SystemParametersInfoA action ${action.toString(16)}`); return 0;
    }
  });
  define(dll, 'GetKeyboardLayout', 1, () => 0x04090409);
  define(dll, 'MapVirtualKeyA', 2, arg => (arg(1) === 2 ? arg(0) : arg(0))); // identity for the US layout subset used for text
  define(dll, 'GetKeyState', 1, arg => (u.keys[arg(0) & 0xff] ? 0x8000 : 0));
  define(dll, 'wsprintfA', 0, (arg, ctl) => { // cdecl varargs: caller cleans the stack
    const out = arg(0), fmt = mem.readCString(arg(1)); let next = 2, text = '';
    for (let i = 0; i < fmt.length; i++) {
      if (fmt[i] !== '%') { text += fmt[i]; continue; }
      let spec = ''; i++;
      while (i < fmt.length && /[-+ #0-9l]/.test(fmt[i])) spec += fmt[i++];
      const kind = fmt[i], zero = /^0/.test(spec), width = Number(spec.replace(/[^0-9]/g, '').replace(/^0/, '')) || 0, left = spec.includes('-');
      let piece;
      if (kind === '%') piece = '%';
      else if (kind === 'd' || kind === 'i') piece = String(s32(arg(next++)));
      else if (kind === 'u') piece = String(arg(next++));
      else if (kind === 'x') piece = arg(next++).toString(16);
      else if (kind === 'X') piece = arg(next++).toString(16).toUpperCase();
      else if (kind === 'c') piece = String.fromCharCode(arg(next++) & 0xff);
      else if (kind === 's') piece = mem.readCString(arg(next++));
      else { ctl.unsupported(`wsprintfA format %${spec}${kind}`); return 0; }
      text += left ? piece.padEnd(width) : piece.padStart(width, zero && kind !== 's' ? '0' : ' ');
    }
    const bytes = encoder.encode(text + '\0'); mem.writeBytes(out, bytes); return bytes.length - 1;
  }).cdecl = true;

  // ---- window classes and windows --------------------------------------------------
  define(dll, 'RegisterClassA', 1, arg => {
    const p = arg(0), name = mem.readCString(mem.read32(p + 36));
    if (u.atoms.has(name.toLowerCase())) { setError(ERROR.CLASS_ALREADY_EXISTS); return 0; }
    const atom = u.nextAtom++;
    u.classes.set(atom, {name, style:mem.read32(p), wndProc:mem.read32(p + 4), extra:mem.read32(p + 8), windowExtra:mem.read32(p + 12),
      instance:mem.read32(p + 16), icon:mem.read32(p + 20), cursor:mem.read32(p + 24), background:mem.read32(p + 28), menu:mem.read32(p + 32)});
    u.atoms.set(name.toLowerCase(), atom); return atom;
  });
  define(dll, 'LoadIconA', 2, arg => 0x00020000 + (arg(1) & 0xffff));   // stock/resource handles are opaque ids
  define(dll, 'LoadCursorA', 2, arg => 0x00030000 + (arg(1) & 0xffff));
  define(dll, 'SetCursor', 1, arg => { const old = u.cursor ?? 0; u.cursor = arg(0); return old; });
  define(dll, 'ShowCursor', 1, arg => (u.cursorVisible += arg(0) ? 1 : -1));
  define(dll, 'SetCursorPos', 2, arg => { u.cursorPos = [s32(arg(0)), s32(arg(1))]; return 1; });
  define(dll, 'GetCursorPos', 1, arg => {
    const p = arg(0);
    if (!p) return 0;
    mem.write32(p, (u.cursorPos?.[0] ?? 640) >>> 0);
    mem.write32(p + 4, (u.cursorPos?.[1] ?? 360) >>> 0);
    return 1;
  });
  define(dll, 'ClipCursor', 1, arg => { u.clip = arg(0) ? [...Array(4)].map((_, i) => s32(mem.read32(arg(0) + i * 4))) : null; return 1; });
  define(dll, 'SetCapture', 1, arg => { const old = u.capture; u.capture = arg(0); return old; });
  define(dll, 'ReleaseCapture', 0, () => { u.capture = 0; return 1; });
  const DESKTOP_HWND = 0x00010001;
  u.windows.set(DESKTOP_HWND, {className:'#32769', wndProc:0, style:0x96000000, exStyle:0, title:'', parent:0, instance:0, x:0, y:0, width:DESKTOP.width, height:DESKTOP.height, extra:new Map(), visible:true, userData:0, desktop:true});
  define(dll, 'GetDesktopWindow', 0, () => DESKTOP_HWND);
  define(dll, 'FindWindowA', 2, arg => {
    const cls = arg(0) ? mem.readCString(arg(0)).toLowerCase() : null, title = arg(1) ? mem.readCString(arg(1)) : null;
    for (const [h, w] of u.windows) if ((!cls || w.className.toLowerCase() === cls) && (title === null || w.title === title)) return h;
    return 0;
  });

  const frame = (style, exStyle) => (style & 0x00c00000 ? {left:3, top:style & 0x00c00000 ? 26 : 3, right:3, bottom:3} : {left:0, top:0, right:0, bottom:0});
  const adjust = (pr, style, ex) => {
    const f = frame(style, ex), v = (i) => s32(mem.read32(pr + i * 4));
    const l = v(0), t = v(1), r = v(2), b = v(3);
    mem.writeBytes(pr, (() => { const o = new Uint8Array(16), d = new DataView(o.buffer); [l - f.left, t - f.top, r + f.right, b + f.bottom].forEach((n, i) => d.setInt32(i * 4, n, true)); return o; })());
    return 1;
  };
  define(dll, 'AdjustWindowRect', 3, arg => adjust(arg(0), arg(1), 0));
  define(dll, 'AdjustWindowRectEx', 4, arg => adjust(arg(0), arg(1), arg(3)));

  define(dll, 'CreateWindowExA', 12, function* (arg) {
    const [exStyle, clsPtr, titlePtr, style, x, y, w, h, parent, menu, instance, param] = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(arg);
    const className = cstr(clsPtr), atom = clsPtr < 0x10000 ? clsPtr : u.atoms.get(className.toLowerCase());
    const cls = u.classes.get(atom);
    if (!cls) { setError(ERROR.CLASS_DOES_NOT_EXIST); return 0; }
    const CW_USEDEFAULT = 0x80000000;
    const win = {className:cls.name, wndProc:cls.wndProc, style, exStyle, title:titlePtr ? cstr(titlePtr) : '', parent, instance,
      x:x === CW_USEDEFAULT ? 0 : s32(x), y:y === CW_USEDEFAULT ? 0 : s32(y), width:w === CW_USEDEFAULT ? 640 : s32(w), height:h === CW_USEDEFAULT ? 480 : s32(h),
      extra:new Map(), visible:false, userData:0};
    const hwnd = u.nextHwnd; u.nextHwnd += 0x10; u.windows.set(hwnd, win);
    // CREATESTRUCTA (48 bytes) lives on the guest heap for the duration of the creation messages.
    const cs = heapAllocate(48), v = new DataView(new ArrayBuffer(48));
    [param, instance, menu, parent, win.height, win.width, win.y, win.x, style, clsPtr ? titlePtr : 0, clsPtr, exStyle].forEach((n, i) => v.setUint32(i * 4 + 0, n >>> 0, true));
    // layout: lpCreateParams,hInstance,hMenu,hwndParent,cy,cx,y,x,style,lpszName,lpszClass,dwExStyle
    mem.writeBytes(cs, new Uint8Array(v.buffer));
    if (win.wndProc) {
      const ok = yield call(win.wndProc, [hwnd, WM.NCCREATE, 0, cs]);
      if (ok === 0) { u.windows.delete(hwnd); return 0; }
      const created = yield call(win.wndProc, [hwnd, WM.CREATE, 0, cs]);
      if ((created | 0) === -1) { u.windows.delete(hwnd); return 0; }
    }
    if (style & WS_VISIBLE) win.visible = true;
    return hwnd;
  });
  define(dll, 'DestroyWindow', 1, function* (arg) {
    const win = u.windows.get(arg(0)); if (!win) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    if (win.wndProc) yield call(win.wndProc, [arg(0), WM.DESTROY, 0, 0]);
    u.windows.delete(arg(0)); return 1;
  });
  define(dll, 'ShowWindow', 2, function* (arg) {
    const win = u.windows.get(arg(0)); if (!win) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    const was = win.visible ? 1 : 0; win.visible = arg(1) !== 0; // SW_HIDE
    if (win.wndProc) yield call(win.wndProc, [arg(0), WM.SHOWWINDOW, win.visible ? 1 : 0, 0]);
    // First time a window is shown it becomes the active, focused window of the (only) active application.
    if (win.visible && !win.activated && win.wndProc && !(win.style & 0x40000000)) {
      win.activated = true; u.focus = arg(0); u.foreground = arg(0);
      yield call(win.wndProc, [arg(0), 0x1c /* WM_ACTIVATEAPP */, 1, state.threadId]);
      yield call(win.wndProc, [arg(0), WM.ACTIVATE, 1 /* WA_ACTIVE */, 0]);
      yield call(win.wndProc, [arg(0), WM.SETFOCUS, 0, 0]);
    }
    return was;
  });
  define(dll, 'UpdateWindow', 1, arg => (u.windows.has(arg(0)) ? 1 : (setError(ERROR.INVALID_WINDOW_HANDLE), 0)));
  define(dll, 'IsIconic', 1, arg => (u.windows.get(arg(0))?.minimized ? 1 : 0));
  define(dll, 'GetMenu', 1, arg => u.windows.get(arg(0))?.menu ?? 0);
  define(dll, 'SetForegroundWindow', 1, arg => { u.foreground = arg(0); return 1; });
  define(dll, 'SetFocus', 1, arg => { const old = u.focus; u.focus = arg(0); return old; });
  define(dll, 'SetWindowTextA', 2, arg => { const w = u.windows.get(arg(0)); if (!w) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; } w.title = cstr(arg(1)); return 1; });
  define(dll, 'GetWindowLongA', 2, arg => {
    const w = u.windows.get(arg(0)); if (!w) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    switch (s32(arg(1))) { case -16: return w.style; case -20: return w.exStyle; case -4: return w.wndProc; case -21: return w.userData; case -6: return w.instance; default: return w.extra.get(s32(arg(1))) ?? 0; }
  });
  define(dll, 'SetWindowLongA', 3, arg => {
    const w = u.windows.get(arg(0)); if (!w) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    const idx = s32(arg(1)), value = arg(2); let old;
    switch (idx) { case -16: old = w.style; w.style = value; break; case -20: old = w.exStyle; w.exStyle = value; break;
      case -4: old = w.wndProc; w.wndProc = value; break; case -21: old = w.userData; w.userData = value; break;
      default: old = w.extra.get(idx) ?? 0; w.extra.set(idx, value); }
    return old;
  });
  define(dll, 'SetWindowPos', 7, function* (arg) {
    const w = u.windows.get(arg(0)); if (!w) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    const flags = arg(6);
    if (!(flags & 2)) { w.x = s32(arg(2)); w.y = s32(arg(3)); }       // SWP_NOMOVE
    if (!(flags & 1)) { w.width = s32(arg(4)); w.height = s32(arg(5)); } // SWP_NOSIZE
    if (flags & 0x40) w.visible = true; if (flags & 0x80) w.visible = false;
    return 1;
  });
  define(dll, 'GetWindowRect', 2, arg => { const w = u.windows.get(arg(0)); if (!w) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; } mem.writeBytes(arg(1), rect(w.x, w.y, w.width, w.height)); return 1; });
  define(dll, 'GetClientRect', 2, arg => {
    const w = u.windows.get(arg(0)); if (!w) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    const f = frame(w.style, w.exStyle); mem.writeBytes(arg(1), rect(0, 0, w.width - f.left - f.right, w.height - f.top - f.bottom)); return 1;
  });
  define(dll, 'ClientToScreen', 2, arg => {
    const w = u.windows.get(arg(0)); if (!w) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    const f = frame(w.style, w.exStyle), p = arg(1);
    mem.write32(p, (s32(mem.read32(p)) + w.x + f.left) >>> 0); mem.write32(p + 4, (s32(mem.read32(p + 4)) + w.y + f.top) >>> 0); return 1;
  });
  define(dll, 'ScreenToClient', 2, arg => {
    const w = u.windows.get(arg(0)); if (!w) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    const f = frame(w.style, w.exStyle), p = arg(1);
    mem.write32(p, (s32(mem.read32(p)) - (w.x + f.left)) >>> 0); mem.write32(p + 4, (s32(mem.read32(p + 4)) - (w.y + f.top)) >>> 0); return 1;
  });
  define(dll, 'GetWindowPlacement', 2, arg => {
    const w = u.windows.get(arg(0)); if (!w) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    const p = arg(1); if (mem.read32(p) !== 44) { setError(ERROR.INVALID_PARAMETER); return 0; }
    const b = new Uint8Array(44), v = new DataView(b.buffer);
    v.setUint32(0, 44, true); v.setUint32(8, w.minimized ? 2 : 1, true); // SW_SHOWMINIMIZED / SW_SHOWNORMAL
    [w.x, w.y, w.x + w.width, w.y + w.height].forEach((n, i) => v.setInt32(28 + i * 4, n, true));
    mem.writeBytes(p, b); return 1;
  });
  define(dll, 'GetDlgItem', 2, () => 0);
  define(dll, 'SetTimer', 4, arg => { const id = arg(1) || (u.timers.size + 1); u.timers.set(id, {hwnd:arg(0), interval:arg(2), proc:arg(3)}); return id; });

  // ---- messages --------------------------------------------------------------------
  define(dll, 'DefWindowProcA', 4, arg => {
    const [hwnd, msg, , l] = [0, 1, 2, 3].map(arg);
    if (msg === WM.NCCREATE || msg === WM.CREATE) return 1 - (msg === WM.CREATE ? 1 : 0); // NCCREATE: TRUE, CREATE: 0 (continue)
    if (msg === WM.ERASEBKGND) return 1;
    return 0;
  });
  define(dll, 'PostQuitMessage', 1, arg => { u.queue.push({hwnd:0, message:WM.QUIT, wParam:arg(0), lParam:0}); return 0; });
  define(dll, 'PeekMessageA', 5, arg => {
    const [pmsg, , min, max, remove] = [0, 1, 2, 3, 4].map(arg);
    const i = u.queue.findIndex(m => (!min && !max) || (m.message >= min && m.message <= max));
    if (i < 0) return 0;
    const m = u.queue[i]; if (remove & 1) u.queue.splice(i, 1);
    const b = new Uint8Array(28), v = new DataView(b.buffer);
    [m.hwnd, m.message, m.wParam, m.lParam, state.tick?.() ?? 0, u.cursorPos[0], u.cursorPos[1]].forEach((n, k) => v.setUint32(k * 4, n >>> 0, true));
    mem.writeBytes(pmsg, b); return 1;
  });
  define(dll, 'TranslateMessage', 1, () => 0);
  define(dll, 'DispatchMessageA', 1, function* (arg) {
    const p = arg(0), hwnd = mem.read32(p), w = u.windows.get(hwnd);
    if (!w?.wndProc) return 0;
    return yield call(w.wndProc, [hwnd, mem.read32(p + 4), mem.read32(p + 8), mem.read32(p + 12)]);
  });
  define(dll, 'SendMessageA', 4, function* (arg) {
    const w = u.windows.get(arg(0)); if (!w?.wndProc) { setError(ERROR.INVALID_WINDOW_HANDLE); return 0; }
    return yield call(w.wndProc, [arg(0), arg(1), arg(2), arg(3)]);
  });
  define(dll, 'MessageBoxA', 4, (arg, ctl) => { // blocking dialog: record text and fail loudly instead of fabricating a click
    ctl.unsupported(`MessageBoxA("${cstr(arg(2))}", "${cstr(arg(1))}")`); return 0;
  });
  define(dll, 'DialogBoxParamA', 5, (arg, ctl) => { ctl.unsupported('DialogBoxParamA'); return 0; });
  define(dll, 'EndDialog', 2, (arg, ctl) => { ctl.unsupported('EndDialog'); return 0; });

  // ---- WINMM -----------------------------------------------------------------------
  const clock = state.clock ?? (() => performance.now());
  define('winmm.dll', 'timeGetTime', 0, () => Math.floor(clock()) >>> 0);
  define('winmm.dll', 'timeBeginPeriod', 1, arg => { u.timeResolution = arg(0); return 0; });
  define('winmm.dll', 'timeEndPeriod', 1, () => 0);
  define('winmm.dll', 'timeGetDevCaps', 2, arg => { if (arg(1) < 8) return 97; mem.write32(arg(0), 1); mem.write32(arg(0) + 4, 1000000); return 0; });

  // ---- GDI32 / ole32 ---------------------------------------------------------------
  define('gdi32.dll', 'DeleteObject', 1, arg => (arg(0) ? 1 : 0));
  define('ole32.dll', 'CoInitialize', 1, () => { u.comInitialized = (u.comInitialized ?? 0) + 1; return u.comInitialized > 1 ? 1 : 0; });
  // Only classes the host implements are registered (DirectSound); anything else, e.g. DirectShow
  // for the intro movies, gets an honest REGDB_E_CLASSNOTREG.
  define('ole32.dll', 'CoCreateInstance', 5, (arg, ctl) => {
    if (arg(4)) mem.write32(arg(4), 0);
    const factory = state.comClasses?.get(state.com.guid(arg(0)));
    if (!factory) return 0x80040154;
    if (arg(1)) return 0x80040110; // CLASS_E_NOAGGREGATION
    const {hr, ptr} = factory(ctl, state.com.guid(arg(3)));
    if (!hr) mem.write32(arg(4), ptr); return hr;
  });
  define('ole32.dll', 'CoTaskMemFree', 1, arg => { if (arg(0)) state.heapFree(arg(0)); return 0; });
  define('ole32.dll', 'StringFromCLSID', 2, arg => {
    const text = `{${state.com.guid(arg(0)).toUpperCase()}}\0`, p = heapAllocate(text.length * 2);
    const b = new Uint8Array(text.length * 2); for (let i = 0; i < text.length; i++) b[i * 2] = text.charCodeAt(i);
    mem.writeBytes(p, b); mem.write32(arg(1), p); return 0;
  });
  define('ole32.dll', 'CoUninitialize', 0, () => { u.comInitialized--; return 0; });

  // ---- ADVAPI32 registry (volatile, empty at start like a fresh profile) -------------
  const HKLM = 0x80000002, HKCU = 0x80000001, ROOTS = new Map([[HKCU, 'HKCU'], [HKLM, 'HKLM'], [0x80000000, 'HKCR']]);
  const keyPath = (parent, sub) => `${ROOTS.get(parent) ?? u.registry.get(`#${parent}`)?.path ?? '?'}\\${sub}`.replace(/\\+$/, '').toLowerCase();
  const registryKeys = u.registryKeys = new Map(); // path -> Map(valueName -> {type, data})
  const openHandles = u.openKeys = new Map();
  // The game keeps settings and saved games in "<Personal>\GTA San Andreas User Files" (0x744fb0); without this
  // value it falls back to a relative path that grows with the current directory.
  registryKeys.set('hkcu\\software\\microsoft\\windows\\currentversion\\explorer\\shell folders',
    new Map([['personal', {type:1, data:new TextEncoder().encode(`${USER_DOCUMENTS}\0`)}]]));
  function open(parent, sub, create) {
    if (!ROOTS.has(parent) && !openHandles.has(parent)) return null;
    const base = ROOTS.has(parent) ? ROOTS.get(parent) : openHandles.get(parent);
    const path = (sub ? `${base}\\${sub}` : base).toLowerCase().replace(/\\+/g, '\\').replace(/\\$/, '');
    if (!registryKeys.has(path)) { if (!create) return null; registryKeys.set(path, new Map()); }
    const h = u.nextRegKey++; openHandles.set(h, path); return h;
  }
  const openKey = arg => { const sub = arg(1) ? mem.readCString(arg(1)) : ''; const h = open(arg(0), sub, false); if (h === null) return ERROR.FILE_NOT_FOUND; mem.write32(arg(2), h); return 0; };
  define('advapi32.dll', 'RegOpenKeyA', 3, arg => { const sub = arg(1) ? mem.readCString(arg(1)) : ''; const h = open(arg(0), sub, false); if (h === null) return ERROR.FILE_NOT_FOUND; mem.write32(arg(2), h); return 0; });
  define('advapi32.dll', 'RegOpenKeyExA', 5, arg => { const sub = arg(1) ? mem.readCString(arg(1)) : ''; const h = open(arg(0), sub, false); if (h === null) return ERROR.FILE_NOT_FOUND; mem.write32(arg(4), h); return 0; });
  define('advapi32.dll', 'RegCreateKeyExA', 9, arg => {
    const sub = mem.readCString(arg(1)), existed = registryKeys.has(keyPath0(arg(0), sub));
    const h = open(arg(0), sub, true); if (h === null) return ERROR.FILE_NOT_FOUND;
    mem.write32(arg(7), h); if (arg(8)) mem.write32(arg(8), existed ? 2 : 1); return 0;
  });
  function keyPath0(parent, sub) { const base = ROOTS.has(parent) ? ROOTS.get(parent) : openHandles.get(parent); return (sub ? `${base}\\${sub}` : base).toLowerCase().replace(/\\+/g, '\\').replace(/\\$/, ''); }
  define('advapi32.dll', 'RegCloseKey', 1, arg => { if (ROOTS.has(arg(0))) return 0; return openHandles.delete(arg(0)) ? 0 : 6; });
  define('advapi32.dll', 'RegSetValueExA', 6, arg => {
    const path = openHandles.get(arg(0)); if (!path) return 6;
    const size = arg(5); registryKeys.get(path).set(mem.readCString(arg(1)).toLowerCase(), {type:arg(3), data:mem.readBytes(arg(4), size).slice()}); return 0;
  });
  const ERROR_NO_MORE_ITEMS = 259;
  const subkeys = path => [...registryKeys.keys()].filter(k => k.startsWith(path + '\\') && !k.slice(path.length + 1).includes('\\')).sort();
  const keyOf = h => openHandles.get(h) ?? (ROOTS.has(h) ? ROOTS.get(h).toLowerCase() : null);
  define('advapi32.dll', 'RegCreateKeyA', 3, arg => { const h = open(arg(0), arg(1) ? mem.readCString(arg(1)) : '', true); if (h === null) return ERROR.FILE_NOT_FOUND; mem.write32(arg(2), h); return 0; });
  define('advapi32.dll', 'RegEnumKeyExA', 8, arg => {
    const path = keyOf(arg(0)); if (!path) return 6;
    const list = subkeys(path); if (arg(1) >= list.length) return ERROR_NO_MORE_ITEMS;
    const name = list[arg(1)].slice(path.length + 1), cap = mem.read32(arg(3));
    if (cap <= name.length) return 234; // ERROR_MORE_DATA
    mem.writeBytes(arg(2), new TextEncoder().encode(name + '\0')); mem.write32(arg(3), name.length);
    if (arg(6)) mem.write32(arg(6), 0); if (arg(7)) mem.writeBytes(arg(7), new Uint8Array(8)); return 0;
  });
  define('advapi32.dll', 'RegDeleteKeyA', 2, arg => {
    const base = keyOf(arg(0)); if (!base) return 6;
    const path = `${base}\\${mem.readCString(arg(1))}`.toLowerCase();
    if (!registryKeys.has(path)) return ERROR.FILE_NOT_FOUND;
    if (subkeys(path).length) return 5; // ERROR_ACCESS_DENIED: keys with subkeys cannot be deleted
    registryKeys.delete(path); return 0;
  });
  define('advapi32.dll', 'RegSetValueA', 5, arg => { // default value of a (created) subkey, REG_SZ only
    if (arg(2) !== 1) return ERROR.INVALID_PARAMETER;
    const h = open(arg(0), arg(1) ? mem.readCString(arg(1)) : '', true); if (h === null) return ERROR.FILE_NOT_FOUND;
    const text = mem.readCString(arg(3)); registryKeys.get(openHandles.get(h)).set('', {type:1, data:new TextEncoder().encode(text + '\0')});
    openHandles.delete(h); return 0;
  });
  define('advapi32.dll', 'RegQueryValueExA', 6, arg => {
    const path = openHandles.get(arg(0)) ?? (ROOTS.has(arg(0)) ? ROOTS.get(arg(0)).toLowerCase() : null); if (!path) return 6;
    const value = registryKeys.get(path)?.get((arg(1) ? mem.readCString(arg(1)) : '').toLowerCase()); if (!value) return ERROR.FILE_NOT_FOUND;
    const [pType, pData, pSize] = [arg(3), arg(4), arg(5)]; if (pType) mem.write32(pType, value.type);
    if (!pSize) return pData ? ERROR.INVALID_PARAMETER : 0;
    const cap = mem.read32(pSize); mem.write32(pSize, value.data.length);
    if (!pData) return 0; if (cap < value.data.length) return 234; mem.writeBytes(pData, value.data); return 0;
  });
  return u;
}
