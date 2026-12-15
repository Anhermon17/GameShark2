// Kernel HLE del EE con DMAC completo (normal + chain), scheduler cooperativo,
// hardware simulado y hooks a GS/VU.
const SYSCALL_NAMES = {
  0x01: 'ResetEE', 0x02: 'SetGsCrt', 0x04: 'Exit', 0x06: 'LoadExecPS2', 0x07: 'ExecPS2',
  0x10: 'AddIntcHandler', 0x11: 'RemoveIntcHandler', 0x12: 'AddDmacHandler', 0x13: 'RemoveDmacHandler',
  0x14: 'EnableIntc', 0x15: 'DisableIntc', 0x16: 'EnableDmac', 0x17: 'DisableDmac',
  0x18: 'ReferIntcHandler', 0x19: 'ReferDmacHandler',
  0x20: 'CreateThread', 0x21: 'DeleteThread', 0x22: 'StartThread', 0x23: 'ExitThread', 0x24: 'ExitDeleteThread',
  0x25: 'TerminateThread', 0x29: 'ChangeThreadPriority', 0x2B: 'RotateThreadReadyQueue', 0x2F: 'GetThreadId',
  0x30: 'ReferThreadStatus', 0x31: 'iReferThreadStatus', 0x32: 'SleepThread', 0x33: 'WakeupThread',
  0x35: 'CancelWakeupThread', 0x37: 'SuspendThread', 0x39: 'ResumeThread', 0x3B: 'JoinThread',
  0x3C: 'InitMainThread', 0x3D: 'InitHeap', 0x3E: 'EndOfHeap',
  0x40: 'CreateSema', 0x41: 'DeleteSema', 0x42: 'SignalSema', 0x43: 'iSignalSema',
  0x44: 'WaitSema', 0x45: 'PollSema', 0x46: 'iPollSema',
  0x64: 'FlushCache', 0x70: 'GsGetIMR', 0x71: 'GsPutIMR', 0x73: 'SetVSyncFlag', 0x74: 'SetSyscall',
  0x76: 'SifDmaStat', 0x77: 'SifSetDma', 0x78: 'SifSetDChain',
  0x7B: 'ExecOSD', 0x7E: 'MachineType', 0x7F: 'GetMemorySize',
};

// Offsets reales de hardware (desde 0x10000000)
const HW = {
  T0_COUNT: 0x00000, T0_MODE: 0x00010, T0_COMP: 0x00020, T0_HOLD: 0x00030,
  T1_COUNT: 0x00800, T1_MODE: 0x00810, T1_COMP: 0x00820, T1_HOLD: 0x00830,
  T2_COUNT: 0x01000, T2_MODE: 0x01010, T2_COMP: 0x01020, T2_HOLD: 0x01030,
  T3_COUNT: 0x01800, T3_MODE: 0x01810, T3_COMP: 0x01820, T3_HOLD: 0x01830,
  INTC_STAT: 0x0F000, INTC_MASK: 0x0F010,
  VIF0_STAT: 0x03800, VIF1_STAT: 0x03C00,
  GIF_STAT: 0x03000, GIF_TAG0: 0x03010, GIF_TAG1: 0x03020, GIF_CNT: 0x03030, GIF_P3CNT: 0x03040,
  GS_PMODE: 0x12000, GS_SMODE1: 0x12010, GS_SMODE2: 0x12020, GS_SRFSM: 0x12030,
  GS_DISPFB1: 0x12070, GS_DISPLAY1: 0x12080, GS_DISPFB2: 0x12090, GS_DISPLAY2: 0x120A0,
  GS_BGCOLOR: 0x120E0, GS_CSR: 0x12040, GS_IMR: 0x12100,
  SIF_REG: 0x0F200, SIF_MSCOM: 0x0F200, SIF_SMCOM: 0x0F210, SIF_MSFLG: 0x0F220,
  SIF_SMFLG: 0x0F230, SIF_CTRL: 0x0F240, SIF_BD6: 0x0F260,
  SPU2_BASE: 0x1A0000,
  CDVD_BASE: 0x1F4000,
};

