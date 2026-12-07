// The game's gamepad (src/dinput.js: one DirectInput controller with the PS2 layout of the game's own joypad
// configuration), fed from two sources merged every animation frame:
// - a real controller through the Gamepad API ("standard" mapping: Xbox / PlayStation / Switch Pro layouts);
// - touch controls drawn over the image (phones and tablets): a floating stick on the left half, the camera on
//   the right half (dragging the finger moves it, as a mouse would), and buttons. They hide while a controller is
//   in use (a phone with a controller) and come back with a touch on the screen.
// The camera goes as mouse movement: with the game's default controls (Mouse + Keys) the camera follows the mouse
// only, the right stick of the pad turns it just in the Joypad configuration. So the right stick (a controller's
// and the touch one) is also sent as mouse movement.
// Buttons are the game's numbers minus one (0 circle/fire ... 15 d-pad left); axes are left x/y, right x/y.
export const B = {FIRE:0, SPRINT:1, JUMP:2, ENTER:3, L2:4, R2:5, L1:6, AIM:7, CAMERA:8, L3:9, R3:10, START:11, UP:12, RIGHT:13, DOWN:14, LEFT:15};
// Gamepad API standard button -> the game's button. B/circle fires, A/cross sprints, X/square jumps, Y/triangle
// gets in a car, as on the PS2; Start is the pause menu (Esc).
const FROM_STANDARD = {1:B.FIRE, 0:B.SPRINT, 2:B.JUMP, 3:B.ENTER, 6:B.L2, 7:B.R2, 4:B.L1, 5:B.AIM, 8:B.CAMERA, 10:B.L3, 11:B.R3,
  12:B.UP, 15:B.RIGHT, 13:B.DOWN, 14:B.LEFT};
const STANDARD_START = 9, DEAD_ZONE = 0.15;
// camera: mouse counts per second with a controller's right stick fully over, per CSS pixel of finger drag
const STICK_LOOK = 900, TOUCH_LOOK = 1.6;

export const hasTouch = () => matchMedia('(pointer: coarse)').matches; // a phone or tablet, not a laptop that also has a touch screen

