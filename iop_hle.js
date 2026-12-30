// iop_hle.js — IOP simulado (SIF RPC) v14.6: ACK UDNL/SIFCMD + SIFCMD flags + anti-spam EndOfHeap
function attachIOP(cpu, kernel, log) {
  const CMD = { CHANGE_SADDR: 0x80000000, SET_SREG: 0x80000001, INIT_CMD: 0x80000002, RESET_CMD: 0x80000003, BIND: 0x80000009, CALL: 0x8000000A, RDATA: 0x8000000C };
  const NAMES = {
    0x80000001: 'fileio', 0x80000003: 'sifcmd/heap', 0x80000006: 'loadfile',
    0x80000100: 'pad', 0x80000101: 'pad2', 0x8000011F: 'pad2',
    0x80000400: 'mcserv', 0x80000401: 'mcserv',
    0x80000592: 'cdvd', 0x80000593: 'cdvd-s', 0x80000595: 'cdvd-n',
    0x80000597: 'cdvd', 0x8000059A: 'cdvd',
  };
  const sids = new Map(), seen = new Set();
  const fds = new Map();
  const pending = [];
  const sectors = new Map(), misses = new Map(), stats = new Map();
  kernel.state().rpcStats = stats;
  let modId = 1, heap = 0x100000, text = '', nextFd = 3, dmaLog = 0, heapCalls = 0;
  const heapSites = new Map();
  const sifHle = { generation: 0, resetRequests: 0, initOpt0: 0, initOpt1: 0, receiveBuffer: 0, events: 0, rpcReady: false, softwareRegs: new Uint32Array(32), bootState: 'cold' };
  kernel.state().iopHle = sifHle;

  const rd = (a) => cpu.read32(a >>> 0) >>> 0;
  const wr = (a, v) => cpu.write32(a >>> 0, v >>> 0);
  const once = (key, msg) => { if (!seen.has(key)) { seen.add(key); log('[IOP] ' + msg); } };

  function readString(ptr, max = 256) {
    let s = '';
    for (let i = 0; i < max; i++) {
      const ch = cpu.read8((ptr + i) >>> 0);
      if (!ch) break;
      s += String.fromCharCode(ch);
    }
    return s;
  }

  function writeBytes(ptr, bytes, offset = 0, count = bytes.length) {
    const base = ptr >>> 0;
    for (let i = 0; i < count; i++) cpu.write8((base + i) >>> 0, bytes[offset + i] || 0);
  }

  // Procesa los comandos del protocolo SIF que puede atender este HLE.
  // No ejecuta BIOS/IRX ni inventa una RAM IOP: solo modela estado y eventos.
  function handleSifSystemCommand(src, size) {
    const cid = rd(src + 8);
    const opt = rd(src + 12);
    const st = kernel.state();
    if (cid === CMD.RESET_CMD && size >= 24) {
      const argLen = Math.min(rd(src + 16), 80, Math.max(0, size - 24));
      const mode = rd(src + 20);
      let bootArg = '';
      for (let i = 0; i < argLen; i++) {
        const ch = cpu.read8((src + 24 + i) >>> 0);
        if (!ch) break;
        bootArg += String.fromCharCode(ch);
      }
      sifHle.generation++;
      sifHle.resetRequests++;
      sifHle.events = 0;
      sifHle.receiveBuffer = 0;
      sifHle.rpcReady = false;
      sifHle.bootState = 'reset-requested-no-bios-or-irx';
      sids.clear(); fds.clear(); pending.length = 0; sectors.clear(); misses.clear(); stats.clear();
      modId = 1; heap = 0x100000; nextFd = 3; text = '';
      st.iopResetRequests = sifHle.resetRequests;
      log('[IOP] RESET_CMD HLE gen=' + sifHle.generation + ' mode=0x' + hex(mode) + ' arg=\"' + bootArg + '\"; servicios IOP reiniciados, BIOS/IRX no ejecutados');
      return true;
    }
    if (cid === CMD.INIT_CMD) {
      if (opt === 0) {
        sifHle.initOpt0++;
        sifHle.events |= 0x100;
        sifHle.bootState = 'sifcmd-buffer-negotiated';
        if (size >= 20) sifHle.receiveBuffer = rd(src + 16);
        log('[IOP] SIF_CMD_INIT_CMD opt=0; evento IOP 0x100, buffer=0x' + hex(sifHle.receiveBuffer));
      } else {
        sifHle.initOpt1++;
        sifHle.events |= 0x800;
        sifHle.rpcReady = true;
        sifHle.bootState = 'sifrpc-init-signalled-hle';
        log('[IOP] SIF_CMD_INIT_CMD opt=1; evento IOP 0x800 (finalización SIF/RPC HLE)');
      }
      return true;
    }
    if (cid === CMD.CHANGE_SADDR && size >= 20) {
      sifHle.receiveBuffer = rd(src + 16);
      log('[IOP] SIF_CMD_CHANGE_SADDR buffer=0x' + hex(sifHle.receiveBuffer));
      return true;
    }
    if (cid === CMD.SET_SREG && size >= 24) {
      const index = rd(src + 12) & 31;
      sifHle.softwareRegs[index] = rd(src + 16);
      return true;
    }
    return false;
  }

  function service(sid, fn, send, recv, recvSize) {
    sid = sid >>> 0;
    if (sid === 0x80000006) {
      if (send) once('mod', 'cargando módulo: ' + readString(send + 8));
      return modId++;
    }
    if (sid === 0x80000003) {
      if (fn === 1) {
        const size = send ? rd(send) : 0x10000;
        const p = heap;
        heap += (size + 0xFFFF) & ~0xFFFF;
        return p;
      }
      return 0;
    }
    if (sid === 0x80000001) {
      if (fn === 0) {
        const namePtr = send ? rd(send) : 0;
        const name = namePtr ? readString(namePtr) : '';
        log('[IOP] fileio open: ' + name);
        if (/^(tty|host):/i.test(name)) {
          const fd = nextFd++;
          fds.set(fd, { data: new Uint8Array(0), pos: 0, name });
          return fd;
        }
        if (typeof CDVD !== 'undefined' && CDVD.loaded) {
          const data = CDVD.readFile(name);
          if (data) {
            const fd = nextFd++;
            fds.set(fd, { data: data.slice(), pos: 0, name });
            log('[IOP]   -> fd ' + fd + ', ' + data.length + ' bytes');
            return fd;
          }
        }
        log('[IOP]   -> no encontrado');
        return -19;
      }
      if (fn === 1) { const fd = send ? rd(send) : 0; fds.delete(fd); return 0; }
      if (fn === 2) {
        const fd = rd(send), buf = rd(send + 4), size = rd(send + 8);
        const f = fds.get(fd);
        if (!f || !buf) return -19;
        const n = Math.max(0, Math.min(size, f.data.length - f.pos));
        writeBytes(buf, f.data, f.pos, n);
        f.pos += n;
        return n;
      }
      if (fn === 3) {
        const fd = rd(send), p = rd(send + 4), n = Math.min(rd(send + 8), 4096);
        if (fd === 1 || fd === 2) {
          for (let i = 0; i < n; i++) text += String.fromCharCode(cpu.read8((p + i) >>> 0));
          const lines = text.split('\n');
          text = lines.pop();
          lines.forEach((l) => { if (l.trim()) log('[tty] ' + l); });
        }
        return n;
      }
      if (fn === 4) {
        const fd = rd(send), off = rd(send + 4) | 0, whence = rd(send + 8);
        const f = fds.get(fd);
        if (!f) return -19;
        if (whence === 0) f.pos = off;
        else if (whence === 1) f.pos += off;
        else if (whence === 2) f.pos = f.data.length + off;
        f.pos = Math.max(0, Math.min(f.pos, f.data.length));
        return f.pos;
      }
      if (fn === 12) {
        const name = readString(rd(send));
        const data = (typeof CDVD !== 'undefined' && CDVD.loaded) ? CDVD.readFile(name) : null;
        if (!data) return -19;
        const buf = rd(send + 4);
        if (buf) { wr(buf + 0, 0x4000); wr(buf + 4, data.length); }
        return 0;
      }
      if (fn === 9 || fn === 10 || fn === 11) return fn === 9 ? -19 : 0;
      return 0;
    }
    if (sid >= 0x80000100 && sid <= 0x8000011F) return 1;
    if (sid === 0x80000400 || sid === 0x80000401) {
      if (recv && recvSize >= 16) {
        wr(recv + 4, 2);
        wr(recv + 8, 7000);
        wr(recv + 12, 1);
      }
      return 0;
    }

    const disc = typeof CDVD !== 'undefined' && CDVD.loaded;
    if (sid === 0x8000059A) return 2;

    if (sid === 0x80000597 && send) {
      const off = [32, 36, 40].find((o) => /^[\\\/]/.test(readString(send + o, 2))) ?? 36;
      const name = readString(send + off), dest = rd(send + off + 256);
      const info = disc ? CDVD.files.get(CDVD.normalize(name)) : null;
      log('[IOP] buscar archivo ' + name + (info ? ' -> LBA ' + info.lba : disc ? ' -> no existe' : ' -> no hay ISO cargada'));
      if (!info || !dest) return 0;
      wr(dest, info.lba);
      wr(dest + 4, info.size);
      const base = CDVD.normalize(name).split('/').pop() + ';1';
      for (let i = 0; i < 16; i++) cpu.write8((dest + 8 + i) >>> 0, i < 15 ? base.charCodeAt(i) || 0 : 0);
      return 1;
    }

    if (sid === 0x80000595) {
      if (fn === 1 && send) {
        const lsn = rd(send), count = rd(send + 4), buf = rd(send + 8);
        const key = lsn + ':' + count;
        const data = sectors.get(key);
        if (!data || !buf) {
          const m = (misses.get(key) || 0) + 1;
          misses.set(key, m);
          if (m <= 2) log('[IOP] sceCdRead sin datos, LBA:cantidad ' + key + ' (intento ' + m + ')');
          if (recv && recvSize >= 8) wr(recv + 4, m > 5 ? 0x10 : 0);
          return m > 5 ? 0 : 1;
        }
        writeBytes(buf, data);
        sectors.delete(key);
        misses.delete(key);
        if (recv && recvSize >= 8) wr(recv + 4, 0);
        return 1;
      }
      if (recv && recvSize >= 8) wr(recv + 4, 0);
      return 1;
    }

    if (sid === 0x80000593) {
      once('cdvds' + fn, 'cdvd-s #' + fn);
      if (fn === 4 && recv && recvSize >= 8) {
        wr(recv + 4, 0x14);
        return 0x14;
      }
      if (recv && recvSize >= 8) wr(recv + 4, 0);
      return 1;
    }

    if (sid >= 0x80000590 && sid <= 0x800005FF) {
      once('cdvd' + fn, 'cdvd #' + fn);
      if (recv && recvSize >= 8) wr(recv + 4, 0x14);
      return 1;
    }

    once('unk' + sid + ':' + fn, 'servicio desconocido ' + (NAMES[sid] || '0x' + hex(sid)) + ' #' + fn + ' -> 0');
    return 0;
  }

  function finish(c, pkt, client) {
    wr(pkt, 0);
    const end = client ? rd(client + 28) : 0;
    if (end >= 0x80000 && end < 0x02000000 && !(end & 3)) {
      pending.push({ fn: end, arg: rd(client + 32) });
      once('end' + end, 'aviso de fin de RPC en 0x' + hex(end));
    }
    const sema = client ? rd(client + 8) : 0;
    if ((sema | 0) > 0) {
      const v0 = c.get(2), v1 = c.get(3), a0 = c.get(4);
      c.set(3, -0x43);
      c.set(4, sema);
      kernel.handler(c);
      c.set(2, v0);
      c.set(3, v1);
      c.set(4, a0);
    }
  }

  let postResetRpcTrace = 0;
  function command(c, pkt, send) {
    const std = [CMD.BIND, CMD.CALL, CMD.RDATA].includes(rd(pkt + 4));
    const cid = std ? rd(pkt + 4) : rd(pkt + 8);
    const client = std ? rd(pkt + 16) : rd(pkt + 28);
    if (sifHle.generation > 0 && postResetRpcTrace < 48) {
      postResetRpcTrace++;
      log('[IOP][rpc-trace] gen=' + sifHle.generation + ' cmd=0x' + hex(cid) + ' client=0x' + hex(client) +
          ' pkt=0x' + hex(pkt) + ' send=0x' + hex(send || 0) + ' pc=0x' + hex(c.lastPc || c.pc));
    }
    if (cid === CMD.BIND) {
      const sid = (std ? rd(pkt + 20) : rd(pkt + 32)) >>> 0;
      sids.set(client, sid);
      once('b' + sid, 'conectado: ' + (NAMES[sid] || '0x' + hex(sid)) + ' client=0x' + hex(client));
      wr(client + 36, 0x1000 + sids.size);
      wr(client + 20, 0x2000);
      wr(client + 24, 0x3000);
      wr(client + 16, 0x1000 + sids.size);
    } else if (cid === CMD.CALL) {
      const sid = sids.get(client);
      const fn = std ? rd(pkt + 20) : rd(pkt + 32);
      const recv = std ? rd(pkt + 28) : rd(pkt + 40);
      const size = std ? rd(pkt + 32) : rd(pkt + 44);
      once('c' + sid + ':' + fn, 'llamada ' + (NAMES[sid] || '0x' + hex(sid >>> 0)) + ' #' + fn);
      for (let i = 0; i < size && recv; i += 4) wr(recv + i, 0);
      const tag = (NAMES[sid] || '0x' + hex(sid >>> 0)) + '@' + hex(sid >>> 0) + '#' + fn;
      stats.set(tag, (stats.get(tag) || 0) + 1);
      let result = 0;
      try {
        result = service(sid, fn, send, recv, size);
      } catch (e) {
        log('[IOP] ERROR en ' + (NAMES[sid] || hex(sid >>> 0)) + ' #' + fn + ': ' + e.message);
        result = -1;
      }
      if (recv && size >= 4) wr(recv, result);
    } else if (cid !== CMD.RDATA) return;
    finish(c, pkt, client);
  }

  function waitForDisc(c, list, count) {
    if (typeof CDVD === 'undefined' || !CDVD.loaded) return false;
    let data = 0;
    for (let i = 0; i < count; i++) {
      const src = rd(list + i * 16);
      const std = rd(src + 4) === CMD.CALL;
      if (!std && rd(src + 8) !== CMD.CALL) { data = src; continue; }
      const sid = sids.get(std ? rd(src + 16) : rd(src + 28));
      const fn = std ? rd(src + 20) : rd(src + 32);
      if (sid === 0x80000595 && fn === 1 && data) {
        const lsn = rd(data), n = rd(data + 4), key = lsn + ':' + n;
        if (sectors.has(key) || (misses.get(key) || 0) > 5 || !n || n > 8192) continue;
        const k = kernel.state();
        c.pc = c.lastPc >>> 0;
        c.npc = (c.lastPc + 4) >>> 0;
        k.ioPending = CDVD.readSectorsSafe(lsn, n)
          .then((d) => {
            if (d) sectors.set(key, d);
            else misses.set(key, (misses.get(key) || 0) + 1);
          })
          .catch((e) => {
            log('[IOP] error de disco: ' + e.message);
            misses.set(key, (misses.get(key) || 0) + 1);
          })
          .then(() => { k.ioPending = null; });
        return true;
      }
      if (sid !== 0x80000001 || (fn !== 0 && fn !== 12) || !data) continue;
      const name = readString(rd(data));
      const key = CDVD.normalize(name);
      if (!CDVD.files.has(key) || CDVD.readFile(name)) continue;
      const k = kernel.state();
      c.pc = c.lastPc >>> 0;
      c.npc = (c.lastPc + 4) >>> 0;
      k.ioPending = CDVD.preload(name)
        .catch((e) => {
          log('[IOP] error de disco: ' + e.message);
          CDVD.files.delete(key);
        })
        .then(() => { k.ioPending = null; });
      return true;
    }
    return false;
  }

  return (c) => {
    const n = Math.abs(c.get(3)), a0 = c.get(4) >>> 0;
    if (n === 0x3E) {
      heapCalls++;
      const site = 'pc=0x' + hex(c.lastPc || c.pc) + ' ra=0x' + hex(c.get(31));
      const siteCount = (heapSites.get(site) || 0) + 1;
      heapSites.set(site, siteCount);
      if ([1, 100, 1000, 5000, 20000].includes(heapCalls) || [100, 1000, 5000, 20000].includes(siteCount)) {
        once('heapdiag:' + heapCalls + ':' + site + ':' + siteCount, 'EndOfHeap total=' + heapCalls + ' sitio=' + site + ' repeticiones=' + siteCount + ' heapEnd=0x' + hex(kernel.state().heapEnd));
      }
    }
    if (n === 0x79) {
      const val = c.get(5) >>> 0;
      once('sifset' + a0 + ':' + val, 'SifSetReg reg=0x' + hex(a0) + ' val=0x' + hex(val));
    }
    if (n === 0x6E) return;
    if (n === 0x04) log('[IOP] el programa llamó a Exit(' + c.get(4) + ')');
    if (n === 0x6F) {
      for (let i = 0; i < c.get(5); i++) c.write8((a0 + i) >>> 0, 0);
      return c.set(2, 0);
    }
    if (n === 0x77) {
      const count = c.get(5);
      if (waitForDisc(c, a0, count)) return;
      let data = 0;
      for (let i = 0; i < count; i++) {
        const src = rd(a0 + i * 16);
        const size = rd(a0 + i * 16 + 8);
        const cmd3 = rd(src + 8);
        if (dmaLog < 12) {
          dmaLog++;
          log('[IOP] SifSetDma desc src=0x' + hex(src) + ' dst=0x' + hex(rd(a0 + i * 16 + 4)) +
              ' size=' + size + ' pkt: ' +
              Array.from({ length: 10 }, (_, j) => hex(rd(src + j * 4))).join(' '));
        }
        const cid4 = rd(src + 4), cid8 = cmd3;
        if (handleSifSystemCommand(src, size)) {
          data = src;
          continue;
        }
        if ([CMD.BIND, CMD.CALL, CMD.RDATA].includes(cid4) ||
            [CMD.BIND, CMD.CALL, CMD.RDATA].includes(cid8)) command(c, src, data);
        else data = src;
      }
    }
    try {
      kernel.handler(c);
    } catch (e) {
      if (!/Syscall sin implementar/.test(e.message)) throw e;
      once('s' + n, 'syscall 0x' + n.toString(16) + ' ignorada (devuelve 0)');
      c.set(2, 0);
    }
    while (pending.length) {
      const p = pending.shift();
      kernel.callGuest(p.fn, p.arg, c.get(28));
    }
  };
}
