// PE32/i386 loader shared by Node and the browser. No x86 instructions are executed here.
// Format: https://learn.microsoft.com/en-us/windows/win32/debug/pe-format
const decoder = new TextDecoder('windows-1252');
export const hex = value => '0x' + value.toString(16);

export function parsePE(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  function check(offset, size) {
    if (!Number.isSafeInteger(offset) || offset < 0 || size < 0 || offset + size > bytes.length)
      throw new Error(`PE file range out of bounds: ${hex(offset)} + ${size}`);
  }
  const u16 = offset => { check(offset, 2); return view.getUint16(offset, true); };
  const u32 = offset => { check(offset, 4); return view.getUint32(offset, true); };
  check(0, 64);
  if (u16(0) !== 0x5a4d) throw new Error('Missing MZ signature');
  const peOffset = u32(0x3c);
  if (u32(peOffset) !== 0x4550) throw new Error('Missing PE signature');
  const machine = u16(peOffset + 4), sectionCount = u16(peOffset + 6);
  if (machine !== 0x14c) throw new Error(`Expected i386; found ${hex(machine)}`);
  if (!sectionCount || sectionCount > 96) throw new Error('Invalid section count');
  const optionalSize = u16(peOffset + 20), optional = peOffset + 24;
  check(optional, optionalSize);
  if (optionalSize < 96 || u16(optional) !== 0x10b) throw new Error('Expected PE32 optional header');
  const imageBase = u32(optional + 28), imageSize = u32(optional + 56), headerSize = u32(optional + 60);
  const entryRva = u32(optional + 16), entryVA = imageBase + entryRva;
  if (!imageSize || imageSize > 512 * 1024 * 1024 || imageBase + imageSize > 0x100000000) throw new Error('Image exceeds PE32 address space or size limit');
  if (!headerSize || headerSize > imageSize) throw new Error('Invalid image headers size');
  check(0, headerSize);
  if (entryRva >= imageSize) throw new Error('Entry point is outside the image');
  const sections = [];
  check(optional + optionalSize, sectionCount * 40);
  for (let i = 0; i < sectionCount; i++) {
    const offset = optional + optionalSize + i * 40;
    const name = decoder.decode(bytes.subarray(offset, offset + 8)).replace(/\0.*$/, '');
    const virtualSize = u32(offset + 8), rva = u32(offset + 12), rawSize = u32(offset + 16), rawOffset = u32(offset + 20);
    const extent = Math.max(virtualSize, rawSize), characteristics = u32(offset + 36);
    if (rva < headerSize || rva + extent > imageSize) throw new Error(`Invalid section range: ${name}`);
    if (sections.some(s => rva < s.rva + s.extent && s.rva < rva + extent)) throw new Error(`Overlapping section: ${name}`);
    if (rawSize) check(rawOffset, rawSize);
    sections.push({index:i, name, rva, va:imageBase + rva, virtualSize, rawOffset, rawSize, extent,
      readable:!!(characteristics & 0x40000000), writable:!!(characteristics & 0x80000000), executable:!!(characteristics & 0x20000000)});
  }
  const directoryCount = u32(optional + 92);
  if (directoryCount > Math.floor((optionalSize - 96) / 8)) throw new Error('Truncated data directories');
  const directories = Array.from({length:directoryCount}, (_, index) => ({index, rva:u32(optional + 96 + index * 8), size:u32(optional + 100 + index * 8)}));
  function fileOffset(rva, size = 1) {
    if (!Number.isSafeInteger(rva) || rva < 0) throw new Error('Invalid RVA');
    if (rva < headerSize && rva + size <= headerSize) return rva;
    const section = sections.find(s => rva >= s.rva && rva + size <= s.rva + s.rawSize);
    if (!section) throw new Error(`RVA has no file bytes: ${hex(rva)}`);
    return section.rawOffset + rva - section.rva;
  }
  const at32 = rva => u32(fileOffset(rva, 4));
  function stringAt(rva) {
    const start = fileOffset(rva);
    // Strings must terminate within their file-backed mapping.
    const section = sections.find(s => rva >= s.rva && rva < s.rva + s.rawSize);
    const limit = Math.min(section ? section.rawOffset + section.rawSize : headerSize, start + 4096);
    let end = start;
    while (end < limit && bytes[end] !== 0) end++;
    if (end === limit) throw new Error(`Unterminated PE string at ${hex(rva)}`);
    return decoder.decode(bytes.subarray(start, end));
  }
  const fromVA = va => { if (va < imageBase) throw new Error('VA below image base'); return va - imageBase; };
  function thunks(lookupRva, iatRva, delayed, convert) {
    const result = [];
    for (let i = 0; i < 65536; i++) {
      const value = at32(lookupRva + i * 4);
      if (!value) return result;
      const slotRva = iatRva + i * 4;
      if (slotRva < 0 || slotRva + 4 > imageSize) throw new Error('IAT slot outside image');
      result.push({name:value & 0x80000000 ? null : stringAt(convert(value) + 2),
        ordinal:value & 0x80000000 ? value & 0xffff : null, iatRva:slotRva, iatVA:imageBase + slotRva, delayed});
    }
    throw new Error('Import table has no terminator');
  }
  const imports = [];
  function importDirectory(index, delayed) {
    const directory = directories[index];
    if (!directory?.rva || !directory.size) return;
    const stride = delayed ? 32 : 20;
    for (let delta = 0; delta + stride <= directory.size; delta += stride) {
      const rva = directory.rva + delta;
      const words = Array.from({length:stride / 4}, (_, i) => at32(rva + i * 4));
      if (words.every(word => word === 0)) return;
      if (delayed && (words[0] & ~1)) throw new Error('Unknown delay import attributes');
      const convert = value => delayed && !(words[0] & 1) ? fromVA(value) : value;
      const nameRva = convert(words[delayed ? 1 : 3]);
      const iatRva = convert(words[delayed ? 3 : 4]);
      const lookup = convert(words[delayed ? 4 : 0] || words[delayed ? 3 : 4]);
      imports.push({dll:stringAt(nameRva), delayed, symbols:thunks(lookup, iatRva, delayed, convert)});
    }
    throw new Error('Import directory has no terminator');
  }
  importDirectory(1, false);
  importDirectory(13, true);
  const exports = [], exp = directories[0];
  if (exp?.rva && exp.size) {
    const base = at32(exp.rva + 16), count = at32(exp.rva + 20), names = at32(exp.rva + 24);
    if (count > 65536 || names > 65536) throw new Error('Export table exceeds limits');
    const addressTable = at32(exp.rva + 28), nameTable = at32(exp.rva + 32), ordinalTable = at32(exp.rva + 36);
    const named = new Map();
    for (let i = 0; i < names; i++) {
      const ordinalIndex = u16(fileOffset(ordinalTable + i * 2, 2));
      if (ordinalIndex >= count) throw new Error('Invalid export ordinal index');
      const aliases = named.get(ordinalIndex) ?? [];
      aliases.push(stringAt(at32(nameTable + i * 4))); named.set(ordinalIndex, aliases);
    }
    for (let i = 0; i < count; i++) {
      const rva = at32(addressTable + i * 4);
      if (rva) exports.push({ordinal:base + i, names:named.get(i) ?? [], rva,
        forwarder:rva >= exp.rva && rva < exp.rva + exp.size ? stringAt(rva) : null});
    }
  }
  // Base relocations (directory 5): only IMAGE_REL_BASED_HIGHLOW (3) occurs in PE32/i386 images.
  const relocations = [], rel = directories[5];
  if (rel?.rva && rel.size) {
    for (let off = 0; off + 8 <= rel.size;) {
      const page = at32(rel.rva + off), blockSize = at32(rel.rva + off + 4);
      if (blockSize < 8 || off + blockSize > rel.size) throw new Error('Invalid relocation block');
      for (let i = 8; i < blockSize; i += 2) {
        const entry = u16(fileOffset(rel.rva + off + i, 2)), type = entry >> 12;
        if (type === 3) relocations.push(page + (entry & 0xfff)); else if (type !== 0) throw new Error(`Unsupported relocation type ${type}`);
      }
      off += blockSize;
    }
  }
  const tls = directories[9];
  const entrySection = sections.find(s => entryRva >= s.rva && entryRva < s.rva + s.extent);
  if (!entrySection?.executable) throw new Error('Entry point is not in an executable section');
  return {bytes, machine, imageBase, imageSize, headerSize, entryRva, entryVA, sections, directories,
    imports, exports, relocations, tls:tls?.rva ? {rva:tls.rva, size:tls.size} : null, entrySection:entrySection.index, fileOffset};
}