// --- Registros DMAC (offsets desde 0x10000000) ---
const DMAC = {
  // Canales especiales (dirección base fija, cada canal ocupa 0x60 bytes)
  CH_BASES: [0x08000, 0x09000, 0x0A000, 0x0B000, 0x0B400, 0x0C000, 0x0C400, 0x0C800, 0x0D000, 0x0D400],
  // CHCR +0x00, MADR +0x10, QWC +0x20, TADR +0x30, ASR0 +0x40, ASR1 +0x50
  // Globales
  CTRL: 0x10000, STAT: 0x10010, PCR: 0x10020, SQWC: 0x10030,
  RBSR: 0x10040, RBOR: 0x10050, STADR: 0x10060,
};

const CHCR = {
  DIR_FROMMEM: 1,       // bit 0: 1 = from memory (RAM -> periférico)
  MOD_NORMAL: 0,
  MOD_CHAIN: 1,
  MOD_ILEAVE: 2,
  STR: 1 << 8,          // bit 8: start
};

const TAG_ID = {
  REFE: 0, CNTS: 0, CNT: 1, NEXT: 2, REF: 3, REFS: 4, CALL: 5, RET: 6, END: 7,
};

function createKernel(cpu, log) {
  const k = {
    sp: 0, heapEnd: 0, imr: 0n, nextId: 1, semas: new Map(), threads: new Map(),
    mainThreadId: 1, currentThread: 1,
    intr: 0, intrMask: 0,
    timers: [{count:0,mode:0,comp:0,hold:0},{count:0,mode:0,comp:0,hold:0},
             {count:0,mode:0,comp:0,hold:0},{count:0,mode:0,comp:0,hold:0}],
    dmacCh: Array.from({length: 10}, () => ({
      chcr: 0, madr: 0, qwc: 0, tadr: 0, asr0: 0, asr1: 0,
      active: false, chainStack: [],
    })),
    dmacStat: 0, dmacCtrl: 0, dmacPcr: 0, dmacSqwc: 0,
    dmacRbsr: 0, dmacRbor: 0, dmacStadr: 0,
    gsPmode: 0, gsSmode1: 0, gsSmode2: 0, gsBgcolor: 0, gsCsr: 0, gsImr: 0,
    vif0Stat: 0, vif1Stat: 0, gifStat: 0,
    sifMscom: 0, sifSmcom: 0, sifMsflg: 0, sifSmflg: 0, sifCtrl: 0,
    vsync: 0, onVSync: null,
  };
  const SCHED = { slice: 5000, threads: [], current: null };
  const arg = (i) => cpu.get(4 + i);
  const ret = (v) => cpu.set(2, v);
  const hx = (v) => '0x' + hex(v);
  const word = (addr) => cpu.dv.getInt32(cpu.phys(addr, 4), true);
  const uword = (addr) => cpu.dv.getUint32(cpu.phys(addr, 4), true);
  const hwWrite = (off, v) => cpu.hwDv.setUint32(off & (HW_SIZE - 1), v >>> 0, true);

  // --- Envío de un quadword a un periférico ---
  function dmacSendToPeripheral(ch, w0, w1, w2, w3) {
    if (ch === 2) {
      // GIF (PATH3): cada word es una palabra de datos GIF
      if (typeof GS !== 'undefined' && GS.writeGif) {
        GS.writeGif(0x60, w0);
        GS.writeGif(0x60, w1);
        GS.writeGif(0x60, w2);
        GS.writeGif(0x60, w3);
      }
    } else if (ch === 1) {
      // VIF1: por ahora solo acumulamos en hw (VIF real vendrá después)
      // En una implementación completa, aquí se descomprimirían los datos VIF
      // y se escribirían en VU1.mem o se enviarían a GIF PATH2.
      k.vif1Stat = (k.vif1Stat + 1) >>> 0;
    }
    // Otros canales: no implementados aún
  }

  // --- Transferencia del DMAC ---
  function dmacTransfer(ch) {
    const c = k.dmacCh[ch];
    if (!c.active) return true;

    const chcr = c.chcr;
    const mode = (chcr >>> 2) & 3;
    const isChain = (mode === 1);

    // --- Modo normal ---
    if (!isChain) {
      const qwc = c.qwc;
      if (qwc === 0) {
        c.active = false;
        c.chcr &= ~CHCR.STR;
        k.dmacStat |= (1 << ch);
        return true;
      }
      const madr = c.madr;
      for (let i = 0; i < qwc; i++) {
        const base = madr + i * 16;
        const w0 = cpu.dv.getUint32(base + 0, true);
        const w1 = cpu.dv.getUint32(base + 4, true);
        const w2 = cpu.dv.getUint32(base + 8, true);
        const w3 = cpu.dv.getUint32(base + 12, true);
        dmacSendToPeripheral(ch, w0, w1, w2, w3);
      }
      c.madr = (madr + qwc * 16) >>> 0;
      c.qwc = 0;
      c.active = false;
      c.chcr &= ~CHCR.STR;
      k.dmacStat |= (1 << ch);
      log('  DMAC ch' + ch + ': normal completada, QWC=' + qwc);
      return true;
    }

    // --- Modo cadena ---
    const tagAddr = (c.tadr !== 0 ? c.tadr : c.madr) >>> 0;
    const tagLo = cpu.dv.getUint32(tagAddr, true);
    const tagHi = cpu.dv.getUint32(tagAddr + 4, true);

    const qwc = tagLo & 0xFFFF;
    const id = (tagLo >>> 28) & 7;
    const irq = (tagLo >>> 31) & 1;
    const addr = tagHi;

    log('  DMAC ch' + ch + ' chain: tag@' + hx(tagAddr) + ' QWC=' + qwc + ' ID=' + id + ' ADDR=' + hx(addr));

    // Helper para transferir qwc quadwords desde una dirección
    const transferFrom = (dataAddr, count) => {
      for (let i = 0; i < count; i++) {
        const base = dataAddr + i * 16;
        const w0 = cpu.dv.getUint32(base + 0, true);
        const w1 = cpu.dv.getUint32(base + 4, true);
        const w2 = cpu.dv.getUint32(base + 8, true);
        const w3 = cpu.dv.getUint32(base + 12, true);
        dmacSendToPeripheral(ch, w0, w1, w2, w3);
      }
    };

    switch (id) {
      case TAG_ID.END:
        c.active = false;
        c.chcr &= ~CHCR.STR;
        k.dmacStat |= (1 << ch);
        if (irq) k.intr |= (1 << ch);
        return true;

      case TAG_ID.CNT:
        // CNT: transferir desde la dirección actual de MADR, siguiente tag en ADDR
        if (qwc > 0) {
          transferFrom(c.madr, qwc);
          c.madr = (c.madr + qwc * 16) >>> 0;
        }
        c.tadr = addr;
        break;

      case TAG_ID.NEXT:
        // NEXT: transferir desde ADDR, siguiente tag en ADDR + qwc*16
        if (qwc > 0) {
          transferFrom(addr, qwc);
          c.tadr = (addr + qwc * 16) >>> 0;
        } else {
          c.tadr = addr;
        }
        break;

      case TAG_ID.REF:
      case TAG_ID.REFS:
        // REF: transferir desde ADDR, siguiente tag en ADDR + qwc*16
        // REFS: transferir desde ADDR, siguiente tag en el stack
        if (qwc > 0) {
          transferFrom(addr, qwc);
        }
        if (id === TAG_ID.REF) {
          c.tadr = (addr + qwc * 16) >>> 0;
        } else {
          if (c.chainStack.length > 0) c.tadr = c.chainStack.pop();
          else { c.active = false; c.chcr &= ~CHCR.STR; return true; }
        }
        break;

      case TAG_ID.CALL:
        // CALL: guardar dirección de retorno, saltar a ADDR
        c.chainStack.push((tagAddr + 16) >>> 0);
        c.tadr = addr;
        break;

      case TAG_ID.RET:
        // RET: sacar dirección del stack
        if (c.chainStack.length > 0) {
          c.tadr = c.chainStack.pop();
        } else {
          c.active = false;
          c.chcr &= ~CHCR.STR;
          k.dmacStat |= (1 << ch);
          return true;
        }
        break;

      case TAG_ID.REFE:
        // REFE: transferir y terminar
        if (qwc > 0) transferFrom(addr, qwc);
        c.active = false;
        c.chcr &= ~CHCR.STR;
        k.dmacStat |= (1 << ch);
        if (irq) k.intr |= (1 << ch);
        return true;

      default:
        log('  DMAC ch' + ch + ' chain: ID desconocido ' + id);
        c.active = false;
        c.chcr &= ~CHCR.STR;
        return true;
    }
    return false;
  }

  // --- Manejo de escrituras a hardware ---
  function onHwWrite(off, v) {
    off &= (HW_SIZE - 1);

    // 1) Buscar si es un registro de canal DMAC
    for (let ch = 0; ch < 10; ch++) {
      const base = DMAC.CH_BASES[ch];
      if (off >= base && off < base + 0x60) {
        const c = k.dmacCh[ch];
        const rel = off - base;
        if (rel === 0x00) {
          c.chcr = v >>> 0;
          if (v & CHCR.STR) {
            c.active = true;
            log('  DMAC ch' + ch + ': START CHCR=' + hx(v) + ' MADR=' + hx(c.madr) + ' QWC=' + hx(c.qwc) + ' TADR=' + hx(c.tadr));
            let done = false, iter = 0;
            while (!done && iter < 1000) { done = dmacTransfer(ch); iter++; }
            if (!done) log('  DMAC ch' + ch + ': no terminó en 1000 iteraciones');
          }
        } else if (rel === 0x10) c.madr = v >>> 0;
        else if (rel === 0x20) c.qwc = v >>> 0;
        else if (rel === 0x30) c.tadr = v >>> 0;
        else if (rel === 0x40) c.asr0 = v >>> 0;
        else if (rel === 0x50) c.asr1 = v >>> 0;
        return;
      }
    }

    // 2) Registros globales del DMAC
    if (off === DMAC.CTRL) { k.dmacCtrl = v >>> 0; return; }
    if (off === DMAC.STAT) { k.dmacStat &= ~v; return; }
    if (off === DMAC.PCR) { k.dmacPcr = v >>> 0; return; }
    if (off === DMAC.SQWC) { k.dmacSqwc = v >>> 0; return; }
    if (off === DMAC.RBSR) { k.dmacRbsr = v >>> 0; return; }
    if (off === DMAC.RBOR) { k.dmacRbor = v >>> 0; return; }
    if (off === DMAC.STADR) { k.dmacStadr = v >>> 0; return; }

    // 3) Otros registros de hardware
    if (off === HW.INTC_STAT) k.intr &= ~v;
    else if (off === HW.INTC_MASK) k.intrMask = v;
    else if (off === HW.GS_CSR) k.gsCsr = v;
    else if (off === HW.GS_IMR) k.gsImr = v;
    else if (off === HW.GS_PMODE) k.gsPmode = v;
    else if (off === HW.GS_SMODE1) k.gsSmode1 = v;
    else if (off === HW.GS_SMODE2) k.gsSmode2 = v;
    else if (off === HW.GS_BGCOLOR) k.gsBgcolor = v;
    else if (off === HW.VIF0_STAT) k.vif0Stat = v;
    else if (off === HW.VIF1_STAT) k.vif1Stat = v;
    else if (off === HW.GIF_STAT) k.gifStat = v;
    else if (off === HW.SIF_MSCOM) k.sifMscom = v;
    else if (off === HW.SIF_SMCOM) k.sifSmcom = v;
    else if (off === HW.SIF_MSFLG) k.sifMsflg |= v;
    else if (off === HW.SIF_SMFLG) k.sifSmflg |= v;
    else if (off === HW.SIF_CTRL) k.sifCtrl = v;
  }

  // Interceptamos escrituras a hardware para:
  //  - notificar al kernel (onHwWrite)
  //  - pasar GIF_DATA y GS privilegiado al GS
  const origWrite32 = cpu.write32.bind(cpu);
  cpu.write32 = function (addr, v) {
    const r = this.region(addr);
    if (r.kind === 'hw') {
      if (r.off >= 0x3000 && r.off < 0x4000) {
        if (typeof GS !== 'undefined' && GS.writeGif) GS.writeGif(r.off - 0x3000, v);
      } else if (r.off >= 0x12000 && r.off < 0x14000) {
        if (typeof GS !== 'undefined' && GS.writePriv) GS.writePriv(r.off - 0x12000, v);
        onHwWrite(r.off, v);
      } else {
        onHwWrite(r.off, v);
      }
    }
    return origWrite32(addr, v);
  };

  // --- Scheduler cooperativo ---
  function saveCurrent() {
    if (!SCHED.current) return;
    const t = k.threads.get(SCHED.current);
    if (!t) return;
    t.ctx = {
      pc: cpu.pc, npc: cpu.npc, hi: cpu.hi, lo: cpu.lo,
      gpr: cpu.gpr.slice(), fpr: cpu.fpr.slice(),
    };
  }
  function loadThread(id) {
    const t = k.threads.get(id);
    if (!t) return;
    if (!t.ctx) {
      cpu.pc = t.func >>> 0;
      cpu.npc = (t.func + 4) >>> 0;
      cpu.gpr.fill(0);
      cpu.set(29, (t.stack + t.size) >>> 0);
      cpu.set(28, t.gp >>> 0);
      cpu.hi = 0; cpu.lo = 0;
    } else {
      cpu.pc = t.ctx.pc; cpu.npc = t.ctx.npc;
      cpu.hi = t.ctx.hi; cpu.lo = t.ctx.lo;
      cpu.gpr.set(t.ctx.gpr);
      cpu.fpr.set(t.ctx.fpr);
    }
    SCHED.current = id;
    k.currentThread = id;
  }
  function schedule() {
    if (SCHED.threads.length === 0) return;
    saveCurrent();
    const cur = SCHED.threads.shift();
    if (cur !== undefined) {
      const t = k.threads.get(cur);
      if (t && t.status !== 2) SCHED.threads.push(cur);
    }
    const next = SCHED.threads[0];
    if (next !== undefined) loadThread(next);
  }

  // --- Tabla de syscalls ---
  const H = {
    0x01: () => {},
    0x02: () => { k.vsync = 0; },
    0x04: () => { cpu.halted = true; },
    0x06: () => { throw new Error('LoadExecPS2: no implementado'); },
    0x07: () => { throw new Error('ExecPS2: no implementado'); },
    0x10: () => { k.nextId++; ret(k.nextId - 1); },
    0x11: () => ret(0),
    0x12: () => { k.nextId++; ret(k.nextId - 1); },
    0x13: () => ret(0),
    0x14: () => { k.intrMask |= (1 << (arg(0) & 15)); ret(1); },
    0x15: () => { k.intrMask &= ~(1 << (arg(0) & 15)); ret(1); },
    0x16: () => { k.intrMask |= (1 << (arg(0) & 15)); ret(1); },
    0x17: () => { k.intrMask &= ~(1 << (arg(0) & 15)); ret(1); },
    0x18: () => ret(0),
    0x19: () => ret(0),

    0x20: () => {
      const p = arg(0), id = k.nextId++;
      const t = { id, func: uword(p + 4), stack: uword(p + 8), size: uword(p + 12),
                  prio: word(p + 20), status: 0, gp: word(p + 0), ctx: null };
      k.threads.set(id, t);
      ret(id);
    },
    0x21: () => { k.threads.delete(arg(0)); ret(0); },
    0x22: () => {
      const id = arg(0), t = k.threads.get(id);
      if (!t) return ret(-1);
      t.status = 1;
      log('  StartThread(' + id + '): func=' + hx(t.func));
      if (!SCHED.threads.includes(id)) SCHED.threads.push(id);
      ret(id);
    },
    0x23: () => {
      const vivos = [...k.threads.values()].filter(t => t.status !== 2).length;
      if (vivos <= 1) { cpu.halted = true; log('  ExitThread: último hilo'); }
      else log('  ExitThread: quedan ' + (vivos - 1) + ' hilos');
    },
    0x24: () => { k.threads.delete(arg(0)); H[0x23](); },
    0x25: () => { const t = k.threads.get(arg(0)); if (t) t.status = 2; ret(0); },
    0x29: () => { const t = k.threads.get(arg(0)); if (t) t.prio = arg(1); ret(0); },
    0x2B: () => ret(0),
    0x2F: () => ret(k.currentThread),
    0x30: () => ret(0), 0x31: () => ret(0),
    0x32: () => { log('  SleepThread: ignorado (sin scheduler real)'); ret(0); },
    0x33: () => ret(0), 0x35: () => ret(0),
    0x37: () => ret(0), 0x39: () => ret(0), 0x3B: () => ret(0),
    0x3C: () => {
      const stack = arg(1), size = arg(2);
      k.sp = (stack === 0xFFFFFFFF) ? RAM_SIZE - size : stack + size;
      k.mainThreadId = k.nextId++;
      k.currentThread = k.mainThreadId;
      k.threads.set(k.mainThreadId, { id: k.mainThreadId, status: 1, prio: 0, func: 0,
                                      stack: k.sp, size, gp: 0, ctx: null });
      ret(k.mainThreadId);
    },
    0x3D: () => {
      const p = arg(0), size = arg(1);
      k.heapEnd = (p === 0xFFFFFFFF) ? k.sp : (p + size) >>> 0;
      ret(k.heapEnd);
    },
    0x3E: () => ret(k.heapEnd),

    0x40: () => {
      const p = arg(0), id = k.nextId++;
      const init = word(p + 8), count = word(p + 0), max = word(p + 4);
      const realInit = init !== 0 ? init : count;
      k.semas.set(id, { count: realInit, max: max || 1 });
      ret(id);
    },
    0x41: () => { k.semas.delete(arg(0)); ret(arg(0)); },
    0x42: () => { const s = k.semas.get(arg(0)); if (!s) return ret(-1);
      if (s.count < s.max) s.count++; ret(arg(0)); },
    0x43: () => H[0x42](),
    0x44: () => { const s = k.semas.get(arg(0)); if (!s) return ret(-1);
      if (s.count <= 0) { s.count--; log('  WaitSema(' + arg(0) + '): bloqueo simulado'); }
      else s.count--;
      ret(arg(0)); },
    0x45: () => { const s = k.semas.get(arg(0)); if (s && s.count > 0) { s.count--; ret(arg(0)); } else ret(-1); },
    0x46: () => H[0x45](),

    0x64: () => {},
    0x70: () => cpu.set64(2, k.imr),
    0x71: () => { k.imr = cpu.get64(4); },
    0x73: () => { k.vsync++; if (k.onVSync) k.onVSync(k.vsync); },
    0x74: () => {},
    0x76: () => ret(0),
    0x77: () => ret(0),
    0x78: () => ret(0),
    0x7B: () => { cpu.halted = true; log('  ExecOSD: terminando'); },
    0x7E: () => ret(0),
    0x7F: () => ret(RAM_SIZE),
  };

  function handler(c) {
    let n = c.get(3), irq = false;
    if (n < 0) { n = -n; irq = true; }
    const name = (SYSCALL_NAMES[n] || '?') + (irq ? ' (i)' : '');
    const args = [0, 1, 2, 3].map((i) => hx(arg(i))).join(' ');
    const f = H[n];
    if (!f) throw new Error('Syscall sin implementar: 0x' + n.toString(16) + ' ' + name + ' (a0..a3 = ' + args + ')');
    f();
    log('[syscall 0x' + n.toString(16) + ' ' + name + '] a0..a3 = ' + args + ' -> v0 = ' + hx(c.get(2)));
  }

  return {
    handler, HW, DMAC, schedule,
    reset() {
      Object.assign(k, {
        sp: 0, heapEnd: 0, imr: 0n, nextId: 1, mainThreadId: 1, currentThread: 1,
        intr: 0, intrMask: 0,
        dmacStat: 0, dmacCtrl: 0, dmacPcr: 0, dmacSqwc: 0,
        dmacRbsr: 0, dmacRbor: 0, dmacStadr: 0,
        gsPmode: 0, gsSmode1: 0, gsSmode2: 0, gsBgcolor: 0, gsCsr: 0, gsImr: 0,
        vif0Stat: 0, vif1Stat: 0, gifStat: 0,
        sifMscom: 0, sifSmcom: 0, sifMsflg: 0, sifSmflg: 0, sifCtrl: 0,
        vsync: 0,
      });
      k.semas.clear(); k.threads.clear();
      k.timers.forEach(t => { t.count = 0; t.mode = 0; t.comp = 0; t.hold = 0; });
      k.dmacCh.forEach(c => {
        c.chcr = 0; c.madr = 0; c.qwc = 0; c.tadr = 0;
        c.asr0 = 0; c.asr1 = 0; c.active = false; c.chainStack = [];
      });
      SCHED.threads.length = 0;
      SCHED.current = null;
    },
    state() { return k; },
    dmacState() {
      return {
        ch: k.dmacCh.map(c => ({ chcr: c.chcr, madr: c.madr, qwc: c.qwc, tadr: c.tadr, active: c.active })),
        stat: k.dmacStat, ctrl: k.dmacCtrl,
      };
    },
    tick(n) {
      for (let i = 0; i < 4; i++) k.timers[i].count = (k.timers[i].count + n) >>> 0;
      const offs = [HW.T0_COUNT, HW.T1_COUNT, HW.T2_COUNT, HW.T3_COUNT];
      for (let i = 0; i < 4; i++) hwWrite(offs[i], k.timers[i].count);
    },
    run(maxSteps) {
      const start = cpu.steps;
      let sinceSwitch = 0;
      while (!cpu.halted && (cpu.steps - start) < maxSteps) {
        cpu.step();
        sinceSwitch++;
        if (SCHED.threads.length > 1 && sinceSwitch >= SCHED.slice) {
          schedule();
          sinceSwitch = 0;
        }
      }
    },
  };
      }
