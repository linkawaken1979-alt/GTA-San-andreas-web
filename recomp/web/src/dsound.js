// DirectSound 8. Buffers keep their PCM data in guest memory and their play cursors advance with
// the host clock, so the game's streaming/refill logic runs as on Windows. audio-mixer.js reads
// state.dsound.buffers for the browser's AudioWorklet output.
const IID = {
  unknown:'00000000-0000-0000-c000-000000000046',
  dsound:'279afa83-4981-11ce-a521-0020af0be560', dsound8:'c50a7e93-f395-4834-9ef6-7fa99de50966',
  buffer:'279afa85-4981-11ce-a521-0020af0be560', buffer8:'6825a449-7524-4d82-920f-50e36ab3ab1e',
  listener:'279afa84-4981-11ce-a521-0020af0be560', buffer3d:'279afa86-4981-11ce-a521-0020af0be560',
};
export const CLSID_DIRECTSOUND8 = '3901cc3f-84b5-4fa4-ba35-aa8172b8a09b', CLSID_DIRECTSOUND = '47d4d946-62e8-11cf-93bc-444553540000';
const DS_OK = 0, DSERR_INVALIDPARAM = 0x80070057, DSERR_UNINITIALIZED = 0x8878000a, DSERR_ALREADYINITIALIZED = 0x88780082,
  DSERR_INVALIDCALL = 0x88780032, DSERR_BADFORMAT = 0x88780064, DSERR_NODRIVER = 0x88780078, DSERR_CONTROLUNAVAIL = 0x8878001e;
const DSBCAPS = {PRIMARY:0x1, CTRL3D:0x10, CTRLFREQUENCY:0x20, CTRLPAN:0x40, CTRLVOLUME:0x80, CTRLFX:0x200};
const WRITE_LEAD_MS = 15;

