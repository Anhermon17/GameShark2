// iop_hle.js — IOP simulado (SIF RPC): responde a las llamadas sin ejecutar el segundo procesador.
// Uso: cpu.syscall = attachIOP(cpu, kernel, log);
function attachIOP(cpu, kernel, log) {
  const CMD = { BIND: 0x80000009, CALL: 0x8000000A, RDATA: 0x8000000C };
  const NAMES = { 0x80000001: 'fileio', 0x80000003: 'iopheap', 0x80000006: 'loadfile', 0x80000100: 'pad',
    0x80000101: 'pad2', 0x80000400: 'mcserv', 0x80000592: 'cdvd', 0x80000593: 'cdvd-s', 0x80000595: 'cdvd-n' };
  const sids = new Map(), seen = new Set();
  let modId = 1, heap = 0x100000, text = '';
  const rd = (a) => cpu.read32(a >>> 0) >>> 0, wr = (a, v) => cpu.write32(a >>> 0, v >>> 0);
  const once = (key, msg) => { if (!seen.has(key)) { seen.add(key); log('[IOP] ' + msg); } };

  // Respuesta de cada servicio: devuelve el primer word del búfer de recepción
  function service(sid, fn, send) {
    if (sid === 0x80000006) return modId++;               // cargar módulo IRX: id válido
    if (sid === 0x80000003) return fn === 1 ? (heap += 0x10000) : 0; // memoria del IOP
    if (sid === 0x80000001) {                             // archivos
      if (fn === 3 && send && rd(send) === 1) {           // write(1, ...) = consola
        const p = rd(send + 4), n = Math.min(rd(send + 8), 512);
        for (let i = 0; i < n; i++) text += String.fromCharCode(cpu.read8(p + i));
        const lines = text.split('\n'); text = lines.pop();
        lines.forEach((l) => log('[tty] ' + l));
        return n;
      }
      return fn === 0 || fn === 9 ? -19 : 0;              // open/dopen: sin dispositivo
    }
    if (sid === 0x80000100 || sid === 0x80000101) return 1;
    return 0;
  }

  // Sustituye a la interrupción SIF0: deja el resultado y despierta al que espera
  function finish(c, pkt, client) {
    wr(pkt + 16, 0);                                      // libera el paquete
    const sema = rd(client + 8);
    if (sema | 0) {
      const v1 = c.get(3), a0 = c.get(4);
      if ((sema | 0) > 0) { c.set(3, -0x43); c.set(4, sema); kernel.handler(c); }
      c.set(3, v1); c.set(4, a0);
    }
  }

  function command(c, pkt, send) {
    const cid = rd(pkt + 8), client = rd(pkt + 28);
    if (cid === CMD.BIND) {
      const sid = rd(pkt + 32);
      sids.set(client, sid);
      if (!NAMES[sid]) log('[IOP] paquete: ' + Array.from({ length: 14 }, (_, i) => hex(rd(pkt + i * 4))).join(' '));
      once('b' + sid, 'conectado: ' + (NAMES[sid] || '0x' + hex(sid)));
      wr(client + 36, 0x1000 + sids.size); wr(client + 20, 0x2000); wr(client + 24, 0x3000);
    } else if (cid === CMD.CALL) {
      const sid = sids.get(client), fn = rd(pkt + 32), recv = rd(pkt + 40), size = rd(pkt + 44);
      once('c' + sid + ':' + fn, 'llamada ' + (NAMES[sid] || '0x' + hex(sid >>> 0)) + ' #' + fn);
      if ((sid >>> 0) >= 0x80000100 && (sid >>> 0) <= 0x8000011F) once('p' + fn, 'mando #' + fn + ' envía: ' + Array.from({ length: 8 }, (_, i) => hex(rd(send + i * 4))).join(' '));
      const result = service(sid, fn, send);
      for (let i = 0; i < size && recv; i += 4) wr(recv + i, 0);
      if (recv && size >= 4) wr(recv, result);
    } else if (cid !== CMD.RDATA) return;
    finish(c, pkt, client);
  }

  return (c) => {
    const n = Math.abs(c.get(3)), a0 = c.get(4) >>> 0;
    if (n === 0x7A && a0 === 0x80000002) return c.set(2, 1); // RPC ya inicializado
    if (n === 0x6E) return;                                // SetOsdConfigParam2
    if (n === 0x04) log('[IOP] el programa llamó a Exit(' + c.get(4) + ')');
    if (n === 0x76) return c.set(2, -1);                   // SifDmaStat: transferencia terminada
    if (n === 0x6F) { for (let i = 0; i < c.get(5); i++) c.write8(a0 + i, 0); return c.set(2, 0); }
    if (n === 0x77) {                                      // SifSetDma(lista, cantidad)
      const count = c.get(5);
      let data = 0;
      for (let i = 0; i < count; i++) {
        const src = rd(a0 + i * 16), cid = rd(src + 8);
        if (cid === CMD.BIND || cid === CMD.CALL || cid === CMD.RDATA) command(c, src, data);
        else data = src;
      }
    }
    try { kernel.handler(c); } catch (e) { // syscall desconocida: avisar y seguir
      if (!/Syscall sin implementar/.test(e.message)) throw e;
      once('s' + n, 'syscall 0x' + n.toString(16) + ' ignorada (devuelve 0)'); c.set(2, 0);
    }
  };
}