export function startPads({stage, push, EV, tapKey, touch = hasTouch(), onTouch = () => {}, onOptions = () => {}, onCheats = () => {}, control = null}) {
  const sent = {axes:[0, 0, 0, 0], buttons:new Array(16).fill(false)};
  const touchState = {axes:[0, 0, 0, 0], buttons:new Array(16).fill(false), sticks:[false, false]};
  const buttonMap = new Map();
  let startHeld = false, frame = 0, lastTick = performance.now(), lookX = 0, lookY = 0, lastInMenu = null, lastVehState = null, lastInCutscene = null;
  // mouse movement in whole counts; the fractions carry over
  const look = (dx, dy) => {
    lookX += dx; lookY += dy;
    const x = Math.trunc(lookX), y = Math.trunc(lookY);
    if (x || y) { lookX -= x; lookY -= y; push(EV.MOVE, x, y, 0); }
  };

  function updateLabels(inMenu, veh, inCutscene) {
    const sprint = buttonMap.get(B.SPRINT);
    const enter = buttonMap.get(B.ENTER);
    const jump = buttonMap.get(B.JUMP);
    const crouch = buttonMap.get(B.L3);
    const aim = buttonMap.get(B.AIM);
    const action = buttonMap.get(B.L1);
    const l2 = buttonMap.get(B.L2);
    const r2 = buttonMap.get(B.R2);

    if (inCutscene && !inMenu) {
      if (sprint) sprint.innerHTML = 'Skip';
      return;
    }

    if (inMenu) {
      if (sprint) sprint.innerHTML = 'Select';
      if (enter) enter.innerHTML = 'Back';
      return;
    }

    if (veh === 0) { // On foot
      if (sprint) sprint.innerHTML = 'Sprint';
      if (enter) enter.innerHTML = 'Vehicle';
      if (jump) jump.innerHTML = 'Jump';
      if (crouch) crouch.innerHTML = 'Crouch';
      if (aim) aim.innerHTML = 'Aim';
      if (action) action.innerHTML = 'Action';
      if (l2) l2.innerHTML = '◀ Weapon';
      if (r2) r2.innerHTML = 'Weapon ▶';
    } else if (veh === 2) { // Helicopter
      if (sprint) sprint.innerHTML = 'Ascend';
      if (enter) enter.innerHTML = 'Exit';
      if (jump) jump.innerHTML = 'Descend';
      if (crouch) crouch.innerHTML = 'Horn';
      if (aim) aim.innerHTML = 'Lock-On';
      if (action) action.innerHTML = 'Fire';
      if (l2) l2.innerHTML = 'Rudder ◀';
      if (r2) r2.innerHTML = 'Rudder ▶';
    } else if (veh === 3) { // Plane / Jet (Hydra)
      if (sprint) sprint.innerHTML = 'Throttle';
      if (enter) enter.innerHTML = 'Bail Out';
      if (jump) jump.innerHTML = 'Airbrake';
      if (crouch) crouch.innerHTML = 'Landing<br>Gear';
      if (aim) aim.innerHTML = 'Lock-On';
      if (action) action.innerHTML = 'Fire';
      if (l2) l2.innerHTML = 'Rudder ◀';
      if (r2) r2.innerHTML = 'Rudder ▶';
    } else if (veh === 4) { // Bicycle (BMX)
      if (sprint) sprint.innerHTML = 'Pedal';
      if (enter) enter.innerHTML = 'Exit';
      if (jump) jump.innerHTML = 'Brake';
      if (crouch) crouch.innerHTML = 'Bell';
      if (aim) aim.innerHTML = 'Bunny<br>Hop';
      if (action) action.innerHTML = 'Hop';
      if (l2) l2.innerHTML = 'Look ◀';
      if (r2) r2.innerHTML = 'Look ▶';
    } else if (veh === 5) { // Motorcycle / Quad
      if (sprint) sprint.innerHTML = 'Accelerate';
      if (enter) enter.innerHTML = 'Exit';
      if (jump) jump.innerHTML = 'Brake<br>Reverse';
      if (crouch) crouch.innerHTML = 'Horn';
      if (aim) aim.innerHTML = 'Rear<br>Brake';
      if (action) action.innerHTML = 'Drive-By';
      if (l2) l2.innerHTML = 'Look ◀';
      if (r2) r2.innerHTML = 'Look ▶';
    } else { // Car / Boat
      if (sprint) sprint.innerHTML = 'Accelerate';
      if (enter) enter.innerHTML = 'Exit';
      if (jump) jump.innerHTML = 'Brake<br>Reverse';
      if (crouch) crouch.innerHTML = 'Horn';
      if (aim) aim.innerHTML = 'Handbrake';
      if (action) action.innerHTML = 'Radio';
      if (l2) l2.innerHTML = 'Look ◀';
      if (r2) r2.innerHTML = 'Look ▶';
    }
  }

  // ---- real controller
  const deadZone = (x, y) => {
    const m = Math.hypot(x, y); if (m < DEAD_ZONE) return [0, 0];
    const k = Math.min(1, (m - DEAD_ZONE) / (1 - DEAD_ZONE)) / m; return [x * k, y * k];
  };
  function readGamepad() {
    const pad = [...(navigator.getGamepads?.() ?? [])].find(p => p && p.connected && p.mapping === 'standard')
      ?? [...(navigator.getGamepads?.() ?? [])].find(p => p && p.connected);
    if (!pad) return null;
    const ax = i => pad.axes[i] ?? 0, pressed = i => !!pad.buttons[i] && (pad.buttons[i].pressed || pad.buttons[i].value > 0.3);
    const buttons = new Array(16).fill(false);
    for (const [from, to] of Object.entries(FROM_STANDARD)) if (pressed(+from)) buttons[to] = true;
    return {axes:[...deadZone(ax(0), ax(1)), ...deadZone(ax(2), ax(3))], buttons, start:pressed(STANDARD_START)};
  }

  function tick() {
    frame = requestAnimationFrame(tick);
    const now = performance.now(), dt = Math.min(0.1, (now - lastTick) / 1000); lastTick = now;
    if (control) {
      const inMenu = Atomics.load(control, 1) !== 0;
      const vehState = control.length > 4 ? Atomics.load(control, 4) : 0;
      const inCutscene = control.length > 5 ? Atomics.load(control, 5) !== 0 : false;
      if (inMenu !== lastInMenu || vehState !== lastVehState || inCutscene !== lastInCutscene) {
        lastInMenu = inMenu;
        lastVehState = vehState;
        lastInCutscene = inCutscene;
        if (layer) {
          layer.classList.toggle('in-menu', inMenu);
          layer.classList.toggle('in-cutscene', inCutscene && !inMenu);
          if (inCutscene) {
            layer.classList.remove('show-dpad');
            layer.querySelector('.dpad-toggle')?.classList.remove('active');
          }
        }
        updateLabels(inMenu, vehState, inCutscene);
      }
    }
    const pad = readGamepad();
    if (pad && (pad.axes[2] || pad.axes[3])) look(pad.axes[2] * STICK_LOOK * dt, pad.axes[3] * STICK_LOOK * dt);
    if (layer && !layer.hidden && pad && (pad.start || pad.buttons.some(Boolean) || pad.axes.some(v => v))) showTouch(false);
    const axes = [0, 1, 2, 3].map(i => {
      const t = touchState.sticks[i >> 1] ? touchState.axes[i] : 0, g = pad?.axes[i] ?? 0;
      return Math.abs(t) > Math.abs(g) ? t : g;
    });
    axes.forEach((v, i) => { if (Math.abs(v - sent.axes[i]) > 0.004 || (v === 0 && sent.axes[i] !== 0)) { sent.axes[i] = v; push(EV.PAD_AXIS, i, Math.round(v * 1000)); } });
    for (let i = 0; i < 16; i++) {
      const down = touchState.buttons[i] || !!pad?.buttons[i];
      if (down !== sent.buttons[i]) { sent.buttons[i] = down; push(EV.PAD_BUTTON, i, down ? 1 : 0); }
    }
    const start = !!pad?.start;
    if (start && !startHeld) tapKey('Escape');
    startHeld = start;
  }
  frame = requestAnimationFrame(tick);

  // ---- touch controls
  let layer = null;
  if (touch) layer = buildTouch();
  // the browser reports a controller once one of its buttons is pressed: from then on the screen stays clean
  function showTouch(on) {
    if (!layer || layer.hidden === !on) return;
    layer.hidden = !on;
    if (!on) {
      touchState.axes.fill(0); touchState.buttons.fill(false); touchState.sticks.fill(false);
      for (const b of layer.querySelectorAll('.on')) b.classList.remove('on');
      for (const r of layer.querySelectorAll('.stick')) r.style.display = 'none';
      layer.classList.remove('show-dpad');
      layer.querySelector('.dpad-toggle')?.classList.remove('active');
    }
  }
  if (layer) {
    addEventListener('gamepadconnected', () => showTouch(false));
    addEventListener('gamepaddisconnected', () => { if (![...(navigator.getGamepads?.() ?? [])].some(p => p?.connected)) showTouch(true); });
    stage.addEventListener('pointerdown', e => { if (e.pointerType === 'touch' && layer.hidden) showTouch(true); }, true);
  }
  function buildTouch() {
    const css = document.createElement('style');
    css.textContent = `
      #touch { position:absolute; inset:0; z-index:2; touch-action:none; user-select:none; -webkit-user-select:none; -webkit-touch-callout:none; }
      #touch, #touch * {
        user-select:none !important; -webkit-user-select:none !important;
        -webkit-touch-callout:none !important; -webkit-tap-highlight-color:transparent !important;
        -webkit-user-drag:none !important;
      }
      #touch .zone { position:absolute; top:0; bottom:0; touch-action:none; }
      #touch .stick { position:absolute; width:26vmin; height:26vmin; margin:-13vmin 0 0 -13vmin; border-radius:50%;
        border:2px solid rgba(255,255,255,.35); background:rgba(0,0,0,.18); pointer-events:none; display:none; }
      #touch .knob { position:absolute; left:50%; top:50%; width:11vmin; height:11vmin; margin:-5.5vmin 0 0 -5.5vmin; border-radius:50%;
        background:rgba(255,255,255,.45); }
      #touch button { position:absolute; display:flex; align-items:center; justify-content:center; text-align:center; padding:0 0.5vmin;
        border-radius:50%; border:1.5px solid rgba(255,255,255,.28); background:rgba(10,12,16,.20); color:#fff;
        font:600 1.8vmin/1.15 system-ui, sans-serif; text-shadow:0 1px 2px rgba(0,0,0,.9); touch-action:none;
        backdrop-filter:blur(2px); -webkit-backdrop-filter:blur(2px); letter-spacing:-0.2px; }
      #touch button.on { background:rgba(255,255,255,.3) !important; transform:scale(0.96); }

      /* Transparent Top Bar */
      #touch-top-bar { position:absolute; top:2vmin; left:50%; transform:translateX(-50%); display:flex; align-items:center;
        gap:1.2vmin; z-index:5; pointer-events:none; }
      #touch-top-bar button { position:static; width:auto; min-width:8vmin; height:5.8vmin; padding:0 2vmin; border-radius:12px;
        font:600 1.8vmin/1 system-ui, sans-serif; background:rgba(10,12,16,.20); border:1.5px solid rgba(255,255,255,.28);
        white-space:nowrap; pointer-events:auto; }
      #touch-top-bar button.dpad-toggle { min-width:6vmin; letter-spacing:1px; font-size:2vmin; }
      #touch-top-bar button.dpad-toggle.active { background:rgba(255,255,255,.3); border-color:rgba(255,255,255,.5); }

      /* Transparent D-Pad Container */
      #touch-dpad { position:absolute; left:3vmin; top:11vmin; width:27vmin; height:27vmin; display:none;
        z-index:5; pointer-events:none; }
      #touch.show-dpad #touch-dpad { display:block; }
      #touch-dpad button { width:8vmin; height:8vmin; border-radius:12px; font:700 2.8vmin/1 system-ui, sans-serif;
        background:rgba(10,12,16,.20); border:1.5px solid rgba(255,255,255,.28); pointer-events:auto; }

      /* State overrides */
      #touch.in-menu .gameplay-only { display:none !important; }
      #touch.in-menu #touch-dpad { display:block !important; }
      #touch.in-cutscene #touch-top-bar,
      #touch.in-cutscene #touch-dpad,
      #touch.in-cutscene .stick,
      #touch.in-cutscene button:not(.cutscene-skip) { display:none !important; }
      #touch.in-cutscene .zone { pointer-events:none !important; }
      #touch.in-cutscene button.cutscene-skip { border-color:rgba(255,255,255,.6) !important; background:rgba(10,12,16,.35) !important; font-weight:700 !important; }`;
    document.head.append(css);
    const el = document.createElement('div'); el.id = 'touch'; el.className = 'in-menu';
    el.innerHTML = `<div class="zone" data-stick="0" style="left:0;width:45%"></div><div class="zone" data-stick="1" style="left:45%;width:55%"></div>
      <div class="stick" id="stick0"><div class="knob"></div></div>`;

    let dpadVisible = false, dpadToggleBtn = null;
    const toggleDpad = () => {
      dpadVisible = !dpadVisible;
      el.classList.toggle('show-dpad', dpadVisible);
      dpadToggleBtn?.classList.toggle('active', dpadVisible);
    };

    // [button, label, right, bottom, size, extraCls] in vmin; the cross of the PS2 pad on the right, the rest around it
    const BUTTONS = [
      [B.SPRINT, 'Sprint', 14, 3, 13, 'cutscene-skip'],
      [B.FIRE, 'Fire', 3, 14, 13, 'gameplay-only'],
      [B.JUMP, 'Jump', 25, 14, 13, 'gameplay-only'],
      [B.ENTER, 'Vehicle', 14, 25, 13],
      [B.AIM, 'Aim', 2, 31, 10, 'gameplay-only'],
      [B.L1, 'Action', 29, 31, 10, 'gameplay-only'],
      [B.L3, 'Crouch', 39, 4, 10, 'gameplay-only'],
    ];
    const SMALL = [ // top bar buttons: [button | key | action, label, extraCls]
      [B.L2, '◀ Weapon', 'gameplay-only'],
      [B.R2, 'Weapon ▶', 'gameplay-only'],
      [B.CAMERA, 'View', 'gameplay-only'],
      ['Escape', 'Menu', ''],
      [onCheats || onOptions, 'Cheats', ''],
      [toggleDpad, '•••', 'gameplay-only dpad-toggle'],
    ];
    const MIN_TAP_MS = 120; // Guarantees game engine (25-60 fps) registers quick taps reliably
    const press = (b, down, btn) => { btn.classList.toggle('on', down); if (typeof b === 'number') touchState.buttons[b] = down; else if (down) typeof b === 'function' ? b() : tapKey(b); };
    const addButton = (b, label, style, cls = '', parent = el) => {
      const btn = document.createElement('button'); btn.type = 'button'; btn.tabIndex = -1; btn.innerHTML = label; btn.className = cls; Object.assign(btn.style, style);
      if (typeof b === 'number') buttonMap.set(b, btn);
      let pressTime = 0, releaseTimer = null;
      btn.addEventListener('pointerdown', e => {
        e.preventDefault(); e.stopPropagation(); btn.setPointerCapture?.(e.pointerId); onTouch();
        if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = null; }
        pressTime = performance.now();
        press(b, true, btn);
      });
      const onRelease = () => {
        if (!btn.classList.contains('on')) return;
        const elapsed = performance.now() - pressTime;
        if (typeof b === 'number' && elapsed < MIN_TAP_MS) {
          if (!releaseTimer) {
            releaseTimer = setTimeout(() => {
              releaseTimer = null;
              press(b, false, btn);
            }, MIN_TAP_MS - elapsed);
          }
        } else {
          press(b, false, btn);
        }
      };
      for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) btn.addEventListener(t, onRelease);
      btn.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); });
      parent.append(btn);
      return btn;
    };
    for (const [b, label, r, bt, s, extraCls = ''] of BUTTONS) addButton(b, label, {right:`${r}vmin`, bottom:`${bt}vmin`, width:`${s}vmin`, height:`${s}vmin`}, extraCls);

    // Top bar
    const topBar = document.createElement('div'); topBar.id = 'touch-top-bar';
    el.append(topBar);
    for (const [b, label, extraCls = ''] of SMALL) {
      const btn = addButton(b, label, {}, extraCls, topBar);
      if (b === toggleDpad) dpadToggleBtn = btn;
    }

    // D-Pad
    const dpadBox = document.createElement('div'); dpadBox.id = 'touch-dpad';
    el.append(dpadBox);
    const DPAD = [
      [B.UP, '▲', {left:'9.5vmin', top:'1.5vmin'}],
      [B.DOWN, '▼', {left:'9.5vmin', bottom:'1.5vmin'}],
      [B.LEFT, '◀', {left:'1.5vmin', top:'9.5vmin'}],
      [B.RIGHT, '▶', {right:'1.5vmin', top:'9.5vmin'}],
    ];
    for (const [b, label, pos] of DPAD) addButton(b, label, {position:'absolute', width:'8vmin', height:'8vmin', ...pos}, 'dpad-btn', dpadBox);

    // the camera: the finger's movement on the right part, as mouse movement
    {
      const zone = el.querySelector('.zone[data-stick="1"]');
      let id = null, x = 0, y = 0;
      zone.addEventListener('pointerdown', e => {
        if (id !== null) return;
        e.preventDefault(); onTouch(); id = e.pointerId; zone.setPointerCapture?.(id); x = e.clientX; y = e.clientY;
      });
      zone.addEventListener('pointermove', e => {
        if (e.pointerId !== id) return;
        look((e.clientX - x) * TOUCH_LOOK, (e.clientY - y) * TOUCH_LOOK); x = e.clientX; y = e.clientY;
      });
      for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) zone.addEventListener(t, e => { if (e.pointerId === id) id = null; });
    }
    // the movement stick: where the finger lands is the centre; the radius is 11 vmin
    for (const zone of el.querySelectorAll('.zone[data-stick="0"]')) {
      const k = +zone.dataset.stick, ring = el.querySelector(`#stick${k}`), knob = ring.firstElementChild;
      let id = null, cx = 0, cy = 0;
      const radius = () => Math.min(innerWidth, innerHeight) * 0.11;
      const move = e => {
        const r = radius(); let dx = (e.clientX - cx) / r, dy = (e.clientY - cy) / r; const m = Math.hypot(dx, dy);
        if (m > 1) { dx /= m; dy /= m; }
        touchState.axes[k * 2] = dx; touchState.axes[k * 2 + 1] = dy;
        knob.style.transform = `translate(${dx * r}px, ${dy * r}px)`;
      };
      zone.addEventListener('pointerdown', e => {
        if (id !== null) return;
        e.preventDefault(); onTouch(); id = e.pointerId; zone.setPointerCapture?.(id);
        const box = el.getBoundingClientRect(); cx = e.clientX; cy = e.clientY;
        ring.style.left = `${cx - box.left}px`; ring.style.top = `${cy - box.top}px`; ring.style.display = 'block';
        touchState.sticks[k] = true; move(e);
      });
      zone.addEventListener('pointermove', e => { if (e.pointerId === id) move(e); });
      const end = e => {
        if (e.pointerId !== id) return;
        id = null; ring.style.display = 'none'; knob.style.transform = '';
        touchState.sticks[k] = false; touchState.axes[k * 2] = touchState.axes[k * 2 + 1] = 0;
      };
      for (const t of ['pointerup', 'pointercancel', 'lostpointercapture']) zone.addEventListener(t, end);
    }
    el.addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); }, {capture:true});
    stage.append(el);
    return el;
  }
  return {touch:!!layer, stop() { cancelAnimationFrame(frame); layer?.remove(); }};
}