export function installDSound({define, mem, state, com, heapAllocate}) {
  // stats: SetFrequency calls on playing buffers, and the silence they would leave with wall-clock cursors
  const ds = state.dsound = {cooperativeLevel:0, window:0, buffers:new Set(), primaryFormat:{tag:1, channels:2, rate:22050, bits:8}, stats:{frequencyChanges:0, wallClockGapMs:0}};
  const wall = () => (state.clock ?? (() => performance.now()))();
  // Play cursors follow ds.mixedUntil, the time up to which the mixer (audio-producer.js) has read the buffers,
  // when there is one. The game changes the frequency of moving 3D sounds every frame (Doppler); restarting the
  // cursor at the wall clock left the mixer a gap of silence each time (up to a frame): distorted NPC voices.
  const now = () => ds.mixedUntil ?? wall();
  const unimplemented = names => names.map(([n, p]) => [n, p, null]);
  const ready = self => (self.data.initialized ? 0 : DSERR_UNINITIALIZED);
  const readFormat = p => {
    const b = mem.readBytes(p, 16), v = new DataView(b.buffer, b.byteOffset, 16);
    return {tag:v.getUint16(0, true), channels:v.getUint16(2, true), rate:v.getUint32(4, true), avgBytes:v.getUint32(8, true), align:v.getUint16(12, true), bits:v.getUint16(14, true), raw:mem.readBytes(p, 18).slice()};
  };

  // ---- buffers --------------------------------------------------------------------------------
  const cursor = (d, at = now()) => { // play cursor in bytes, derived from the clock while playing
    if (!d.playing) return d.position;
    const bytes = Math.floor((Math.max(at, d.startedAt) - d.startedAt) / 1000 * d.format.rate * d.format.align * (d.frequency ? d.frequency / d.format.rate : 1));
    let pos = d.startPosition + bytes;
    if (pos >= d.size) { if (d.looping) pos %= d.size; else { d.playing = false; d.position = 0; return 0; } }
    return pos - (pos % d.format.align);
  };
  const needs = (d, flag) => (d.flags & flag ? 0 : DSERR_CONTROLUNAVAIL);
  com.defineInterface('IDirectSoundBuffer8', [
    ['GetCaps', 1, (self, p) => {
      if (mem.read32(p(0)) !== 20) return DSERR_INVALIDPARAM;
      const b = new Uint8Array(20), v = new DataView(b.buffer); v.setUint32(0, 20, true); v.setUint32(4, self.data.flags, true); v.setUint32(8, self.data.size, true);
      mem.writeBytes(p(0), b); return DS_OK;
    }],
    ['GetCurrentPosition', 2, (self, p) => {
      const d = self.data, play = d.primary ? 0 : cursor(d), lead = Math.floor(WRITE_LEAD_MS / 1000 * d.format.rate) * d.format.align;
      if (p(0)) mem.write32(p(0), play); if (p(1)) mem.write32(p(1), d.playing ? (play + lead) % Math.max(d.size, 1) : play); return DS_OK;
    }],
    ['GetFormat', 3, (self, p) => {
      const raw = self.data.format.raw ?? new Uint8Array(18); if (p(2)) mem.write32(p(2), 18);
      if (p(0)) { if (p(1) < 18) return DSERR_INVALIDPARAM; mem.writeBytes(p(0), raw); } return DS_OK;
    }],
    ['GetVolume', 1, (self, p) => { mem.write32(p(0), self.data.volume >>> 0); return needs(self.data, DSBCAPS.CTRLVOLUME); }],
    ['GetPan', 1, (self, p) => { mem.write32(p(0), self.data.pan >>> 0); return needs(self.data, DSBCAPS.CTRLPAN); }],
    ['GetFrequency', 1, (self, p) => { mem.write32(p(0), self.data.frequency || self.data.format.rate); return needs(self.data, DSBCAPS.CTRLFREQUENCY); }],
    ['GetStatus', 1, (self, p) => { const d = self.data; cursor(d); mem.write32(p(0), (d.playing ? 1 : 0) | (d.playing && d.looping ? 4 : 0)); return DS_OK; }],
    ['Initialize', 2, () => DSERR_ALREADYINITIALIZED],
    ['Lock', 7, (self, p) => { // (offset, bytes, ppv1, pcb1, ppv2, pcb2, flags)
      const d = self.data; if (d.primary) return DSERR_INVALIDCALL;
      let offset = p(0), bytes = p(1);
      if (p(6) & 1) offset = (cursor(d) + Math.floor(WRITE_LEAD_MS / 1000 * d.format.rate) * d.format.align) % d.size; // FROMWRITECURSOR
      if (p(6) & 2) bytes = d.size; // ENTIREBUFFER
      if (offset >= d.size || bytes > d.size || bytes === 0) return DSERR_INVALIDPARAM;
      const first = Math.min(bytes, d.size - offset), second = bytes - first;
      mem.write32(p(2), d.base + offset); mem.write32(p(3), first);
      if (p(4)) mem.write32(p(4), second ? d.base : 0); if (p(5)) mem.write32(p(5), second);
      else if (second) return DSERR_INVALIDPARAM;
      d.locks = (d.locks ?? 0) + 1;
      return DS_OK;
    }],
    ['Play', 3, (self, p) => {
      const d = self.data; if (d.primary) { d.playing = true; return DS_OK; }
      if (!d.playing) { d.startPosition = d.position; d.startedAt = now(); }
      d.playing = true; d.looping = !!(p(2) & 1); return DS_OK;
    }],
    ['SetCurrentPosition', 1, (self, p) => { const d = self.data; if (p(0) >= d.size) return DSERR_INVALIDPARAM; d.position = d.startPosition = p(0); d.startedAt = now(); return DS_OK; }],
    ['SetFormat', 1, (self, p) => { if (!self.data.primary) return DSERR_INVALIDCALL; const f = readFormat(p(0)); if (f.tag !== 1) return DSERR_BADFORMAT; self.data.format = f; ds.primaryFormat = f; return DS_OK; }],
    ['SetVolume', 1, (self, p) => { const v = p(0) | 0; if (v > 0 || v < -10000) return DSERR_INVALIDPARAM; self.data.volume = v; return needs(self.data, DSBCAPS.CTRLVOLUME); }],
    ['SetPan', 1, (self, p) => { const v = p(0) | 0; if (v > 10000 || v < -10000) return DSERR_INVALIDPARAM; self.data.pan = v; return needs(self.data, DSBCAPS.CTRLPAN); }],
    ['SetFrequency', 1, (self, p) => {
      const d = self.data, f = p(0); if (f !== 0 && (f < 100 || f > 200000)) return DSERR_INVALIDPARAM;
      if (d.playing) {
        if (f !== d.frequency) { ds.stats.frequencyChanges++; if (ds.mixedUntil !== undefined) ds.stats.wallClockGapMs += Math.max(0, wall() - ds.mixedUntil); }
        d.startPosition = cursor(d); d.startedAt = now();
      }
      d.frequency = f; return needs(d, DSBCAPS.CTRLFREQUENCY);
    }],
    ['Stop', 0, self => { const d = self.data; d.position = cursor(d); d.playing = false; return DS_OK; }],
    ['Unlock', 4, self => { self.data.locks = Math.max(0, (self.data.locks ?? 0) - 1); return DS_OK; }],
    ['Restore', 0, () => DS_OK],
    ['SetFX', 3, (self, p) => {
      const d = self.data, count = p(0), desc = p(1), results = p(2);
      if (count ? !desc : desc || results) return DSERR_INVALIDPARAM;
      if (d.primary || !(d.flags & DSBCAPS.CTRLFX)) return DSERR_CONTROLUNAVAIL;
      if (d.playing || d.locks) return DSERR_INVALIDCALL;
      for (let i = 0; i < count; i++) {
        const at = desc + i * 32;
        if (mem.read32(at) !== 32 || (mem.read32(at + 4) & ~3) || mem.read32(at + 24) || mem.read32(at + 28)) return DSERR_INVALIDPARAM;
      }
      d.effects = [];
      if (!count) return DS_OK; // clearing the chain is supported
      // No DSP effect objects are registered yet. Report the normal DirectSound failure so
      // the original game can take its fallback (0x4f1b82), instead of stopping the runtime.
      // https://learn.microsoft.com/en-us/previous-versions/windows/desktop/ee418145(v=vs.85)
      if (results) for (let i = 0; i < count; i++) mem.write32(results + i * 4, 5 /* DSFXR_UNKNOWN */);
      return 0x80004002; // DSERR_NOINTERFACE
    }],
    ...unimplemented([['AcquireResources', 3], ['GetObjectInPath', 4]]),
  ]);
  // 3D interfaces: parameters are stored for the mixer; deferred settings apply at once.
  const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
  const toF = bits => { u32[0] = bits; return f32[0]; }, toBits = x => { f32[0] = x; return u32[0]; };
  const writeVec = (p, v) => { const b = new Uint8Array(12), d = new DataView(b.buffer); v.forEach((x, i) => d.setFloat32(i * 4, x, true)); mem.writeBytes(p, b); };
  const readVec = p => { const b = mem.readBytes(p, 12), d = new DataView(b.buffer, b.byteOffset, 12); return [0, 1, 2].map(i => d.getFloat32(i * 4, true)); };
  const L = self => (self.data.listener ??= {position:[0, 0, 0], velocity:[0, 0, 0], front:[0, 0, 1], top:[0, 1, 0], distance:1, rolloff:1, doppler:1});
  const B = self => (self.data.spatial ??= {position:[0, 0, 0], velocity:[0, 0, 0], inside:360, outside:360, cone:[0, 0, 1], outsideVolume:0, min:1, max:1e9, mode:0});
  const getF = (pick, key) => (self, p) => { u32[0] = toBits(pick(self)[key]); mem.write32(p(0), u32[0]); return DS_OK; };
  const setF = (pick, key) => (self, p) => { pick(self)[key] = toF(p(0)); return DS_OK; };
  const getV = (pick, key) => (self, p) => { writeVec(p(0), pick(self)[key]); return DS_OK; };
  const setV = (pick, key) => (self, p) => { pick(self)[key] = [toF(p(0)), toF(p(1)), toF(p(2))]; return DS_OK; };
  com.defineInterface('IDirectSound3DListener', [
    ['GetAllParameters', 1, (self, p) => {
      if (mem.read32(p(0)) !== 64) return DSERR_INVALIDPARAM; const l = L(self);
      writeVec(p(0) + 4, l.position); writeVec(p(0) + 16, l.velocity); writeVec(p(0) + 28, l.front); writeVec(p(0) + 40, l.top);
      mem.write32(p(0) + 52, toBits(l.distance)); mem.write32(p(0) + 56, toBits(l.rolloff)); mem.write32(p(0) + 60, toBits(l.doppler)); return DS_OK;
    }],
    ['GetDistanceFactor', 1, getF(L, 'distance')], ['GetDopplerFactor', 1, getF(L, 'doppler')],
    ['GetOrientation', 2, (self, p) => { writeVec(p(0), L(self).front); writeVec(p(1), L(self).top); return DS_OK; }],
    ['GetPosition', 1, getV(L, 'position')], ['GetRolloffFactor', 1, getF(L, 'rolloff')], ['GetVelocity', 1, getV(L, 'velocity')],
    ['SetAllParameters', 2, (self, p) => {
      if (mem.read32(p(0)) !== 64) return DSERR_INVALIDPARAM; const l = L(self);
      l.position = readVec(p(0) + 4); l.velocity = readVec(p(0) + 16); l.front = readVec(p(0) + 28); l.top = readVec(p(0) + 40);
      l.distance = toF(mem.read32(p(0) + 52)); l.rolloff = toF(mem.read32(p(0) + 56)); l.doppler = toF(mem.read32(p(0) + 60)); return DS_OK;
    }],
    ['SetDistanceFactor', 2, setF(L, 'distance')], ['SetDopplerFactor', 2, setF(L, 'doppler')],
    ['SetOrientation', 7, (self, p) => { const l = L(self); l.front = [p(0), p(1), p(2)].map(toF); l.top = [p(3), p(4), p(5)].map(toF); return DS_OK; }],
    ['SetPosition', 4, setV(L, 'position')], ['SetRolloffFactor', 2, setF(L, 'rolloff')], ['SetVelocity', 4, setV(L, 'velocity')],
    ['CommitDeferredSettings', 0, () => DS_OK],
  ]);
  com.defineInterface('IDirectSound3DBuffer', [
    ['GetAllParameters', 1, (self, p) => {
      if (mem.read32(p(0)) !== 64) return DSERR_INVALIDPARAM; const b = B(self);
      writeVec(p(0) + 4, b.position); writeVec(p(0) + 16, b.velocity); mem.write32(p(0) + 28, b.inside); mem.write32(p(0) + 32, b.outside);
      writeVec(p(0) + 36, b.cone); mem.write32(p(0) + 48, b.outsideVolume >>> 0); mem.write32(p(0) + 52, toBits(b.min)); mem.write32(p(0) + 56, toBits(b.max)); mem.write32(p(0) + 60, b.mode); return DS_OK;
    }],
    ['GetConeAngles', 2, (self, p) => { mem.write32(p(0), B(self).inside); mem.write32(p(1), B(self).outside); return DS_OK; }],
    ['GetConeOrientation', 1, getV(B, 'cone')], ['GetConeOutsideVolume', 1, (self, p) => { mem.write32(p(0), B(self).outsideVolume >>> 0); return DS_OK; }],
    ['GetMaxDistance', 1, getF(B, 'max')], ['GetMinDistance', 1, getF(B, 'min')], ['GetMode', 1, (self, p) => { mem.write32(p(0), B(self).mode); return DS_OK; }],
    ['GetPosition', 1, getV(B, 'position')], ['GetVelocity', 1, getV(B, 'velocity')],
    ['SetAllParameters', 2, (self, p) => {
      if (mem.read32(p(0)) !== 64) return DSERR_INVALIDPARAM; const b = B(self);
      b.position = readVec(p(0) + 4); b.velocity = readVec(p(0) + 16); b.inside = mem.read32(p(0) + 28); b.outside = mem.read32(p(0) + 32);
      b.cone = readVec(p(0) + 36); b.outsideVolume = mem.read32(p(0) + 48) | 0; b.min = toF(mem.read32(p(0) + 52)); b.max = toF(mem.read32(p(0) + 56)); b.mode = mem.read32(p(0) + 60); return DS_OK;
    }],
    ['SetConeAngles', 3, (self, p) => { if (p(0) > 360 || p(1) > 360 || p(0) > p(1)) return DSERR_INVALIDPARAM; B(self).inside = p(0); B(self).outside = p(1); return DS_OK; }],
    ['SetConeOrientation', 4, setV(B, 'cone')], ['SetConeOutsideVolume', 2, (self, p) => { B(self).outsideVolume = p(0) | 0; return DS_OK; }],
    ['SetMaxDistance', 2, setF(B, 'max')], ['SetMinDistance', 2, setF(B, 'min')],
    ['SetMode', 2, (self, p) => { if (p(0) > 2) return DSERR_INVALIDPARAM; B(self).mode = p(0); return DS_OK; }],
    ['SetPosition', 4, setV(B, 'position')], ['SetVelocity', 4, setV(B, 'velocity')],
  ]);
  const bufferIids = flags => {
    const m = new Map([[IID.unknown, 'IDirectSoundBuffer8'], [IID.buffer, 'IDirectSoundBuffer8'], [IID.buffer8, 'IDirectSoundBuffer8']]);
    if (flags & DSBCAPS.CTRL3D) m.set(flags & DSBCAPS.PRIMARY ? IID.listener : IID.buffer3d, flags & DSBCAPS.PRIMARY ? 'IDirectSound3DListener' : 'IDirectSound3DBuffer');
    return m;
  };

  // ---- device ---------------------------------------------------------------------------------
  com.defineInterface('IDirectSound8', [
    ['CreateSoundBuffer', 3, (self, p, ctl) => {
      if (!self.data.initialized) return DSERR_UNINITIALIZED;
      if (p(2)) return 0x80040110;
      const desc = p(0), size = mem.read32(desc); if (size !== 36 && size !== 20) return DSERR_INVALIDPARAM;
      const flags = mem.read32(desc + 4), bytes = mem.read32(desc + 8), fmt = mem.read32(desc + 16);
      let data;
      if (flags & DSBCAPS.PRIMARY) {
        if (bytes || fmt) return DSERR_INVALIDPARAM;
        data = {primary:true, flags, size:0, base:0, format:{...ds.primaryFormat, align:ds.primaryFormat.channels * ds.primaryFormat.bits / 8}, position:0};
      } else {
        if (!fmt || bytes < 4 || bytes > 0x0fffffff) return DSERR_INVALIDPARAM;
        const format = readFormat(fmt); if (format.tag !== 1 || !format.align) return DSERR_BADFORMAT;
        if ((flags & DSBCAPS.CTRL3D) && format.channels !== 1) return DSERR_INVALIDPARAM;
        const base = heapAllocate(bytes, 8); if (!base) return 0x8007000e;
        data = {primary:false, flags, size:bytes, base, format, position:0, startPosition:0, startedAt:0, playing:false, looping:false, volume:0, pan:0, frequency:0};
      }
      data.destroy = o => { ds.buffers.delete(o.data); if (o.data.base) state.heapFree(o.data.base); };
      const obj = com.create(ctl, 'IDirectSoundBuffer8', data, {iids:bufferIids(flags)});
      ds.buffers.add(data); mem.write32(p(1), obj.ptr); return DS_OK;
    }],
    ['GetCaps', 1, (self, p) => {
      if (!self.data.initialized) return DSERR_UNINITIALIZED;
      if (mem.read32(p(0)) !== 96) return DSERR_INVALIDPARAM; // DSCAPS
      const b = new Uint8Array(96), v = new DataView(b.buffer);
      v.setUint32(0, 96, true); v.setUint32(4, 0x1 | 0x2 | 0x4 | 0x8 | 0x10 | 0x100 | 0x200 | 0x400 | 0x800, true); // software mixing caps
      v.setUint32(8, 4000, true); v.setUint32(12, 96000, true);
      mem.writeBytes(p(0), b); return DS_OK;
    }],
    ['DuplicateSoundBuffer', 2, null],
    ['SetCooperativeLevel', 2, (self, p) => { if (!self.data.initialized) return DSERR_UNINITIALIZED; ds.window = p(0); ds.cooperativeLevel = p(1); return DS_OK; }],
    ['Compact', 0, self => ready(self)],
    ['GetSpeakerConfig', 1, (self, p) => { if (!self.data.initialized) return DSERR_UNINITIALIZED; mem.write32(p(0), 0x00000401 /* STEREO */); return DS_OK; }],
    ['SetSpeakerConfig', 1, self => ready(self)],
    ['Initialize', 1, (self, p) => {
      if (self.data.initialized) return DSERR_ALREADYINITIALIZED;
      if (p(0) && ![...mem.readBytes(p(0), 16)].every(b => b === 0)) return DSERR_NODRIVER; // only the default device exists
      self.data.initialized = true; return DS_OK;
    }],
    ['VerifyCertification', 1, (self, p) => { mem.write32(p(0), 1 /* DS_UNCERTIFIED: virtual driver */); return ready(self); }],
  ]);
  const dsIids = () => new Map([[IID.unknown, 'IDirectSound8'], [IID.dsound, 'IDirectSound8'], [IID.dsound8, 'IDirectSound8']]);
  const createDevice = (ctl, initialized) => com.create(ctl, 'IDirectSound8', {initialized}, {iids:dsIids()});

  define('dsound.dll', 'DirectSoundCreate8', 3, (arg, ctl) => {
    if (arg(2)) return 0x80040110;
    if (arg(0) && ![...mem.readBytes(arg(0), 16)].every(b => b === 0)) return DSERR_NODRIVER;
    mem.write32(arg(1), createDevice(ctl, true).ptr); return DS_OK;
  });
  define('dsound.dll', 'DirectSoundCreate', 3, (arg, ctl) => {
    if (arg(2)) return 0x80040110;
    if (arg(0) && ![...mem.readBytes(arg(0), 16)].every(b => b === 0)) return DSERR_NODRIVER;
    mem.write32(arg(1), createDevice(ctl, true).ptr); return DS_OK;
  });
  // COM activation (CoCreateInstance): the object starts uninitialised, as on Windows.
  (state.comClasses ??= new Map());
  for (const clsid of [CLSID_DIRECTSOUND8, CLSID_DIRECTSOUND]) state.comClasses.set(clsid, (ctl, iid) => {
    if (!dsIids().has(iid)) return {hr:0x80004002};
    return {hr:0, ptr:createDevice(ctl, false).ptr};
  });
  return ds;
}