export function mapPE(pe, memory) {
  if (pe.imageBase + pe.imageSize > 512 * 1024 * 1024) throw new Error('Preferred address exceeds initial runtime memory limit');
  const pages = Math.ceil((pe.imageBase + pe.imageSize) / 65536);
  memory ??= new WebAssembly.Memory({initial:pages, maximum:8192});
  if (memory.buffer.byteLength < pages * 65536) throw new Error('Insufficient WebAssembly memory');
  const bytes = new Uint8Array(memory.buffer);
  bytes.fill(0, pe.imageBase, pe.imageBase + pe.imageSize);
  bytes.set(pe.bytes.subarray(0, pe.headerSize), pe.imageBase);
  for (const section of pe.sections) {
    bytes.set(pe.bytes.subarray(section.rawOffset, section.rawOffset + section.rawSize), section.va);
  }
  return {pe, memory, state:'mapped-not-executed', entryVA:pe.entryVA};
}

// A future x86 runtime supplies real guest-call addresses. Missing APIs must stop loading,
// rather than silently patching a game API to return a dummy value.
export function bindImports(image, resolver, {includeDelayed = false} = {}) {
  const pending = [], missing = [];
  for (const group of image.pe.imports) {
    if (group.delayed && !includeDelayed) continue;
    for (const symbol of group.symbols) {
      const address = resolver(group.dll, symbol);
      if (!Number.isInteger(address) || address <= 0 || address > 0xffffffff) {
        missing.push(`${group.dll}!${symbol.name ?? '#' + symbol.ordinal}`);
      } else pending.push({symbol, address});
    }
  }
  if (missing.length) {
    const error = new Error(`${missing.length} unresolved imports; first: ${missing[0]}`);
    error.missing = missing; throw error;
  }
  const view = new DataView(image.memory.buffer);
  for (const {symbol, address} of pending) view.setUint32(symbol.iatVA, address, true);
  return pending.length;
}
