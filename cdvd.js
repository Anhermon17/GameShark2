// CDVD HLE v13 — ISO9660 + SYSTEM.CNF + arranque de juego PS2
// Escrito desde cero. No incluye BIOS ni juegos.
const CDVD = (() => {
  let iso = null;          // Uint8Array
  let isoDv = null;
  let sectorSize = 2048;   // ISO9660 normal. 2352 = bin/cue crudo
  let files = new Map();   // "SYSTEM.CNF" -> {lba, size}
  let bootPath = null;     // ej: "cdrom0:\\SLUS_123.45;1"
  let logFn = console.log;

  const SECTOR = 2048;

  function log(m) { logFn(m); }

  function sectorOffset(lba) {
    if (sectorSize === 2048) return lba * 2048;
    if (sectorSize === 2352) return lba * 2352 + 24; // Mode2 Form1
    throw new Error('Tamaño de sector no soportado: ' + sectorSize);
  }

  function readSector(lba, count = 1) {
    if (!iso) throw new Error('CDVD: no hay ISO cargada');
    const out = new Uint8Array(count * SECTOR);
    for (let i = 0; i < count; i++) {
      const off = sectorOffset(lba + i);
      if (off + SECTOR > iso.length) throw new Error('CDVD: lectura fuera de la ISO, LBA ' + (lba + i));
      out.set(iso.subarray(off, off + SECTOR), i * SECTOR);
    }
    return out;
  }

  function parseDir(lba, size, prefix = '') {
    const data = readSector(lba, Math.ceil(size / SECTOR));
    let pos = 0;
    while (pos < size) {
      const len = data[pos];
      if (len === 0) {
        // Saltar al siguiente sector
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
        const clean = name.replace(/;1$/, '').toUpperCase();
        const full = prefix ? prefix + '/' + clean : clean;
        if (flags & 2) {
          parseDir(fileLba, fileSize, full);
        } else {
          files.set(full, { lba: fileLba, size: fileSize });
        }
      }
      pos += len;
    }
  }

  function loadISO(buffer, logger) {
    if (logger) logFn = logger;
    iso = new Uint8Array(buffer);
    isoDv = new DataView(buffer);
    files.clear();
    bootPath = null;

    // Detectar 2048 vs 2352 buscando "CD001" en el sector 16
    let found = false;
    for (const ss of [2048, 2352]) {
      sectorSize = ss;
      try {
        const s16 = readSector(16, 1);
        const magic = String.fromCharCode(s16[1], s16[2], s16[3], s16[4], s16[5]);
        if (magic === 'CD001') { found = true; break; }
      } catch (e) {}
    }
    if (!found) throw new Error('No es una ISO9660 válida. ¿Es una ISO de PS2 descomprimida?');

    const pvd = readSector(16, 1);
    const dv = new DataView(pvd.buffer, pvd.byteOffset, pvd.byteLength);
    // Root directory record está en offset 156 del PVD
    const rootLba = dv.getUint32(156 + 2, true);
    const rootSize = dv.getUint32(156 + 10, true);
    parseDir(rootLba, rootSize);

    log('[CDVD] ISO cargada: ' + (iso.length / 1024 / 1024).toFixed(1) + ' MB, sector=' + sectorSize);
    log('[CDVD] Archivos: ' + [...files.keys()].slice(0, 20).join(', '));

    const cnf = readFile('SYSTEM.CNF');
    if (!cnf) throw new Error('La ISO no tiene SYSTEM.CNF, no parece juego de PS2');
    const text = new TextDecoder().decode(cnf);
    log('[CDVD] SYSTEM.CNF:\n' + text.trim());
    const m = text.match(/BOOT2\s*=\s*(\S+)/i);
    if (!m) throw new Error('SYSTEM.CNF sin BOOT2');
    bootPath = m[1].trim();
    log('[CDVD] BOOT2 = ' + bootPath);
    return { bootPath, files: [...files.keys()] };
  }

  function normalize(path) {
    return path
      .replace(/^cdrom0:\\/i, '')
      .replace(/^cdrom0:/i, '')
      .replace(/\\/g, '/')
      .replace(/;1$/i, '')
      .toUpperCase();
  }

  function readFile(path) {
    const key = normalize(path);
    const f = files.get(key);
    if (!f) return null;
    const data = readSector(f.lba, Math.ceil(f.size / SECTOR));
    return data.subarray(0, f.size);
  }

  function loadBootELF(cpu) {
    if (!bootPath) throw new Error('CDVD: carga primero una ISO');
    const elf = readFile(bootPath);
    if (!elf) throw new Error('No se encontró el ejecutable del juego: ' + bootPath);
    // Copia a un ArrayBuffer propio, loadELF espera eso
    const buf = elf.slice().buffer;
    const entry = loadELF(cpu, buf);
    log('[CDVD] ELF del juego cargado. Entry: 0x' + hex(entry));
    return entry;
  }

  return {
    loadISO,
    readFile,
    loadBootELF,
    readSector,
    get bootPath() { return bootPath; },
    get files() { return files; },
    get loaded() { return !!iso; },
  };
})();
