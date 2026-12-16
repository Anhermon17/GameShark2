// Kernel HLE v10 — añade DIRECT/DIRECTHL (0x50/0x51) además de VIF1 UNPACK
// NLOOP + 16/8-bit + fix GIF 0x3000-0x3100.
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

const HW = {
  T0_COUNT: 0x00000, T1_COUNT: 0x00800, T2_COUNT: 0x01000, T3_COUNT: 0x01800,
  INTC_STAT: 0x0F000, INTC_MASK: 0x0F010,
  VIF0_STAT: 0x03800, VIF0_NUM: 0x03850, VIF0_BASE: 0x03890, VIF0_OFST: 0x038A0,
  VIF1_STAT: 0x03C00, VIF1_NUM: 0x03C50, VIF1_BASE: 0x03C90, VIF1_OFST: 0x03CA0,
  GIF_STAT: 0x03000,
  GS_PMODE: 0x12000, GS_BGCOLOR: 0x120E0, GS_CSR: 0x12040, GS_IMR: 0x12100,
  GS_DISPFB1: 0x12070, GS_DISPLAY1: 0x12080,
  SIF_MSCOM: 0x0F200, SIF_SMCOM: 0x0F210, SIF_MSFLG: 0x0F220, SIF_SMFLG: 0x0F230, SIF_CTRL: 0x0F240,
};

const DMAC = {
  CH_BASES: [0x08000, 0x09000, 0x0A000, 0x0B000, 0x0B400, 0x0C000, 0x0C400, 0x0C800, 0x0D000, 0x0D400],
  CTRL: 0x10000, STAT: 0x10010, PCR: 0x10020, SQWC: 0x10030,
  RBSR: 0x10040, RBOR: 0x10050, STADR: 0x10060,
};

const CHCR = { DIR_FROMMEM: 1, MOD_NORMAL: 0, MOD_CHAIN: 1, MOD_ILEAVE: 2, STR: 1 << 8 };
const TAG_ID = { REFE: 0, CNTS: 0, CNT: 1, NEXT: 2, REF: 3, REFS: 4, CALL: 5, RET: 6, END: 7 };

