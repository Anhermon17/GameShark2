// cdvd.js — CDVD HLE v13.2 por streaming seguro, sin cargar toda la ISO en RAM
const CDVD = (() => {
  let file = null;
  let sectorSize = 2048;
  let files = new Map();
  let cache = new Map();
  let bootPath = null;
  let logFn = console.log;
  const SECTOR = 2048;
  const log = (m) => logFn(m);

  function sectorOffset(lba) {
    if (sectorSize === 2048) return lba * 2048;
    if (sectorSize === 2352) return lba * 2352 + 24;
    throw new Error('Tamaño de sector no soportado: ' + sectorSize);
  }

  function totalSectors() {
    if (!file) return 0;
    return Math.floor(file.size / sectorSize);
  }

  async function readSectors(lba, count = 1) {
    if (!file) throw new Error('CDVD: no hay ISO cargada');
    const out = new Uint8Array(count * SECTOR);
    for (let i = 0; i < count; i++) {
      const off = sectorOffset(lba + i);
      if (off < 0 || off + SECTOR > file.size) {
        throw new Error('CDVD: lectura fuera de la ISO, LBA ' + (lba + i));
      }
      const buf = await file.slice(off, off + SECTOR).arrayBuffer();
      out.set(new Uint8Array(buf), i * SECTOR);
    }
    return out;
  }

  async function readSectorsSafe(lba, count = 1) {
    if (!file || lba < 0 || count <= 0) return null;
    const maxSectors = totalSectors();
    if (lba >= maxSectors) return null;
    const safeCount = Math.min(count, maxSectors - lba);
    const out = new Uint8Array(count * SECTOR);
    const data = await readSectors(lba, safeCount);
    out.set(data, 0);
    return out;
  }

  async function parseDir(lba, size, prefix = '') {
    const data = await readSectors(lba, Math.ceil(size / SECTOR));
    let pos = 0;
    while (pos < size) {
      const len = data[pos];
      if (len === 0) {
        pos = (Math.floor(pos / SECTOR) + 1) * SECTOR;
        if (pos >= size) break;
        continue;
      }
      const dv = new DataView(data.buffer, data.byteOffset + pos, len);
      const fileLba = dv.getUint32(2, true);
      const fileSize = dv.getUint32(10, true);
      const flags = data[pos + 25];
      const nameLen = data[pos + 32];
      let name = '';
      for (let i = 0; i < nameLen; i++) name += String.fromCharCode(data[pos + 33 + i]);
      if (name !== '\x00' && name !== '\x01') {
        const clean = name.replace(/;1$/i, '').toUpperCase();
        const full = prefix ? prefix + '/' + clean : clean;
        if (flags & 2) await parseDir(fileLba, fileSize, full);
        else files.set(full, { lba: fileLba, size: fileSize });
      }
      pos += len;
    }
  }

  function normalize(path) {
    return String(path)
      .replace(/^cdrom0:\\/i, '')
      .replace(/^cdrom0:/i, '')
      .replace(/\\/g, '/')
      .replace(/^\/+/, '')
      .replace(/;1$/i, '')
      .toUpperCase();
  }

  async function readFileAsync(path) {
    const key = normalize(path);
    if (cache.has(key)) return cache.get(key);
    const f = files.get(key);
    if (!f) return null;
    log('[CDVD] leyendo ' + key + ' (' + (f.size / 1024).toFixed(0) + ' KB) por pedazos...');
    const out = new Uint8Array(f.size);
    const CHUNK_SECTORS = 256;
    let doneSectors = 0;
    const total = Math.ceil(f.size / SECTOR);
    while (doneSectors < total) {
      const n = Math.min(CHUNK_SECTORS, total - doneSectors);
      const data = await readSectors(f.lba + doneSectors, n);
      const bytes = Math.min(data.length, f.size - doneSectors * SECTOR);
      out.set(data.subarray(0, bytes), doneSectors * SECTOR);
      doneSectors += n;
    }
    cache.set(key, out);
    return out;
  }

  function readFile(path) {
    const key = normalize(path);
    return cache.get(key) || null;
  }

  async function loadISO(f, logger) {
    if (logger) logFn = logger;
    file = f;
    files.clear();
    cache.clear();
    bootPath = null;

    let found = false;
    for (const ss of [2048, 2352]) {
      sectorSize = ss;
      try {
        const s16 = await readSectors(16, 1);
        const magic = String.fromCharCode(s16[1], s16[2], s16[3], s16[4], s16[5]);
        if (magic === 'CD001') { found = true; break; }
      } catch (e) {}
    }
    if (!found) throw new Error('No es una ISO9660 válida');

    const pvd = await readSectors(16, 1);
    const dv = new DataView(pvd.buffer, pvd.byteOffset, pvd.byteLength);
    const rootLba = dv.getUint32(156 + 2, true);
    const rootSize = dv.getUint32(156 + 10, true);
    await parseDir(rootLba, rootSize);

    log('[CDVD] ISO: ' + file.name + ' ' + (file.size / 1024 / 1024).toFixed(1) + ' MB, sector=' + sectorSize);
    log('[CDVD] Archivos: ' + [...files.keys()].slice(0, 30).join(', '));

    const cnf = await readFileAsync('SYSTEM.CNF');
    if (!cnf) throw new Error('La ISO no tiene SYSTEM.CNF');
    const text = new TextDecoder().decode(cnf);
    log('[CDVD] SYSTEM.CNF:\n' + text.trim());
    const m = text.match(/BOOT2\s*=\s*(\S+)/i);
    if (!m) throw new Error('SYSTEM.CNF sin BOOT2');
    bootPath = m[1].trim();
    log('[CDVD] BOOT2 = ' + bootPath);
    return { bootPath, files: [...files.keys()] };
  }

  async function loadBootELF(cpu) {
    if (!bootPath) throw new Error('CDVD: carga primero una ISO');
    const elf = await readFileAsync(bootPath);
    if (!elf) throw new Error('No se encontró el ejecutable: ' + bootPath);
    const entry = loadELF(cpu, elf.slice().buffer);
    log('[CDVD] ELF del juego cargado. Entry: 0x' + hex(entry));
    return entry;
  }

  async function preload(path) {
    return readFileAsync(path);
  }

  return {
    loadISO,
    loadBootELF,
    readFile,
    readSectors,
    readSectorsSafe,
    readFileAsync,
    preload,
    normalize,
    totalSectors,
    get bootPath() { return bootPath; },
    get files() { return files; },
    get loaded() { return !!file; },
  };
})();
