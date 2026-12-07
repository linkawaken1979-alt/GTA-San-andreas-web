// Frame pacing of this EXE (gta_sa.exe 1.0) adjusted by the browser host, which paces frames itself
// (recomp/web/game-worker.js, maxFps). Evidence from the decompiled code:
//
// 1. Frame limiter preference, the byte Options > Display Setup > Frame Limiter changes. WinMain's loop
//    (0x748710), state (0xc8d4c0) 9 = gameplay, runs a frame only if
//      (!FrontEndMenuManager.m_bPrefsFrameLimiter (0xba6794) && replay mode != 1 && !0x5071d0())
//      || elapsed > 1000 / RsGlobal.frameLimit (0xc1704c, set to 30 by 0x619600)
//    With it on, gameplay spins on QueryPerformanceCounter and settles at ~25 fps. gta_sa.set is read before
//    the loop starts, so it is turned off once, when the loop first reaches the front end (state >= 7);
//    the player can still turn it back on in the menu.
//
// 2. Idle() (0x53e920) starts every frame with
//      do t = CTimer::GetCurrentTimeInCycles() / CyclesPerMs; while (t - last (0xb72ca8) < 14);  last = t;
//    and CTimer::Update (0x561b10) then moves the time base GetCurrentTimeInCycles subtracts. So `t - last`
//    compares the current frame with the previous one, and every other frame is stretched by up to 14 ms
//    (measured: ~5 700 QueryPerformanceCounter calls in one frame). `last` is only read there: setting it
//    near 2^32 after each frame makes the unsigned difference >= 14 and the loop exits at once.
//
// 3. Mouse look: MousePointerStateHelper's byte 0xba6745 (Options > Controller Setup > Invert mouse) is 0
//    without gta_sa.set (SetDefaultPreferences 0x573c00), which pitches the camera down when the mouse moves
//    up (measured). On a first run (no saved settings) it starts at 1; the game then keeps it in gta_sa.set
//    (LoadSettings 0x57c8f0) like any menu change.
//
// 4. Opening logos: WinMain's state 0 (0x748aa8) shows the EAX and NVIDIA splash screens with timed fades (~10 s),
//    states 1-4 play movies\Logo.mpg and GTAtitles (0x747660) and wait for them or a key, state 5 starts loading
//    the front end. Until the game reaches 6 the state is kept at 5, unless `intro` is asked for. Also called from
//    API calls (game-worker.js), because the videos present no frames.
//
// 5. Screen: on a first run the video mode preference (FrontEndMenuManager 0xba6820, read by psSelectDevice
//    0x746190 before the loop starts; without it the game looks for 800x600) is set to 1280x720x32, RenderWare
//    mode 11 (src/directx.js MODES, 16-bit modes first), which recomp/patches.js lets through the aspect
//    filter, and the Widescreen option (0xba6793: CDraw::CalculateAspectRatio 0x6ff420 uses 16:9) is turned on.
import {BLINK_COUNTER} from './patches.js';

export const ADDR = {mainState:0xc8d4c0, frameLimiter:0xba6794, frameLimit:0xc1704c, idleLastFrameMs:0xb72ca8, mouseInvertY:0xba6745,
  videoMode:0xba6820, widescreen:0xba6793, rtShadowMan:0xc40350, antiAliasing:0xba6818,
  aspect16_9:0x862ce4, aspect4_3:0x85f09c, aspect5_4:0x8595f0,
  aspectRatio:0xc3efa4, aspectReciprocal:0x862ce8, radarWidth:0x866b78, ms_fFOV:0x8d5038};
export const FIRST_RUN_VIDEO_MODE = 21; // Mode 21: 1920x1080x32

