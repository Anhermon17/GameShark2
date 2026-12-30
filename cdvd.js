// cdvd.js — Lector ISO9660/UDF + precarga segura por pedazos para PS2
const CDVD = {
  file: null, size: 0, sectorSize: 2048, dataOffset: 0,
  files: new Map(), cache: new Map(), bootPath: '', loaded: false, log: null,

  normalize(p) {
    return String(p || '')
      .replace(/^[a-z0-9]+:/i, '')
      .replace(/\\/g, '/')
      .replace(/;.*$/, '')
      .replace(/^\/+/, '')
      .toUpperCase();
  },

  async readSlice(off, len) {
    const buf = await this.file.slice(off, off + len).arrayBuffer();
    return new Uint8Array(buf);
  },

  async readSector(lba) {
    const key = Number(lba);
    if (!Number.isInteger(key) || key < 0) return null;
    if (this.cache.has(key)) return this.cache.get(key);
    const off = key * this.sectorSize + this.dataOffset;
    if (off + 2048 > this.size) return null;
    // En BIN/CUE de 2352 bytes, dataOffset es el desplazamiento dentro de CADA
    // sector (16 para Mode 1, 24 para Mode 2 Form 1), no un prefijo del archivo.
    const data = await this.readSlice(off, 2048);
    if (data.byteLength !== 2048) return null;
    if (this.cache.size >= 512) {
      const first = this.cache.keys().next().value;
      this.cache.delete(first);
    }
    this.cache.set(key, data);
    return data;
  },

  async readSectorsSafe(lba, count) {
    const first = Number(lba), n = Number(count);
    if (!Number.isInteger(first) || first < 0 || !Number.isInteger(n) || n < 1 || n > 8192) return null;
    const out = new Uint8Array(n * 2048);
    let written = 0;
    for (let i = 0; i < n; i++) {
      const sec = await this.readSector(first + i);
      if (!sec) break;
      out.set(sec, written);
      written += 2048;
    }
    if (!written) return null;
    return written === out.length ? out : out.slice(0, written);
  },

  async detectFormat() {
    // 2048: ISO cocida. 2352: BIN crudo (Mode 1 o Mode 2 Form 1).
    const candidates = [
      { sectorSize: 2048, dataOffset: 0 },
      { sectorSize: 2352, dataOffset: 16 },
      { sectorSize: 2352, dataOffset: 24 },
    ];
    for (const candidate of candidates) {
      const pvdOff = 16 * candidate.sectorSize + candidate.dataOffset;
      if (pvdOff + 2048 > this.size) continue;
      const pvd = await this.readSlice(pvdOff, 2048);
      if (pvd.byteLength !== 2048) continue;
      const id = String.fromCharCode(pvd[1], pvd[2], pvd[3], pvd[4], pvd[5]);
      if (pvd[0] === 1 && id === 'CD001' && pvd[6] === 1) {
        this.sectorSize = candidate.sectorSize;
        this.dataOffset = candidate.dataOffset;
        return pvd;
      }
    }
    throw new Error('No se encontró cabecera ISO9660 (CD001)');
  },

  readU32LE(dv, off) {
    return dv.getUint32(off, true);
  },

  async walkDir(lba, size, prefix = '', depth = 0) {
    if (depth > 8 || !lba || !size) return;
    const sectors = Math.max(1, Math.min(Math.ceil(size / 2048), 2048));
    const bytes = await this.readSectorsSafe(lba, sectors);
    if (!bytes) return;
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let pos = 0;
    while (pos < bytes.length) {
      const len = bytes[pos];
      if (!len) {
        pos = (Math.floor(pos / 2048) + 1) * 2048;
        continue;
      }
      if (pos + len > bytes.length || len < 34) break;
      const extLba = this.readU32LE(dv, pos + 2);
      const extSize = this.readU32LE(dv, pos + 10);
      const flags = bytes[pos + 25];
      const nameLen = bytes[pos + 32];
      if (33 + nameLen > len) { pos += len; continue; }
      let name = '';
      for (let i = 0; i < nameLen; i++) name += String.fromCharCode(bytes[pos + 33 + i]);
      name = name.replace(/;.*$/, '');
      if (name && name !== '\0' && name !== '\x01') {
        const full = this.normalize(prefix ? prefix + '/' + name : name);
        const maxLba = Math.ceil(this.size / this.sectorSize);
        const extentSectors = Math.ceil(extSize / 2048);
        if (!extLba || extLba + extentSectors > maxLba) { pos += len; continue; }
        if (flags & 2) {
          await this.walkDir(extLba, extSize, full, depth + 1);
        } else if (full) {
          this.files.set(full, { lba: extLba, size: extSize, data: null });
        }
      }
      pos += len;
    }
  },

  async loadISO(file, log) {
    this.file = file;
    this.size = file.size;
    this.log = log || console.log;
    this.files.clear();
    this.cache.clear();
    this.loaded = false;
    this.sectorSize = 2048; this.dataOffset = 0;
    const pvd = await this.detectFormat();
    const dv = new DataView(pvd.buffer, pvd.byteOffset, pvd.byteLength);
    const rootLba = this.readU32LE(dv, 156 + 2);
    const rootSize = this.readU32LE(dv, 156 + 10);
    this.log(`[CDVD] ISO: ${file.name} ${(file.size / 1048576).toFixed(1)} MB, sector=${this.sectorSize}, datos=+${this.dataOffset}`);
    await this.walkDir(rootLba, rootSize);
    const names = [...this.files.keys()];
    this.log(`[CDVD] Archivos: ${names.slice(0, 30).join(', ')}${names.length > 30 ? ` (+${names.length - 30})` : ''}`);
    this.loaded = true;
  },

  readFile(name) {
    const entry = this.files.get(this.normalize(name));
    return entry ? entry.data : null;
  },

  async preload(name, maxBytes = 16 * 1024 * 1024) {
    const key = this.normalize(name);
    const entry = this.files.get(key);
    if (!entry) return null;
    if (entry.data) return entry.data;
    if (entry.size > maxBytes) {
      this.log(`[CDVD] omitiendo precarga de ${key} (${(entry.size / 1048576).toFixed(1)} MB)`);
      return null;
    }
    this.log(`[CDVD] leyendo ${key} (${Math.ceil(entry.size / 1024)} KB) por pedazos...`);
    const totalSectors = Math.ceil(entry.size / 2048);
    const out = new Uint8Array(entry.size);
    let offset = 0;
    for (let s = 0; s < totalSectors; s += 2048) {
      const chunkSectors = Math.min(2048, totalSectors - s);
      const bytes = await this.readSectorsSafe(entry.lba + s, chunkSectors);
      if (!bytes) return null;
      const copyLen = Math.min(bytes.length, out.length - offset);
      out.set(bytes.subarray(0, copyLen), offset);
      offset += copyLen;
    }
    entry.data = out;
    return entry.data;
  },

  async loadBootELF(cpu) {
    const cnfBytes = await this.preload('SYSTEM.CNF', 65536);
    if (!cnfBytes) throw new Error('No se pudo leer SYSTEM.CNF');
    const cnfText = new TextDecoder().decode(cnfBytes);
    this.log('[CDVD] SYSTEM.CNF:\n' + cnfText.trim());
    const m = cnfText.match(/BOOT2\s*=\s*([^\r\n]+)/i);
    if (!m) throw new Error('BOOT2 no encontrado en SYSTEM.CNF');
    this.bootPath = this.normalize(m[1].trim());
    this.log('[CDVD] BOOT2 = ' + m[1].trim());
    const elfBytes = await this.preload(this.bootPath, 16 * 1024 * 1024);
    if (!elfBytes) throw new Error('No se pudo leer ' + this.bootPath);
    const ab = elfBytes.buffer.slice(elfBytes.byteOffset, elfBytes.byteOffset + elfBytes.byteLength);
    const entry = loadELF(cpu, ab);
    this.log('[CDVD] ELF del juego cargado. Entry: 0x' + hex(entry));
    return entry;
  },
};
