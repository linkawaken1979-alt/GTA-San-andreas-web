// Permanent cache of the game's files in this browser (Origin Private File System), for code running in a Web
// Worker: the game reads its files synchronously (src/http-files.js), and OPFS sync access handles are the
// synchronous file API workers have. Blocks come from the server once and stay on this computer's disk.
//
// Layout of the "sa-cache" directory (one writer at a time: OPFS locks each file to the worker that opened it):
//   blocks.bin  the blocks, appended in the order they arrived (slot * blockSize; the last block of a file is shorter)
//   index.bin   16 bytes per stored block: file id, block number, slot, length (appended after the block)
//   files.json  {format, blockSize, nextId, files:{key:{id, size, mtime}}}: key is the lower-case game path; a
//               file whose size or date changed on the server gets a new id (its old blocks are no longer read)
// Disk use grows with what is read (or downloaded ahead); nothing is evicted, the launcher can clear it all.
export const CACHE_DIR = 'sa-cache', BLOCK_SIZE = 1 << 17;
const FORMAT = 1, ENTRY = 16;
// orphaned blocks (files that changed on the server) beyond this share of the cache: start over
const MAX_WASTE = 0.25;

const keyOf = path => path.replace(/\//g, '\\').split('\\').filter(Boolean).join('\\').toLowerCase();

// null when there is no OPFS, or another tab holds the cache (its files are locked): the game then reads
// from the network only.
export async function openFileCache({blockSize = BLOCK_SIZE, dir = CACHE_DIR} = {}) {
  let root;
  try { root = await (await navigator.storage.getDirectory()).getDirectoryHandle(dir, {create:true}); }
  catch (e) { return {cache:null, why:`browser storage unavailable (${e.name})`}; }
  const handles = [];
  const open = async name => { const h = await (await root.getFileHandle(name, {create:true})).createSyncAccessHandle(); handles.push(h); return h; };
  let blocks, index, meta;
  try { [blocks, index, meta] = [await open('blocks.bin'), await open('index.bin'), await open('files.json')]; }
  catch (e) {
    for (const h of handles) h.close();
    return {cache:null, why:e.name === 'NoModificationAllowedError' ? 'the game is open in another tab' : `cache unavailable (${e.name})`};
  }
  const readJson = h => { const n = h.getSize(); if (!n) return null; const b = new Uint8Array(n); h.read(b, {at:0}); try { return JSON.parse(new TextDecoder().decode(b)); } catch { return null; } };
  let info = readJson(meta);
  const entries = new Map(); // `${id}:${block}` -> {slot, length}
  let slots = 0, dirtyAt = 0, broken = !info || info.format !== FORMAT || info.blockSize !== blockSize;
  if (!broken) {
    const n = Math.floor(index.getSize() / ENTRY), raw = new Uint8Array(n * ENTRY), blocksSize = blocks.getSize();
    index.read(raw, {at:0});
    const v = new DataView(raw.buffer), live = new Set(Object.values(info.files).map(f => f.id));
    let orphans = 0;
    for (let i = 0; i < n; i++) {
      const id = v.getUint32(i * ENTRY, true), block = v.getUint32(i * ENTRY + 4, true), slot = v.getUint32(i * ENTRY + 8, true), length = v.getUint32(i * ENTRY + 12, true);
      slots = Math.max(slots, slot + 1);
      // an entry whose block did not reach the disk (the tab closed between the two writes) is skipped
      if (slot * blockSize + length > blocksSize || length > blockSize) continue;
      if (live.has(id)) entries.set(`${id}:${block}`, {slot, length}); else orphans++;
    }
    if (n && orphans / n > MAX_WASTE) broken = true;
    if (index.getSize() !== n * ENTRY) index.truncate(n * ENTRY);
  }
  if (broken) {
    blocks.truncate(0); index.truncate(0); entries.clear(); slots = 0;
    info = {format:FORMAT, blockSize, nextId:1, files:{}};
    writeInfo();
  }
  function writeInfo() {
    const b = new TextEncoder().encode(JSON.stringify(info));
    meta.truncate(0); meta.write(b, {at:0}); meta.flush();
  }
  // the id of a file at this size and date (a new one when it changed on the server)
  let batching = false, changed = false;
  function fileId(path, size, mtime) {
    const key = keyOf(path), f = info.files[key];
    if (f && f.size === size && f.mtime === mtime) return f.id;
    info.files[key] = {id:info.nextId++, size, mtime};
    if (batching) changed = true; else writeInfo();
    return info.files[key].id;
  }
  // ids of many files with one write of files.json
  function fileIds(list) {
    batching = true;
    try { return list.map(f => fileId(f.path, f.size, f.mtime)); }
    finally { batching = false; if (changed) { changed = false; writeInfo(); } }
  }
  const entry = new DataView(new ArrayBuffer(ENTRY));
  let writable = true, unflushed = 0;
  const stats = {diskHits:0, stored:0, why:null};
  const cache = {
    blockSize, stats,
    fileId, fileIds,
    has(id, block) { return entries.has(`${id}:${block}`); },
    get(id, block) {
      const e = entries.get(`${id}:${block}`); if (!e) return null;
      const b = new Uint8Array(e.length);
      if (blocks.read(b, {at:e.slot * blockSize}) !== e.length) { entries.delete(`${id}:${block}`); return null; }
      stats.diskHits++;
      return b;
    },
    put(id, block, bytes) {
      if (!writable || entries.has(`${id}:${block}`) || !bytes.length || bytes.length > blockSize) return;
      const slot = slots;
      try {
        blocks.write(bytes, {at:slot * blockSize});
        entry.setUint32(0, id, true); entry.setUint32(4, block, true); entry.setUint32(8, slot, true); entry.setUint32(12, bytes.length, true);
        index.write(entry, {at:index.getSize()});
      } catch (e) {
        // disk full or over the browser's quota: keep reading from the network
        writable = false; stats.why = e.name === 'QuotaExceededError' ? 'out of storage: cache stopped growing' : `write failed (${e.name})`;
        return;
      }
      slots++; stats.stored++;
      entries.set(`${id}:${block}`, {slot, length:bytes.length});
      if (++unflushed >= 64) cache.flush();
    },
    flush() { if (!unflushed) return; unflushed = 0; try { blocks.flush(); index.flush(); } catch { /* closed */ } },
    // blocks stored for each file key, and the bytes (for the progress of the download ahead)
    usage() {
      const byId = new Map(); let bytes = 0;
      for (const [k, e] of entries) { const id = +k.slice(0, k.indexOf(':')); byId.set(id, (byId.get(id) ?? 0) + e.length); bytes += e.length; }
      return {bytes, blocks:entries.size, byFile:Object.fromEntries(Object.entries(info.files).map(([key, f]) => [key, byId.get(f.id) ?? 0]))};
    },
    close() { cache.flush(); for (const h of handles) try { h.close(); } catch { /* already */ } handles.length = 0; writable = false; },
  };
  return {cache};
}

export async function clearFileCache(dir = CACHE_DIR) {
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(dir, {recursive:true}).catch(e => { if (e.name !== 'NotFoundError') throw e; });
}

// ---- where a byte range of a game file comes from: a static copy of the game folder read with Range requests
// (manifest.filesUrl: recomp/serve.mjs /game/, or a CDN / static host), or the server's /files/read API
export function fileRequest({filesUrl = null, api = '/files'} = {}) {
  if (filesUrl) return (path, offset, length) => ({url:filesUrl + path.split('\\').map(encodeURIComponent).join('/'), headers:{Range:`bytes=${offset}-${offset + length - 1}`}});
  return (path, offset, length) => ({url:`${api}/read?p=${encodeURIComponent(path)}&o=${offset}&n=${length}`, headers:{}});
}
// manifest.filesUrl if it really answers byte ranges (a host that sends whole files instead would make every
// read download hundreds of MB), else null: the API is used
export async function probeFilesUrl(manifest) {
  const f = manifest?.filesUrl && manifest.files.find(([, size]) => size > 64); if (!f) return null;
  const {url, headers} = fileRequest({filesUrl:manifest.filesUrl})(f[0], 16, 16);
  try {
    const res = await fetch(url, {headers, cache:'no-store'}), b = await res.arrayBuffer();
    return res.status === 206 && b.byteLength === 16 ? manifest.filesUrl : null;
  } catch { return null; }
}

// ---- the server's list of game files (recomp/serve.mjs /files/manifest)
// What the download ahead fetches first: what every game reads (data, text, small models), then the world
// (gta3.img…), sound effects, the radio, and last what only the story's cutscenes and the intro use.
const RANK = [
  [/^(models\\(gta3|gta_int|player)\.img)$/, 1], [/^audio\\sfx\\/, 2], [/^audio\\streams\\/, 3],
  [/^(anim\\cuts\.img|models\\cutscene\.img|movies\\)/, 4], [/./, 0],
];
export const rankOf = key => RANK.find(([re]) => re.test(key))[1];
const SKIP = /\.(dll|exe|orig)$/; // never read by the game in the browser (the EXE comes apart, /exe)
export function downloadList(manifest) {
  const rank = rankOf;
  return manifest.files.map(([path, size, mtime]) => ({path, key:keyOf(path), size, mtime}))
    .filter(f => f.size && !SKIP.test(f.key))
    .sort((a, b) => rank(a.key) - rank(b.key) || a.size - b.size);
}

// Download ahead: every block of the list not yet stored, a few requests at a time, from an async context
// (the launcher's worker, or the game worker between frames). chunk = blocks per request.
export function startDownload({cache, manifest, request = fileRequest(), chunk = 16, parallel = 2, onProgress = () => {}}) {
  const list = downloadList(manifest), bs = cache.blockSize;
  const total = list.reduce((s, f) => s + f.size, 0);
  let stopped = false, done = 0, error = null;
  const ids = cache.fileIds(list), usage = cache.usage();
  list.forEach((f, i) => { f.id = ids[i]; done += Math.min(f.size, usage.byFile[f.key] ?? 0); });
  // the work: runs of missing blocks, at most `chunk` long
  function* runs() {
    for (const f of list) {
      const n = Math.ceil(f.size / bs);
      for (let b = 0; b < n;) {
        if (cache.has(f.id, b)) { b++; continue; }
        let e = b; while (e < n && e - b < chunk && !cache.has(f.id, e)) e++;
        yield {f, first:b, count:e - b}; b = e;
      }
    }
  }
  const work = runs();
  const progress = () => onProgress({done, total, error, finished:false});
  async function worker() {
    for (let r = work.next(); !r.done && !stopped; r = work.next()) {
      const {f, first, count} = r.value, offset = first * bs, length = Math.min(count * bs, f.size - offset);
      let bytes = null;
      for (let attempt = 0; attempt < 4 && !stopped; attempt++) {
        try {
          const {url, headers} = request(f.path, offset, length);
          const res = await fetch(url, {headers, cache:'no-store'});
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          bytes = new Uint8Array(await res.arrayBuffer());
          if (res.status === 200 && offset) throw new Error('file server does not support byte ranges');
          if (bytes.length > length) bytes = bytes.subarray(0, length);
          break;
        } catch (e) { error = e.message; await new Promise(r => setTimeout(r, 1000 * 2 ** attempt)); }
      }
      if (stopped) return;
      if (!bytes) { stopped = true; return; }
      error = null;
      for (let i = 0; i < count; i++) {
        const part = bytes.subarray(i * bs, Math.min(bytes.length, (i + 1) * bs));
        if (part.length) { cache.put(f.id, first + i, part.slice()); done += part.length; }
      }
      if (cache.stats.why) { error = cache.stats.why; stopped = true; return; }
      progress();
    }
  }
  const finished = Promise.all(Array.from({length:parallel}, worker)).then(() => {
    cache.flush();
    const complete = !stopped && done >= total;
    onProgress({done, total, error, finished:true, complete});
    return complete;
  });
  return {total, get done() { return done; }, finished, stop() { stopped = true; return finished; }};
}

// The start's download: the blocks the game reads from launch until it can be played (recomp/web/startup-blocks.json,
// made by tools/startup-blocks.mjs), fetched before the game starts in a few big requests side by side, instead of
// hundreds of small ones one after another while it loads (each waiting a network round trip: 10 s over a phone's
// Wi-Fi, a minute over the internet). Only what this browser does not have yet. files.preload keeps each block.
export async function fetchStartup({plan, manifest, cache, files, request = fileRequest(), chunk = 16, parallel = 6, onProgress = () => {}}) {
  const known = new Map(manifest.files.map(([path, size, mtime]) => [keyOf(path), {path, size, mtime}]));
  const entries = Object.entries(plan?.files ?? {}).map(([path, runs]) => [known.get(keyOf(path)), runs]).filter(([f]) => f);
  const ids = cache.fileIds(entries.map(([f]) => f)), bs = cache.blockSize, jobs = [];
  entries.forEach(([f, runs], k) => {
    const id = ids[k], n = Math.ceil(f.size / bs);
    for (const [first, count] of runs) {
      const end = Math.min(first + count, n);
      for (let b = first; b < end;) {
        if (cache.has(id, b)) { b++; continue; }
        let e = b; while (e < end && e - b < chunk && !cache.has(id, e)) e++;
        jobs.push({f, first:b, count:e - b}); b = e;
      }
    }
  });
  const total = jobs.reduce((s, j) => s + Math.min(j.count * bs, j.f.size - j.first * bs), 0);
  let done = 0, next = 0;
  onProgress({done, total});
  async function worker() {
    while (next < jobs.length) {
      const {f, first, count} = jobs[next++], offset = first * bs, length = Math.min(count * bs, f.size - offset);
      try {
        const {url, headers} = request(f.path, offset, length);
        const res = await fetch(url, {headers, cache:'no-store'});
        if (!res.ok || (res.status === 200 && offset)) continue; // the game reads it itself
        const bytes = new Uint8Array(await res.arrayBuffer());
        for (let i = 0; i < count && i * bs < bytes.length; i++) files.preload(f.path, first + i, bytes.slice(i * bs, Math.min(bytes.length, (i + 1) * bs)));
      } catch { /* the game reads it itself */ }
      done += length; onProgress({done, total});
    }
  }
  await Promise.all(Array.from({length:parallel}, worker));
  cache.flush();
  return {total, jobs:jobs.length};
}