function createKernel(cpu, log) {
  log('[kernel_v10.js CARGADO — DIRECT/DIRECTHL + NLOOP + 16/8-bit UNPACK]');

  const k = {
    sp: 0, heapEnd: 0, imr: 0n, nextId: 1, semas: new Map(), threads: new Map(),
    mainThreadId: 1, currentThread: 1,
    intr: 0, intrMask: 0,
    timers: [{count:0},{count:0},{count:0},{count:0}],
    dmacCh: Array.from({length: 10}, () => ({
      chcr: 0, madr: 0, qwc: 0, tadr: 0, asr0: 0, asr1: 0,
      active: false, chainStack: [],
    })),
    dmacStat: 0, dmacCtrl: 0,
    gsPmode: 0, gsBgcolor: 0, gsCsr: 0, gsImr: 0,
    vif0Stat: 0, vif1Stat: 0, gifStat: 0,
    sifMscom: 0, sifSmcom: 0, sifMsflg: 0, sifSmflg: 0, sifCtrl: 0,
    vsync: 0, onVSync: null,
  };
  const SCHED = { slice: 5000, threads: [], current: null };
  const arg = (i) => cpu.get(4 + i);
  const ret = (v) => cpu.set(2, v);
  const hx = (v) => '0x' + hex(v);
  const word = (a) => cpu.dv.getInt32(cpu.phys(a, 4), true);
  const uword = (a) => cpu.dv.getUint32(cpu.phys(a, 4), true);

  const vif1 = {
    base: 0, ofst: 0, itop: 0, mode: 0, mask: 0, row: 0, col: 0, cycl: 0,
    nloop: 0,
    pendingUnpack: null,
    pendingDirect: null,
    pendingValueCommand: null,
  };

  function vif1ExecCommand(cmd) {
    const baseCmd = cmd & 0x7F;
    switch (baseCmd) {
      case 0x00: break;
      case 0x01: vif1.cycl = cmd; break;
      case 0x02: vif1.itop = cmd; break;
      case 0x03: vif1.mode = cmd & 3; break;
      case 0x04: vif1.mask = cmd; break;
      case 0x05: vif1.row = cmd; break;
      case 0x06: vif1.col = cmd; break;
      case 0x08: case 0x09: vif1.itop = cmd; break;
      case 0x10: log('  VIF1 FLUSH'); break;
      case 0x11: log('  VIF1 FLUSHEND'); break;
      case 0x13: {
        log('  VIF1 MSCAL');
        if (typeof VU1 !== 'undefined' && VU1.execLower) {
          for (let pc = 0; pc < 128; pc++) {
            const ins = VU1.memRead(pc * 4, 4);
            if (ins === 0) break;
            VU1.execLower(ins);
          }
        }
        break;
      }
      case 0x14: {
        log('  VIF1 MSCALF');
        if (typeof VU1 !== 'undefined' && VU1.execLower) {
          for (let pc = 0; pc < 128; pc++) {
            const ins = VU1.memRead((VU1.vi[1] + pc * 4) & (VU1.memSize - 1), 4);
            if (ins === 0) break;
            VU1.execLower(ins);
          }
        }
        break;
      }
      case 0x15: break;
      default: break;
    }
  }

  // --- UNPACK ---
  function vif1StartUnpack(cmd) {
    const flg = cmd & 3;
    const vn = (cmd >>> 2) & 3;
    const mask = (cmd >>> 4) & 1;
    const num = (cmd >>> 8) & 0xFF;
    const nloop = vif1.nloop === 0 ? 1 : vif1.nloop;
    const elemSize = flg === 0 ? 4 : (flg === 1 ? 2 : 1);
    const numElems = vn === 0 ? 1 : (vn === 1 ? 2 : (vn === 2 ? 3 : 4));
    const count = num === 0 ? 256 : num;
    const totalBytes = nloop * count * numElems * elemSize;
    const totalWords = Math.ceil(totalBytes / 4);
    const fmtName = ['S', 'V2', 'V3', 'V4'][vn] + '-' + [32, 16, 8][flg];
    vif1.pendingUnpack = {
      cmd, flg, vn, mask, num, nloop, elemSize, numElems, count,
      buf: [], remaining: totalWords, totalBytes, fmtName,
    };
    log('  VIF1 UNPACK start: cmd=' + hx(cmd) + ' (' + fmtName + ') NLOOP=' + nloop +
        ' NUM=' + count + ' mask=' + mask + ' → ' + totalBytes + ' bytes (' + totalWords + ' words)');
  }

  function vif1ExecUnpack() {
    const pu = vif1.pendingUnpack;
    if (!pu) return;
    const { nloop, elemSize, numElems, count, buf, vn, flg, fmtName } = pu;
    const src = buf;
    let srcOff = 0;
    if (typeof VU1 !== 'undefined' && VU1.mem) {
      for (let iter = 0; iter < nloop; iter++) {
        let addr = (vif1.base + vif1.ofst) & (VU1.memSize - 1);
        for (let v = 0; v < count; v++) {
          for (let e = 0; e < numElems; e++) {
            let val32;
            if (elemSize === 4) {
              val32 = (src[srcOff] | (src[srcOff+1] << 8) |
                       (src[srcOff+2] << 16) | (src[srcOff+3] << 24)) >>> 0;
              srcOff += 4;
            } else if (elemSize === 2) {
              const val16 = src[srcOff] | (src[srcOff+1] << 8);
              val32 = (val16 & 0x8000) ? ((val16 | 0xFFFF0000) >>> 0) : (val16 >>> 0);
              srcOff += 2;
            } else {
              const val8 = src[srcOff];
              val32 = (val8 & 0x80) ? ((val8 | 0xFFFFFF00) >>> 0) : (val8 >>> 0);
              srcOff += 1;
            }
            VU1.mem[(addr + e*4) & (VU1.memSize - 1)]     = val32 & 0xFF;
            VU1.mem[(addr + e*4 + 1) & (VU1.memSize - 1)] = (val32 >>> 8) & 0xFF;
            VU1.mem[(addr + e*4 + 2) & (VU1.memSize - 1)] = (val32 >>> 16) & 0xFF;
            VU1.mem[(addr + e*4 + 3) & (VU1.memSize - 1)] = (val32 >>> 24) & 0xFF;
          }
          addr = (addr + numElems * 4) & (VU1.memSize - 1);
        }
        vif1.ofst += count * numElems * 4;
      }
    }
    log('  VIF1 UNPACK done: ' + fmtName + ' ' + nloop + ' × ' + count + ' × ' + numElems +
        ' = ' + (nloop * count * numElems) + ' elems, ' + srcOff + ' bytes, ofst→' + hx(vif1.ofst));
    vif1.pendingUnpack = null;
  }

  // --- DIRECT / DIRECTHL ---
  // cmd = 0x50 (DIRECT) o 0x51 (DIRECTHL), num en bits 8-15
  // A continuación llegan `num` words que se escriben directamente en VU1.mem (32-bit LE) en BASE+OFST
  function vif1StartDirect(cmd) {
    const num = (cmd >>> 8) & 0xFF;
    const count = num === 0 ? 256 : num;
    vif1.pendingDirect = {
      cmd, count, buf: [], remaining: count,
      isHL: (cmd & 1) === 1,
    };
    log('  VIF1 DIRECT' + ((cmd & 1) ? 'HL' : '') + ' start: cmd=' + hx(cmd) +
        ' count=' + count + ' words (' + (count * 4) + ' bytes)');
  }

  function vif1ExecDirect() {
    const pd = vif1.pendingDirect;
    if (!pd) return;
    if (typeof VU1 !== 'undefined' && VU1.mem) {
      let addr = (vif1.base + vif1.ofst) & (VU1.memSize - 1);
      for (let i = 0; i < pd.buf.length; i++) {
        const w = pd.buf[i];
        VU1.mem[(addr + 0) & (VU1.memSize - 1)] = w & 0xFF;
        VU1.mem[(addr + 1) & (VU1.memSize - 1)] = (w >>> 8) & 0xFF;
        VU1.mem[(addr + 2) & (VU1.memSize - 1)] = (w >>> 16) & 0xFF;
        VU1.mem[(addr + 3) & (VU1.memSize - 1)] = (w >>> 24) & 0xFF;
        addr = (addr + 4) & (VU1.memSize - 1);
      }
      vif1.ofst += pd.buf.length * 4;
    }
    log('  VIF1 DIRECT' + (pd.isHL ? 'HL' : '') + ' done: ' + pd.buf.length +
        ' words → VU1.mem, ofst→' + hx(vif1.ofst));
    vif1.pendingDirect = null;
  }

  function vif1ReceiveWord(w) {
    if (vif1.pendingValueCommand !== null) {
      if (vif1.pendingValueCommand === 0x17) {
        vif1.base = w >>> 0; vif1.ofst = 0;
        log('  VIF1 BASE (cmd) = ' + hx(w));
      } else if (vif1.pendingValueCommand === 0x18) {
        vif1.ofst = w >>> 0;
        log('  VIF1 OFST (cmd) = ' + hx(w));
      }
      vif1.pendingValueCommand = null;
      return;
    }
    if (vif1.pendingUnpack) {
      vif1.pendingUnpack.buf.push(
        w & 0xFF, (w >>> 8) & 0xFF, (w >>> 16) & 0xFF, (w >>> 24) & 0xFF
      );
      vif1.pendingUnpack.remaining--;
      if (vif1.pendingUnpack.remaining <= 0) vif1ExecUnpack();
      return;
    }
    if (vif1.pendingDirect) {
      vif1.pendingDirect.buf.push(w >>> 0);
      vif1.pendingDirect.remaining--;
      if (vif1.pendingDirect.remaining <= 0) vif1ExecDirect();
      return;
    }
    const baseCmd = w & 0x7F;
    if (baseCmd >= 0x60) {
      vif1StartUnpack(w);
    } else if (baseCmd === 0x50 || baseCmd === 0x51) {
      vif1StartDirect(w);
    } else if (baseCmd === 0x17 || baseCmd === 0x18) {
      vif1.pendingValueCommand = baseCmd;
    } else {
      vif1ExecCommand(w);
    }
  }

  function dmacSendToPeripheral(ch, w0, w1, w2, w3) {
    if (ch === 2) {
      log('  GIF word 0x' + (w0>>>0).toString(16).padStart(8,'0'));
      log('  GIF word 0x' + (w1>>>0).toString(16).padStart(8,'0'));
      log('  GIF word 0x' + (w2>>>0).toString(16).padStart(8,'0'));
      log('  GIF word 0x' + (w3>>>0).toString(16).padStart(8,'0'));
      if (typeof GS !== 'undefined' && GS.writeGif) {
        GS.writeGif(0x60, w0); GS.writeGif(0x60, w1);
        GS.writeGif(0x60, w2); GS.writeGif(0x60, w3);
      }
    } else if (ch === 1) {
      vif1ReceiveWord(w0); vif1ReceiveWord(w1); vif1ReceiveWord(w2); vif1ReceiveWord(w3);
      k.vif1Stat = (k.vif1Stat + 1) >>> 0;
    }
  }

  function dmacTransfer(ch) {
    const c = k.dmacCh[ch];
    if (!c.active) return true;
    const chcr = c.chcr;
    const mode = (chcr >>> 2) & 3;
    const isChain = (mode === 1);
    if (!isChain) {
      const qwc = c.qwc;
      if (qwc === 0) { c.active = false; c.chcr &= ~CHCR.STR; k.dmacStat |= (1 << ch); return true; }
      const madr = c.madr;
      for (let i = 0; i < qwc; i++) {
        const base = madr + i * 16;
        dmacSendToPeripheral(ch,
          cpu.dv.getUint32(base + 0, true), cpu.dv.getUint32(base + 4, true),
          cpu.dv.getUint32(base + 8, true), cpu.dv.getUint32(base + 12, true));
      }
      c.madr = (madr + qwc * 16) >>> 0;
      c.qwc = 0;
      c.active = false; c.chcr &= ~CHCR.STR; k.dmacStat |= (1 << ch);
      log('  DMAC ch' + ch + ': normal completada, QWC=' + qwc);
      return true;
    }
    const tagAddr = (c.tadr !== 0 ? c.tadr : c.madr) >>> 0;
    const tagLo = cpu.dv.getUint32(tagAddr, true);
    const tagHi = cpu.dv.getUint32(tagAddr + 4, true);
    const qwc = tagLo & 0xFFFF, id = (tagLo >>> 28) & 7, irq = (tagLo >>> 31) & 1, addr = tagHi;
    log('  DMAC ch' + ch + ' chain: tag@' + hx(tagAddr) + ' QWC=' + qwc + ' ID=' + id + ' ADDR=' + hx(addr));
    const transferFrom = (dataAddr, count) => {
      for (let i = 0; i < count; i++) {
        const base = dataAddr + i * 16;
        dmacSendToPeripheral(ch,
          cpu.dv.getUint32(base + 0, true), cpu.dv.getUint32(base + 4, true),
          cpu.dv.getUint32(base + 8, true), cpu.dv.getUint32(base + 12, true));
      }
    };
    switch (id) {
      case TAG_ID.END:
        c.active = false; c.chcr &= ~CHCR.STR; k.dmacStat |= (1 << ch);
        if (irq) k.intr |= (1 << ch); return true;
      case TAG_ID.CNT:
        if (qwc > 0) { transferFrom(c.madr, qwc); c.madr = (c.madr + qwc * 16) >>> 0; }
        c.tadr = addr; break;
      case TAG_ID.NEXT:
        if (qwc > 0) { transferFrom(addr, qwc); c.tadr = (addr + qwc * 16) >>> 0; }
        else c.tadr = addr; break;
      case TAG_ID.REF: case TAG_ID.REFS:
        if (qwc > 0) transferFrom(addr, qwc);
        if (id === TAG_ID.REF) c.tadr = (addr + qwc * 16) >>> 0;
        else { if (c.chainStack.length > 0) c.tadr = c.chainStack.pop();
               else { c.active = false; c.chcr &= ~CHCR.STR; return true; } }
        break;
      case TAG_ID.CALL: c.chainStack.push((tagAddr + 16) >>> 0); c.tadr = addr; break;
      case TAG_ID.RET:
        if (c.chainStack.length > 0) c.tadr = c.chainStack.pop();
        else { c.active = false; c.chcr &= ~CHCR.STR; k.dmacStat |= (1 << ch); return true; }
        break;
      case TAG_ID.REFE:
        if (qwc > 0) transferFrom(addr, qwc);
        c.active = false; c.chcr &= ~CHCR.STR; k.dmacStat |= (1 << ch);
        if (irq) k.intr |= (1 << ch); return true;
      default: c.active = false; c.chcr &= ~CHCR.STR; return true;
    }
    return false;
  }

  function onHwWrite(off, v) {
    off &= (HW_SIZE - 1);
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
          }
        } else if (rel === 0x10) c.madr = v >>> 0;
        else if (rel === 0x20) c.qwc = v >>> 0;
        else if (rel === 0x30) c.tadr = v >>> 0;
        else if (rel === 0x40) c.asr0 = v >>> 0;
        else if (rel === 0x50) c.asr1 = v >>> 0;
        return;
      }
    }
    if (off === DMAC.CTRL) { k.dmacCtrl = v >>> 0; return; }
    if (off === DMAC.STAT) { k.dmacStat &= ~v; return; }

    if (off === HW.VIF1_NUM)  { vif1.nloop = v & 0xFF; log('  VIF1_NUM (NLOOP) = ' + vif1.nloop); return; }
    if (off === HW.VIF1_BASE) { vif1.base = v >>> 0; vif1.ofst = 0; log('  VIF1_BASE = ' + hx(v)); return; }
    if (off === HW.VIF1_OFST) { vif1.ofst = v >>> 0; log('  VIF1_OFST = ' + hx(v)); return; }

    if (off === HW.INTC_STAT) k.intr &= ~v;
    else if (off === HW.INTC_MASK) k.intrMask = v;
    else if (off === HW.GS_CSR) k.gsCsr = v;
    else if (off === HW.GS_IMR) k.gsImr = v;
    else if (off === HW.GS_PMODE) k.gsPmode = v;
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

  const origWrite32 = cpu.write32.bind(cpu);
  cpu.write32 = function (addr, v) {
    const r = this.region(addr);
    if (r.kind === 'hw') {
      if (r.off >= 0x3000 && r.off < 0x3100) {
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
    t.ctx = { pc: cpu.pc, npc: cpu.npc, hi: cpu.hi, lo: cpu.lo,
              gpr: cpu.gpr.slice(), fpr: cpu.fpr.slice() };
  }
  function loadThread(id) {
    const t = k.threads.get(id);
    if (!t) return;
    if (!t.ctx) {
      cpu.pc = t.func >>> 0; cpu.npc = (t.func + 4) >>> 0;
      cpu.gpr.fill(0);
      cpu.set(29, (t.stack + t.size) >>> 0); cpu.set(28, t.gp >>> 0);
      cpu.hi = 0; cpu.lo = 0;
    } else {
      cpu.pc = t.ctx.pc; cpu.npc = t.ctx.npc;
      cpu.hi = t.ctx.hi; cpu.lo = t.ctx.lo;
      cpu.gpr.set(t.ctx.gpr); cpu.fpr.set(t.ctx.fpr);
    }
    SCHED.current = id; k.currentThread = id;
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
    0x01: () => {}, 0x02: () => { k.vsync = 0; },
    0x04: () => { cpu.halted = true; },
    0x06: () => { throw new Error('LoadExecPS2: no implementado'); },
    0x07: () => { throw new Error('ExecPS2: no implementado'); },
    0x10: () => { k.nextId++; ret(k.nextId - 1); }, 0x11: () => ret(0),
    0x12: () => { k.nextId++; ret(k.nextId - 1); }, 0x13: () => ret(0),
    0x14: () => { k.intrMask |= (1 << (arg(0) & 15)); ret(1); },
    0x15: () => { k.intrMask &= ~(1 << (arg(0) & 15)); ret(1); },
    0x16: () => { k.intrMask |= (1 << (arg(0) & 15)); ret(1); },
    0x17: () => { k.intrMask &= ~(1 << (arg(0) & 15)); ret(1); },
    0x18: () => ret(0), 0x19: () => ret(0),
    0x20: () => {
      const p = arg(0), id = k.nextId++;
      const t = { id, func: uword(p + 4), stack: uword(p + 8), size: uword(p + 12),
                  prio: word(p + 20), status: 0, gp: word(p + 0), ctx: null };
      k.threads.set(id, t); ret(id);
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
    },
    0x24: () => { k.threads.delete(arg(0)); H[0x23](); },
    0x25: () => { const t = k.threads.get(arg(0)); if (t) t.status = 2; ret(0); },
    0x29: () => { const t = k.threads.get(arg(0)); if (t) t.prio = arg(1); ret(0); },
    0x2B: () => ret(0), 0x2F: () => ret(k.currentThread),
    0x30: () => ret(0), 0x31: () => ret(0),
    0x32: () => { log('  SleepThread: ignorado'); ret(0); },
    0x33: () => ret(0), 0x35: () => ret(0),
    0x37: () => ret(0), 0x39: () => ret(0), 0x3B: () => ret(0),
    0x3C: () => {
      const stack = arg(1), size = arg(2);
      k.sp = (stack === 0xFFFFFFFF) ? RAM_SIZE - size : stack + size;
      k.mainThreadId = k.nextId++; k.currentThread = k.mainThreadId;
      k.threads.set(k.mainThreadId, { id: k.mainThreadId, status: 1, prio: 0, func: 0,
                                      stack: k.sp, size, gp: 0, ctx: null });
      ret(k.mainThreadId);
    },
    0x3D: () => { const p = arg(0), size = arg(1); k.heapEnd = (p === 0xFFFFFFFF) ? k.sp : (p + size) >>> 0; ret(k.heapEnd); },
    0x3E: () => ret(k.heapEnd),
    0x40: () => {
      const p = arg(0), id = k.nextId++;
      const init = word(p + 8), count = word(p + 0), max = word(p + 4);
      const realInit = init !== 0 ? init : count;
      k.semas.set(id, { count: realInit, max: max || 1 }); ret(id);
    },
    0x41: () => { k.semas.delete(arg(0)); ret(arg(0)); },
    0x42: () => { const s = k.semas.get(arg(0)); if (!s) return ret(-1); if (s.count < s.max) s.count++; ret(arg(0)); },
    0x43: () => H[0x42](),
    0x44: () => { const s = k.semas.get(arg(0)); if (!s) return ret(-1);
      if (s.count <= 0) { s.count--; log('  WaitSema(' + arg(0) + '): bloqueo simulado'); } else s.count--;
      ret(arg(0)); },
    0x45: () => { const s = k.semas.get(arg(0)); if (s && s.count > 0) { s.count--; ret(arg(0)); } else ret(-1); },
    0x46: () => H[0x45](),
    0x64: () => {}, 0x70: () => cpu.set64(2, k.imr), 0x71: () => { k.imr = cpu.get64(4); },
    0x73: () => { k.vsync++; if (k.onVSync) k.onVSync(k.vsync); },
    0x74: () => {}, 0x76: () => ret(0), 0x77: () => ret(0), 0x78: () => ret(0),
    0x7B: () => { cpu.halted = true; log('  ExecOSD: terminando'); },
    0x7E: () => ret(0), 0x7F: () => ret(RAM_SIZE),
  };

  function handler(c) {
    let n = c.get(3), irq = false;
    if (n < 0) { n = -n; irq = true; }
    const name = (SYSCALL_NAMES[n] || '?') + (irq ? ' (i)' : '');
    const args = [0, 1, 2, 3].map((i) => hx(arg(i))).join(' ');
    const f = H[n];
    if (!f) throw new Error('Syscall sin implementar: 0x' + n.toString(16) + ' ' + name);
    f();
    log('[syscall 0x' + n.toString(16) + ' ' + name + '] a0..a3 = ' + args + ' -> v0 = ' + hx(c.get(2)));
  }

  return {
    handler, HW, DMAC, schedule,
    version: 'v10',
    reset() {
      Object.assign(k, {
        sp: 0, heapEnd: 0, imr: 0n, nextId: 1, mainThreadId: 1, currentThread: 1,
        intr: 0, intrMask: 0, dmacStat: 0, dmacCtrl: 0,
        gsPmode: 0, gsBgcolor: 0, gsCsr: 0, gsImr: 0,
        vif0Stat: 0, vif1Stat: 0, gifStat: 0,
        sifMscom: 0, sifSmcom: 0, sifMsflg: 0, sifSmflg: 0, sifCtrl: 0, vsync: 0,
      });
      k.semas.clear(); k.threads.clear();
      k.timers.forEach(t => { t.count = 0; });
      k.dmacCh.forEach(c => {
        c.chcr = 0; c.madr = 0; c.qwc = 0; c.tadr = 0;
        c.asr0 = 0; c.asr1 = 0; c.active = false; c.chainStack = [];
      });
      SCHED.threads.length = 0; SCHED.current = null;
      vif1.base = 0; vif1.ofst = 0; vif1.itop = 0; vif1.mode = 0;
      vif1.nloop = 0; vif1.pendingUnpack = null;
      vif1.pendingDirect = null; vif1.pendingValueCommand = null;
      if (typeof VU1 !== 'undefined' && VU1.mem) VU1.mem.fill(0);
    },
    state() { return k; },
    dmacState() {
      return { ch: k.dmacCh.map(c => ({ chcr: c.chcr, madr: c.madr, qwc: c.qwc, tadr: c.tadr, active: c.active })),
               stat: k.dmacStat, ctrl: k.dmacCtrl };
    },
    tick(n) { for (let i = 0; i < 4; i++) k.timers[i].count = (k.timers[i].count + n) >>> 0; },
    run(maxSteps) {
      const start = cpu.steps;
      let sinceSwitch = 0;
      while (!cpu.halted && (cpu.steps - start) < maxSteps) {
        cpu.step(); sinceSwitch++;
        if (SCHED.threads.length > 1 && sinceSwitch >= SCHED.slice) { schedule(); sinceSwitch = 0; }
      }
    },
  };
        }