export function createSettingsApplier(proc, {frameLimiter = false, idleWait = false, firstRun = false, intro = false, shadows = false, control = null} = {}) {
  let limiterApplied = frameLimiter; // nothing to do when the game's own limiter is wanted
  let firstRunApplied = !firstRun, introDone = intro;
  // also called on API calls until `startupDone` (the front end has loaded)
  function onFrame() {
    // Dynamic aspect ratio calculation matching the viewport window
    const sw = control ? (Atomics.load(control, 2) || 1280) : 1280;
    const sh = control ? (Atomics.load(control, 3) || 720) : 720;
    if (sw > 0 && sh > 0) {
      const aspect = sw / sh;
      const dv = proc.dv ??= new DataView(proc.mem.u8.buffer);
      dv.setFloat32(ADDR.aspect16_9, aspect, true);
      dv.setFloat32(ADDR.aspect4_3, aspect, true);
      dv.setFloat32(ADDR.aspect5_4, aspect, true);
      dv.setFloat32(ADDR.aspectRatio, aspect, true);
      dv.setFloat32(ADDR.aspectReciprocal, 1.0 / aspect, true);
      // Keep radar circle perfectly circular on any aspect ratio:
      dv.setFloat32(ADDR.radarWidth, 94.0 * (4.0 / 3.0) / aspect, true);
      proc.mem.u8[ADDR.widescreen] = 1;

      // Hor+ Field of View scaling: maintain full vertical height so CJ's full body / legs are never cropped
      const baseAspect = 4.0 / 3.0; // 4:3 base reference
      const baseFOV = 70.0;
      const vTan = Math.tan((baseFOV * 0.5) * Math.PI / 180.0) / baseAspect;
      const horFOV = 2.0 * Math.atan(vTan * aspect) * (180.0 / Math.PI);
      dv.setFloat32(ADDR.ms_fFOV, horFOV, true);
    }

    // Vehicle state detection for dynamic touch controls: 0 = on foot, 1 = car/boat, 2 = heli, 3 = plane, 4 = bmx, 5 = motorbike
    if (control && control.length > 4) {
      const slot = proc.mem.u8[0xb7cd74];
      const player = proc.read32(0xb7cd98 + slot * 0x190);
      let vehState = 0;
      if (player && (proc.read32(player + 0x46c) & 0x100)) {
        const vehicle = proc.read32(player + 0x58c);
        if (vehicle) {
          const sub = proc.read32(vehicle + 0x594);
          if (sub === 3 || sub === 7) vehState = 2; // Heli
          else if (sub === 4 || sub === 8) vehState = 3; // Plane / Jet
          else if (sub === 10) vehState = 4; // Bicycle
          else if (sub === 9 || sub === 2) vehState = 5; // Motorcycle / Quad
          else vehState = 1; // Automobile / Boat
        }
      }
      Atomics.store(control, 4, vehState);

      // Cutscene detection: CCutsceneMgr::ms_running (0xB5F851)
      const isCutscene = proc.mem.u8[0xb5f851] !== 0 ? 1 : 0;
      Atomics.store(control, 5, isCutscene);
    }

    // blinking HUD/radar/map: a frame counter at the original ~25 fps (see BLINK_COUNTER in recomp/patches.js)
    proc.write32(BLINK_COUNTER, Math.floor(performance.now() * 25 / 1000) >>> 0);
    if (!idleWait) proc.write32(ADDR.idleLastFrameMs, 0xfffffff0);
    if (!shadows) {
      // For smooth performance, all shadows are disabled by default
      proc.write32(ADDR.rtShadowMan, 0);
      proc.write32(ADDR.rtShadowMan + 4, 0);
      proc.write32(0xc403dc, 0); // CShadows::ShadowsStoredToBeRendered = 0
      proc.write32(0xc4b950, 0); // CShadows::m_nNumVertices = 0
      proc.write32(0xc4b954, 0); // CShadows::m_nNumIndices = 0
      for (let i = 0; i < 48; i++) proc.write32(0xc4a034 + i * 0x40, 0); // aStaticShadows clear
    }
    // Pedestrian shadows (Type 1) kept at 0 until go-ahead for development
    proc.write32(0x8d5240, 0); // MAX_DISTANCE_PED_SHADOWS = 0.0f
    proc.write32(0xc4b6b0, 0); // MAX_DISTANCE_PED_SHADOWS_SQR = 0.0f
    const state = proc.read32(ADDR.mainState);
    if (!introDone) { if (state >= 6) introDone = true; else if (state < 5) proc.write32(ADDR.mainState, 5); }
    if (!firstRunApplied && state < 6) proc.write32(ADDR.videoMode, FIRST_RUN_VIDEO_MODE); // the menu constructor clears it
    onFrame.startupDone = introDone && (limiterApplied && firstRunApplied || state >= 7);
    if ((limiterApplied && firstRunApplied) || state < 7) return;
    if (!limiterApplied) {
      proc.mem.u8[ADDR.frameLimiter] = 0;
      proc.write32(ADDR.frameLimit, 30);
    }
    if (!firstRunApplied) { proc.mem.u8[ADDR.mouseInvertY] = 1; proc.mem.u8[ADDR.widescreen] = 1; }
    limiterApplied = firstRunApplied = true;
  }
  onFrame.startupDone = false;
  return onFrame;
}
