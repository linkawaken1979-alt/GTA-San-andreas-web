// Read-only diagnostics for this EXE. Player/vehicle and position layouts are verified by the original
// FindPlayerPed (0x56e210), FindPlayerVehicle (0x56e0d0) and FindPlayerCoors (0x56e250).
export function readGameState(proc) {
  if (!proc) return null;
  const {mem, read32} = proc, valid = (p, n) => p >= 0x400000 && p + n <= mem.u8.length;
  // main loop (0x748710): state 9 is gameplay; with FrontEndMenuManager's frame limiter (0xba6794) set it
  // only runs a frame once 1000 / RsGlobal.frameLimit (0xc1704c) ms have passed
  const loop = {state:read32(0xc8d4c0), frameLimiter:mem.u8[0xba6794], frameLimit:read32(0xc1704c)};
  const slot = mem.u8[0xb7cd74], player = read32(0xb7cd98 + slot * 0x190);
  if (!valid(player, 0x590)) return {player:0, vehicle:0, position:null, loop};
  let vehicle = read32(player + 0x46c) & 0x100 ? read32(player + 0x58c) : 0;
  if (!valid(vehicle, 0x40)) vehicle = 0;
  const entity = vehicle || player, matrix = read32(entity + 0x14), at = valid(matrix, 0x40) ? matrix + 0x30 : entity + 4;
  const view = new DataView(mem.u8.buffer, mem.u8.byteOffset);
  const position = [0, 4, 8].map(o => view.getFloat32(at + o, true));
  // CPool<CVehicle>: GetAt (0x4048e0 -> 0x40210a) uses a 0xa18-byte slot and a byte allocation map.
  const nearbyVehicles = [], pool = read32(0xb74494);
  if (valid(pool, 12)) {
    const objects = read32(pool), flags = read32(pool + 4), count = read32(pool + 8);
    if (count <= 1000 && valid(objects, count * 0xa18) && valid(flags, count)) for (let i = 0; i < count; i++) {
      if (mem.u8[flags + i] & 0x80) continue;
      const ptr = objects + i * 0xa18, mat = read32(ptr + 0x14), p = valid(mat, 0x40) ? mat + 0x30 : ptr + 4;
      const pos = [0, 4, 8].map(o => view.getFloat32(p + o, true)), distance = Math.hypot(...pos.map((v, k) => v - position[k]));
      // up: the matrix up vector (roll/pitch), speed in m/s
      if (distance < 40) nearbyVehicles.push({ptr, model:view.getUint16(ptr + 0x22, true), position:pos, distance,
        up:valid(mat, 0x40) ? [0, 4, 8].map(o => view.getFloat32(mat + 0x20 + o, true)) : null, speed:Math.hypot(...[0, 4, 8].map(o => view.getFloat32(ptr + 0x44 + o, true))) * 50});
    }
  }
  nearbyVehicles.sort((a, b) => a.distance - b.distance);
  // CPhysical::m_vecMoveSpeed (+0x44) is in world units per 1/50 s, independent of the frame rate
  const moveSpeed = [0, 4, 8].map(o => view.getFloat32(entity + 0x44 + o, true));
  // CClock (0x52cf10) and CWeather::Update (0x72b850): the weather type moves on when the interpolation
  // value (minutes + seconds of the hour) drops below the stored one, i.e. at each new game hour
  const pad2 = n => String(n).padStart(2, '0'), i16 = a => view.getInt16(a, true);
  const weather = {clock:`${pad2(mem.u8[0xb70153])}:${pad2(mem.u8[0xb70152])}:${pad2(view.getUint16(0xb70150, true))}`,
    old:i16(0xc81320), new:i16(0xc8131c), forced:i16(0xc81318), interpolation:view.getFloat32(0xc8130c, true),
    inList:read32(0xc81310), fcw:proc.debugState?.().fcw};
  // TheCamera (0xb6f028): its matrix (+0x14) forward vector, and MousePointerStateHelper's invert flags (0xba6744 x, 0xba6745 y)
  const cam = read32(0xb6f03c), camera = {forward:valid(cam, 0x40) ? [0, 4, 8].map(o => view.getFloat32(cam + 0x10 + o, true)) : null, invertX:mem.u8[0xba6744], invertY:mem.u8[0xba6745]};
  return {loop, weather, camera, player, vehicle, vehicleModel:vehicle ? view.getUint16(vehicle + 0x22, true) : null,
    speedKmh:Math.hypot(...moveSpeed) * 50 * 3.6, timeMs:read32(0xb7cb84),
    position, forward:valid(matrix, 0x40) ? [0, 4].map(o => view.getFloat32(matrix + 0x10 + o, true)) : null,
    nearbyVehicles:nearbyVehicles.slice(0, 8),
    cheatInput:mem.readCString(0x969110, 30), hasCheated:!!mem.u8[0x96918c]};
}
