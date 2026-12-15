// Kernel HLE del EE con scheduler cooperativo, hardware simulado y hooks a GS/VU.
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
  DMAC_CTRL: 0x10000, DMAC_STAT: 0x10010, DMAC_PCR: 0x10020, DMAC_SQWC: 0x10030,
  DMAC_RBSR: 0x10040, DMAC_RBOR: 0x10050, DMAC_STADR: 0x10060,
  DMAC_CH0: 0x10080,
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

function createKernel(cpu, log) {
  const k = {
    sp: 0, heapEnd: 0, imr: 0n, nextId: 1, semas: new Map(), threads: new Map(),
    mainThreadId: 1, currentThread: 1,
    intr: 0, intrMask: 0,
    timers: [{count:0,mode:0,comp:0,hold:0},{count:0,mode:0,comp:0,hold:0},
             {count:0,mode:0,comp:0,hold:0},{count:0,mode:0,comp:0,hold:0}],
    dmacCh: Array.from({length:10}, () => ({madr:0,bcr:0,chcr:0,qwc:0})),
    dmacStat: 0, dmacCtrl: 0,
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

  function onHwWrite(off, v) {
    off &= (HW_SIZE - 1);
    if (off === HW.INTC_STAT) k.intr &= ~v;
    else if (off === HW.INTC_MASK) k.intrMask = v;
    else if (off === HW.DMAC_STAT) k.dmacStat &= ~v;
    else if (off === HW.DMAC_CTRL) k.dmacCtrl = v;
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
    else if (off >= HW.DMAC_CH0 && off < HW.DMAC_CH0 + 10 * 0x10) {
      const ch = ((off - HW.DMAC_CH0) / 0x10) | 0, reg = (off - HW.DMAC_CH0) % 0x10;
      const c = k.dmacCh[ch];
      if (reg === 0x0) c.madr = v;
      else if (reg === 0x4) c.bcr = v;
      else if (reg === 0x8) {
        c.chcr = v;
        if (v & 0x100) {
          log('  DMAC ch' + ch + ': START madr=' + hx(c.madr) + ' bcr=' + hx(c.bcr));
          k.dmacStat |= (1 << ch);
          c.chcr &= ~0x100;
        }
      }
    }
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
    handler, HW, schedule,
    reset() {
      Object.assign(k, {
        sp: 0, heapEnd: 0, imr: 0n, nextId: 1, mainThreadId: 1, currentThread: 1,
        intr: 0, intrMask: 0, dmacStat: 0, dmacCtrl: 0,
        gsPmode: 0, gsSmode1: 0, gsSmode2: 0, gsBgcolor: 0, gsCsr: 0, gsImr: 0,
        vif0Stat: 0, vif1Stat: 0, gifStat: 0,
        sifMscom: 0, sifSmcom: 0, sifMsflg: 0, sifSmflg: 0, sifCtrl: 0,
        vsync: 0,
      });
      k.semas.clear(); k.threads.clear();
      k.timers.forEach(t => { t.count = 0; t.mode = 0; t.comp = 0; t.hold = 0; });
      k.dmacCh.forEach(c => { c.madr = 0; c.bcr = 0; c.chcr = 0; c.qwc = 0; });
      SCHED.threads.length = 0;
      SCHED.current = null;
    },
    state() { return k; },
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
