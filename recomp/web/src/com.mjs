// COM objects implemented by the host for the guest. An object is a guest pointer to a
// vtable pointer; every vtable slot is a gateway into a host handler (stdcall, `this` first).
// Slots with no implementation stop the run as `unsupported-api-variant` naming the method,
// so the exact D3D9/DirectInput surface the game needs is discovered, never guessed.
export const E_NOINTERFACE = 0x80004002, E_FAIL = 0x80004005, E_INVALIDARG = 0x80070057, E_NOTIMPL = 0x80004001;

export function installCom({define, mem, state, heapAllocate}) {
  const com = state.com = {objects:new Map(), vtables:new Map(), interfaces:new Map(), stats:{}}; // stats: per interface, objects created / destroyed (diagnosis)
  const guid = ptr => {
    const b = mem.readBytes(ptr, 16), h = i => b[i].toString(16).padStart(2, '0');
    return `${h(3)}${h(2)}${h(1)}${h(0)}-${h(5)}${h(4)}-${h(7)}${h(6)}-${h(8)}${h(9)}-${[10, 11, 12, 13, 14, 15].map(h).join('')}`;
  };
  com.guid = guid;

  /**
   * @param name     interface name, e.g. 'IDirectDraw7'
   * @param methods  [[methodName, paramCount, handler|null], ...] in vtable order, after IUnknown
   *                 handler(self, p, ctl): self = {ptr, data, iface}; p(i) = i-th parameter after `this`
   */
  function defineInterface(name, methods) {
    const all = [['QueryInterface', 2, queryInterface], ['AddRef', 0, self => ++self.refs], ['Release', 0, self => {
      if (self.refs > 0) self.refs--;
      // One COM object may expose several interfaces (siblings sharing `data`): it dies with the last reference.
      if (self.refs === 0 && [...self.siblings.values()].every(s => s.refs === 0) && !self.destroyed) {
        for (const s of self.siblings.values()) { s.destroyed = true; com.objects.delete(s.ptr); (com.stats[s.iface] ??= {c:0, d:0}).d++; }
        self.data.destroy?.(self);
      }
      return self.refs;
    }], ...methods];
    com.interfaces.set(name, all);
    all.forEach(([method, params, handler]) => define('com', `${name}.${method}`, 1 + params, (arg, ctl) => {
      const self = com.objects.get(arg(0));
      if (!self) { ctl.unsupported(`${name}.${method} called on an unknown object ${arg(0).toString(16)}`); return E_FAIL; }
      if (!handler) { ctl.unsupported(`${name}.${method} not implemented (${params} params)`); return E_FAIL; }
      return handler(self, i => arg(i + 1), ctl);
    }));
  }
  function queryInterface(self, p, ctl) {
    const id = guid(p(0)), target = self.iids.get(id);
    if (!target) { mem.write32(p(1), 0); return E_NOINTERFACE; }
    // A new sibling interface is born holding the caller's reference (create() starts at 1): counting one more here left it
    // at 2 for ever, the object never reached 0 and every sound the game played (a buffer plus its 3D interface, ~20 KB) stayed in the
    // heap: ~33 MB/min until HeapAlloc failed, ~45 minutes into the game.
    const existing = target === self.iface ? self : self.siblings.get(target);
    const obj = existing ?? create(ctl, target, self.data, {shareWith:self});
    if (existing) obj.refs++;
    mem.write32(p(1), obj.ptr); return 0;
  }

  /** Creates a COM object of `iface`. `iids` maps IID string -> interface name it answers to. */
  function create(ctl, iface, data = {}, {iids, shareWith} = {}) {
    const methods = com.interfaces.get(iface);
    if (!methods) throw new Error(`COM interface ${iface} is not defined`);
    let table = com.vtables.get(iface);
    if (!table) {
      table = heapAllocate(methods.length * 4);
      methods.forEach(([method], i) => mem.write32(table + i * 4, ctl.gateway('com', `${iface}.${method}`)));
      com.vtables.set(iface, table);
    }
    const ptr = heapAllocate(8); mem.write32(ptr, table);
    (com.stats[iface] ??= {c:0, d:0}).c++;
    const self = {ptr, iface, data, refs: 1, iids: iids ?? shareWith?.iids ?? new Map(), siblings: shareWith?.siblings ?? new Map()};
    self.siblings.set(iface, self);
    com.objects.set(ptr, self); return self;
  }
  com.defineInterface = defineInterface; com.create = create;
  return com;
}
