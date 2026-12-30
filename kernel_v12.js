// Kernel HLE v12.14 — SIF register/callsite tracing + EE table read tracing
const SYSCALL_NAMES = {
  0x01:'ResetEE',0x02:'SetGsCrt',0x04:'Exit',0x06:'LoadExecPS2',0x07:'ExecPS2',
  0x10:'AddIntcHandler',0x11:'RemoveIntcHandler',0x12:'AddDmacHandler',0x13:'RemoveDmacHandler',
  0x14:'EnableIntc',0x15:'DisableIntc',0x16:'EnableDmac',0x17:'DisableDmac',
  0x18:'ReferIntcHandler',0x19:'ReferDmacHandler',
  0x20:'CreateThread',0x21:'DeleteThread',0x22:'StartThread',0x23:'ExitThread',0x24:'ExitDeleteThread',
  0x25:'TerminateThread',0x29:'ChangeThreadPriority',0x2B:'RotateThreadReadyQueue',0x2F:'GetThreadId',
  0x30:'ReferThreadStatus',0x31:'iReferThreadStatus',0x32:'SleepThread',0x33:'WakeupThread',
  0x35:'CancelWakeupThread',0x37:'SuspendThread',0x39:'ResumeThread',0x3B:'JoinThread',
  0x3C:'InitMainThread',0x3D:'InitHeap',0x3E:'EndOfHeap',
  0x40:'CreateSema',0x41:'DeleteSema',0x42:'SignalSema',0x43:'iSignalSema',
  0x44:'WaitSema',0x45:'PollSema',0x46:'iPollSema',
  0x4A:'SetOsdConfigParam',0x4B:'GetOsdConfigParam',0x5B:'GetEntryAddress',0x64:'FlushCache',0x6B:'SifStopDma',
  0x70:'GsGetIMR',0x71:'GsPutIMR',0x72:'iGsGetIMR',0x73:'SetVSyncFlag',
  0x74:'SetSyscall',0x75:'_print',
  0x76:'SifDmaStat',0x77:'SifSetDma',0x78:'SifSetDChain',0x79:'SifSetReg',0x7A:'SifGetReg',
  0x7B:'ExecOSD',0x7C:'Deci2Call',0x7D:'PSMode',0x7E:'MachineType',0x7F:'GetMemorySize',
};
const HW = {
  T0_COUNT:0x00000,T1_COUNT:0x00800,T2_COUNT:0x01000,T3_COUNT:0x01800,
  INTC_STAT:0x0F000,INTC_MASK:0x0F010,
  VIF0_STAT:0x03800,VIF0_NUM:0x03850,VIF0_BASE:0x03890,VIF0_OFST:0x038A0,
  VIF1_STAT:0x03C00,VIF1_NUM:0x03C50,VIF1_BASE:0x03C90,VIF1_OFST:0x03CA0,
  GIF_STAT:0x03000,GS_PMODE:0x12000,GS_BGCOLOR:0x120E0,GS_CSR:0x13000,GS_IMR:0x13010,
  GS_DISPFB1:0x12070,GS_DISPLAY1:0x12080,
  SIF_MSCOM:0x0F200,SIF_SMCOM:0x0F210,SIF_MSFLG:0x0F220,SIF_SMFLG:0x0F230,SIF_CTRL:0x0F240,
};
const DMAC = {
  CH_BASES:[0x08000,0x09000,0x0A000,0x0B000,0x0B400,0x0C000,0x0C400,0x0C800,0x0D000,0x0D400],
  CTRL:0x10000,STAT:0x10010,PCR:0x10020,SQWC:0x10030,RBSR:0x10040,RBOR:0x10050,STADR:0x10060,
};
const CHCR = { DIR_FROMMEM:1, MOD_NORMAL:0, MOD_CHAIN:1, MOD_ILEAVE:2, STR:1<<8 };
const TH = { RUN:0, READY:1, WAIT:2, SLEEP:3, SUSP:4, ZOMBIE:5 };

function createKernel(cpu, log) {
  log('[kernel_v12.11 — SIF DMA lifecycle + VIF/GIF telemetry]');
  const k = {
    sp:0,heapEnd:0,imr:0n,nextId:1,semas:new Map(),threads:new Map(),
    mainThreadId:1,currentThread:1,intr:0,intrMask:0,dmacMask:0,ioPending:null,
    timers:[{count:0},{count:0},{count:0},{count:0}],
    dmacCh:Array.from({length:10},()=>({chcr:0,madr:0,qwc:0,tadr:0,asr0:0,asr1:0,active:false,chainStack:[]})),
    dmacStat:0,dmacCtrl:0,gsPmode:0,gsBgcolor:0,gsCsr:0,gsImr:0,
    vif0Stat:0,vif1Stat:0,gifStat:0,sifMscom:0,sifSmcom:0,sifMsflg:0,sifSmflg:0,sifCtrl:0,
    sifRegs:{3:0,4:0x60000}, sifSysRegs:{0:0,1:0,2:1},
    sifDChainEnabled:false,
    hwStats:{dmacStarts:Array(10).fill(0),dmacTags:Array(10).fill(0),dmacQwc:Array(10).fill(0),dmacWords:Array(10).fill(0),vif1Words:0,vif1Commands:0,vif1UnpackCommands:0,vif1MpgWords:0,vif1Mscal:0,vu1Runs:0},
    vsync:0,onVSync:null,stepsPerVSync:200000,padProvider:null,nextVSync:0,
    idle:false,idleTicks:0,inIntr:false,vsFlag1:0,vsFlag2:0,sifDma:new Map(),osd:0x34010,
  };
  const SCHED = { slice:5000, ready:[], sleeping:new Map(), waiting:new Map(), current:null };
  const arg = (i) => cpu.get(4 + i), ret = (v) => cpu.set(2, v), hx = (v) => '0x' + hex(v);
  const word = (a) => cpu.dv.getInt32(cpu.phys(a, 4), true);
  const uword = (a) => cpu.dv.getUint32(cpu.phys(a, 4), true);

  function saveCurrent() {
    if (!SCHED.current) return;
    const t = k.threads.get(SCHED.current);
    if (!t) return;
    t.ctx = {
      pc:cpu.pc,npc:cpu.npc,hi:cpu.hi,lo:cpu.lo,hi1:cpu.hi1,lo1:cpu.lo1,sa:cpu.sa,
      facc:cpu.facc,fpcond:cpu.fpcond,gpr:cpu.gpr.slice(),fpr:cpu.fpr.slice(),
    };
  }
  function loadThread(id) {
    const t = k.threads.get(id);
    if (!t) return;
    if (!t.ctx) {
      cpu.pc = t.func >>> 0; cpu.npc = (t.func + 4) >>> 0; cpu.gpr.fill(0);
      cpu.set(29, (t.stack + t.size) >>> 0); cpu.set(28, t.gp >>> 0); cpu.set(4, t.arg | 0);
      cpu.write32(0x80000310, 0x24030023); cpu.write32(0x80000314, 0x0000000C); cpu.write32(0x80000318, 0);
      cpu.set(31, 0x80000310 | 0); cpu.hi = 0; cpu.lo = 0;
    } else {
      cpu.pc = t.ctx.pc; cpu.npc = t.ctx.npc; cpu.hi = t.ctx.hi; cpu.lo = t.ctx.lo;
      cpu.gpr.set(t.ctx.gpr); cpu.fpr.set(t.ctx.fpr);
      cpu.hi1 = t.ctx.hi1; cpu.lo1 = t.ctx.lo1; cpu.sa = t.ctx.sa; cpu.facc = t.ctx.facc; cpu.fpcond = t.ctx.fpcond;
    }
    SCHED.current = id; k.currentThread = id; t.status = TH.RUN;
  }
  function pickNext() {
    if (!SCHED.ready.length) return null;
    SCHED.ready.sort((a, b) => (k.threads.get(a)?.prio ?? 99) - (k.threads.get(b)?.prio ?? 99));
    return SCHED.ready[0];
  }
  function schedule() {
    saveCurrent();
    const cur = SCHED.current;
    if (cur) {
      const t = k.threads.get(cur);
      if (t && t.status === TH.RUN && !SCHED.ready.includes(cur)) SCHED.ready.push(cur);
      SCHED.current = null;
    }
    const next = pickNext();
    if (next !== null) {
      SCHED.ready = SCHED.ready.filter((id) => id !== next);
      loadThread(next); k.idle = false; k.idleTicks = 0;
    } else k.idle = true;
  }
  function makeReady(id) {
    const t = k.threads.get(id);
    if (!t) return;
    if (t.status === TH.WAIT || t.status === TH.SLEEP || t.status === TH.SUSP) t.status = TH.READY;
    if (!SCHED.ready.includes(id) && t.status !== TH.ZOMBIE) SCHED.ready.push(id);
  }
  function wakeBySema(semaId) {
    for (const [id, w] of SCHED.waiting) {
      if (w.semaId === semaId) {
        SCHED.waiting.delete(id); makeReady(id);
        const wt = k.threads.get(id);
        if (wt?.ctx) { wt.ctx.gpr[2 * 4] = semaId; wt.ctx.gpr[2 * 4 + 1] = 0; }
        return true;
      }
    }
    return false;
  }
  function wakeByVSync() {
    for (const [id, s] of [...SCHED.sleeping]) {
      if (s.wakeAt <= k.vsync) { SCHED.sleeping.delete(id); makeReady(id); }
    }
  }

  const vif = {};
  const vifReset = () => Object.assign(vif, { left:0, sink:null, cl:1, wl:1, base:0, ofst:0, tops:0, dbf:0 });
  vifReset();
  const take = (n, fn) => { vif.left = n; vif.sink = fn; };
  function unpack(cmd, num, imm) {
    k.hwStats.vif1UnpackCommands++;
    const vn = ((cmd >>> 2) & 3) + 1, bits = 32 >>> (cmd & 3), n = num || 256;
    if (bits < 8) throw new Error('VIF V4-5 no implementado');
    const addr = (imm & 0x3FF) + (imm & 0x8000 ? vif.tops : 0), usn = imm & 0x4000;
    const words = Math.ceil((n * vn * bits) / 32), buf = new DataView(new ArrayBuffer(words * 4));
    let i = 0;
    take(words, (w) => {
      buf.setUint32(i++ * 4, w, true);
      if (i < words) return;
      for (let v = 0; v < n; v++) {
        const q = vif.cl >= vif.wl ? addr + vif.cl * ((v / vif.wl) | 0) + (v % vif.wl) : addr + v;
        for (let c = 0; c < 4; c++) {
          const e = vn === 1 ? 0 : c;
          if (e >= vn) continue;
          const o = (v * vn + e) * (bits / 8);
          if (o + (bits / 8) > buf.byteLength) continue;
          const val = bits === 32 ? buf.getUint32(o, true)
            : bits === 16 ? (usn ? buf.getUint16(o, true) : buf.getInt16(o, true))
            : (usn ? buf.getUint8(o) : buf.getInt8(o));
          if (typeof VU1 !== 'undefined') VU1.memWrite(q * 16 + c * 4, val >>> 0, 4);
        }
      }
    });
  }
  function vif1ReceiveWord(w) {
    k.hwStats.vif1Words++;
    if (vif.left) { vif.left--; vif.sink(w >>> 0); return; }
    k.hwStats.vif1Commands++;
    const cmd = (w >>> 24) & 0x7F, num = (w >>> 16) & 0xFF, imm = w & 0xFFFF;
    if (cmd >= 0x60) return unpack(cmd, num, imm);
    switch (cmd) {
      case 0x00: case 0x04: case 0x05: case 0x06: case 0x07: case 0x10: case 0x11: case 0x13: break;
      case 0x01: vif.cl = imm & 0xFF; vif.wl = imm >>> 8; break;
      case 0x02: vif.ofst = imm & 0x3FF; vif.tops = vif.base; vif.dbf = 0; break;
      case 0x03: vif.base = imm & 0x3FF; break;
      case 0x14: case 0x15: case 0x17:
        if (typeof VU1 !== 'undefined') {
          VU1.top = vif.tops; vif.dbf ^= 1; vif.tops = vif.base + vif.dbf * vif.ofst;
          k.hwStats.vif1Mscal++;
          VU1.run(cmd === 0x17 ? VU1.pc : imm, 65536);
          k.hwStats.vu1Runs++;
        }
        break;
      case 0x20: take(1, () => {}); break;
      case 0x30: case 0x31: take(4, () => {}); break;
      case 0x4A: {
        let at = imm * 8;
        take((num || 256) * 2, (x) => {
          if (typeof VU1 !== 'undefined' && VU1.microDv) {
            VU1.microDv.setUint32(at % VU1.micro.length, x, true);
            k.hwStats.vif1MpgWords++;
            at += 4;
          }
        });
        break;
      }
      case 0x50: case 0x51: take((imm || 65536) * 4, (x) => { if (typeof GS !== 'undefined') GS.writeGif(0x60, x); }); break;
      default: throw new Error('VIFcode no implementado: 0x' + cmd.toString(16));
    }
  }
  function dmacSendToPeripheral(ch, ...words) {
    k.hwStats.dmacWords[ch] += words.length;
    if (ch === 2 && typeof GS !== 'undefined') for (const w of words) GS.writeGif(0x60, w);
    else if (ch === 1) words.forEach((w) => vif1ReceiveWord(w));
  }
  function dmacTransfer(ch) {
    const c = k.dmacCh[ch];
    k.hwStats.dmacStarts[ch]++;
    if (!c.active) return true;
    const mode = (c.chcr >>> 2) & 3, isChain = (mode === 1);
    const fail = (message) => {
      log('  DMAC ch' + ch + ': transferencia cancelada (' + message + ')');
      c.active = false; c.chcr &= ~CHCR.STR; k.dmacStat |= (1 << ch);
      return true;
    };
    if (!isChain) {
      const qwc = c.qwc >>> 0;
      k.hwStats.dmacQwc[ch] += qwc;
      if (qwc === 0) { c.active = false; c.chcr &= ~CHCR.STR; k.dmacStat |= (1 << ch); return true; }
      const madr = (c.madr & 0x1FFFFFF0) >>> 0;
      const bytes = qwc * 16;
      if (qwc > 0xFFFF || madr + bytes > RAM_SIZE) return fail('MADR/QWC fuera de RAM');
      for (let i = 0; i < qwc; i++) {
        const base = madr + i * 16;
        dmacSendToPeripheral(ch,
          cpu.dv.getUint32(base, true), cpu.dv.getUint32(base + 4, true),
          cpu.dv.getUint32(base + 8, true), cpu.dv.getUint32(base + 12, true));
      }
      c.madr = (c.madr + bytes) >>> 0; c.qwc = 0; c.active = false; c.chcr &= ~CHCR.STR; k.dmacStat |= (1 << ch);
      log('  DMAC ch' + ch + ': normal completada, QWC=' + qwc);
      return true;
    }
    const tag = (c.tadr & 0x1FFFFFF0) >>> 0;
    if (tag + 16 > RAM_SIZE) return fail('TADR fuera de RAM');
    const lo = cpu.dv.getUint32(tag, true), addr = cpu.dv.getUint32(tag + 4, true) & 0x1FFFFFF0;
    const qwc = lo & 0xFFFF, id = (lo >>> 28) & 7, next = tag + 16;
    k.hwStats.dmacTags[ch]++;
    k.hwStats.dmacQwc[ch] += qwc;
    const data = (id === 0 || id === 3 || id === 4) ? addr : next;
    if (data + qwc * 16 > RAM_SIZE) return fail('área de datos de cadena fuera de RAM');
    if (ch === 1 && (c.chcr & 0x40)) {
      vif1ReceiveWord(cpu.dv.getUint32(tag + 8, true));
      vif1ReceiveWord(cpu.dv.getUint32(tag + 12, true));
    }
    for (let i = 0; i < qwc * 16; i += 16)
      dmacSendToPeripheral(ch, ...[0, 4, 8, 12].map((o) => cpu.dv.getUint32(data + i + o, true)));
    let end = id === 0 || id === 7 || !!((lo >>> 31) && (c.chcr & 0x80));
    if (id === 1) c.tadr = next + qwc * 16;
    else if (id === 2) c.tadr = addr;
    else if (id === 3 || id === 4) c.tadr = next;
    else if (id === 5) { c.chainStack.push(next + qwc * 16); c.tadr = addr; }
    else if (id === 6) { if (c.chainStack.length) c.tadr = c.chainStack.pop(); else end = true; }
    if (end) { c.active = false; c.chcr &= ~CHCR.STR; k.dmacStat |= (1 << ch); }
    return end;
  }
  function onHwWrite(off, v) {
    off &= (HW_SIZE - 1);
    for (let ch = 0; ch < 10; ch++) {
      const base = DMAC.CH_BASES[ch];
      if (off >= base && off < base + 0x60) {
        const c = k.dmacCh[ch], rel = off - base;
        if (rel === 0x00) {
          c.chcr = v >>> 0;
          if (v & CHCR.STR) {
            c.active = true;
            log('  DMAC ch' + ch + ': START CHCR=' + hx(v) + ' MADR=' + hx(c.madr) + ' QWC=' + hx(c.qwc));
            let done = false, iter = 0;
            while (!done && iter < 65536) { done = dmacTransfer(ch); iter++; }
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
      if (r.off >= 0x6000 && r.off < 0x6010) {
        if (typeof GS !== 'undefined' && GS.writeGif) GS.writeGif(0x60, v);
      } else if (r.off >= 0x12000 && r.off < 0x14000) {
        if (typeof GS !== 'undefined' && GS.writePriv) GS.writePriv(r.off - 0x12000, v);
        onHwWrite(r.off, v);
      } else onHwWrite(r.off, v);
    }
    origWrite32(addr, v);
  };

  const origRead32 = cpu.read32.bind(cpu);
  cpu.read32 = function (addr) {
    const a = (addr >>> 0) & 0x1FFFFFFF;
    if (a >= 0x10000000 && a < 0x12002000) {
      if (a === 0x12001000) return typeof GS !== 'undefined' ? (GS.csr >>> 0) : 0;
      if (a === 0x1000F000) return k.intr >>> 0;
      if (a === 0x1000E010) return ((k.dmacStat & 0x3FF) | (k.dmacMask << 16)) >>> 0;
      if (a < 0x10002000 && (a & 0x7FF) === 0) return (cpu.steps >>> 1) & 0xFFFF;
    }
    return origRead32(addr);
  };

  const userSys = {}, userRet = [];
  let sifTraceCount = 0;
  const H = {
    0x01: () => ret(0),
    0x02: () => { log('  SetGsCrt: interlace=' + arg(0) + ' mode=' + arg(1) + ' ffmd=' + arg(2)); k.vsync = 0; ret(0); },
    0x04: () => { cpu.halted = true; ret(0); },
    0x05: () => ret(0),
    0x06: () => { throw new Error('LoadExecPS2: no implementado'); },
    0x07: () => {
      const entry = arg(0) >>> 0;
      cpu.pc = entry; cpu.npc = (entry + 4) >>> 0;
      cpu.set(28, arg(1)); cpu.set(4, arg(2)); cpu.set(5, arg(3));
      cpu.write32(0x80000320, 0x24030004); cpu.write32(0x80000324, 0x0000000C); cpu.write32(0x80000328, 0);
      cpu.set(31, 0x80000320 | 0);
    },
    0x10: () => { const id = k.nextId++; intc.push({ id, cause: arg(0), fn: arg(1) >>> 0, arg: arg(3), gp: cpu.get(28) }); ret(id); },
    0x11: () => { const i = intc.findIndex((h) => h.id === arg(1)); if (i >= 0) intc.splice(i, 1); ret(0); },
    0x12: () => ret(k.nextId++),
    0x13: () => ret(0),
    0x14: () => { k.intrMask |= (1 << (arg(0) & 15)); ret(1); },
    0x15: () => { k.intrMask &= ~(1 << (arg(0) & 15)); ret(1); },
    0x16: () => { k.dmacMask |= (1 << (arg(0) & 15)); ret(1); },
    0x17: () => { k.dmacMask &= ~(1 << (arg(0) & 15)); ret(1); },
    0x18: () => ret(0), 0x19: () => ret(0),
    0x20: () => {
      const p = arg(0), id = k.nextId++;
      k.threads.set(id, {
        id, func: uword(p + 4), stack: uword(p + 8), size: uword(p + 12),
        gp: word(p + 16), prio: word(p + 20), status: TH.READY, ctx: null, joinTarget: null,
      });
      ret(id);
    },
    0x21: () => {
      const id = arg(0); k.threads.delete(id);
      SCHED.ready = SCHED.ready.filter((x) => x !== id);
      SCHED.waiting.delete(id); SCHED.sleeping.delete(id); ret(id);
    },
    0x22: () => {
      const id = arg(0), t = k.threads.get(id);
      if (!t) return ret(-1);
      t.arg = arg(1); t.status = TH.READY;
      if (!SCHED.ready.includes(id)) SCHED.ready.push(id);
      ret(id);
    },
    0x23: () => {
      const cur = SCHED.current, t = k.threads.get(cur);
      if (t) t.status = TH.ZOMBIE;
      for (const [id, th] of k.threads) {
        if (th.status === TH.WAIT && th.joinTarget === cur) {
          th.joinTarget = null; k.threads.delete(cur); makeReady(id);
        }
      }
      SCHED.current = null;
      if ([...k.threads.values()].filter((x) => x.status !== TH.ZOMBIE).length === 0) {
        cpu.halted = true; log('  ExitThread: último hilo'); return;
      }
      schedule();
    },
    0x24: () => {
      k.threads.delete(SCHED.current); SCHED.current = null;
      if ([...k.threads.values()].filter((x) => x.status !== TH.ZOMBIE).length === 0) {
        cpu.halted = true; log('  ExitDeleteThread: último hilo'); return;
      }
      schedule();
    },
    0x25: () => {
      const id = arg(0), t = k.threads.get(id);
      if (t) {
        t.status = TH.ZOMBIE; SCHED.ready = SCHED.ready.filter((x) => x !== id);
        SCHED.waiting.delete(id); SCHED.sleeping.delete(id);
      }
      ret(0);
    },
    0x29: () => { const t = k.threads.get(arg(0)); if (t) { t.prio = arg(1); ret(0); } else ret(-1); },
    0x2B: () => { ret(0); schedule(); },
    0x2F: () => ret(k.currentThread),
    0x30: () => {
      const id = arg(0), t = k.threads.get(id), p = arg(1);
      if (!t) return ret(-1);
      if (p) {
        cpu.write32(p, t.status); cpu.write32(p + 4, t.func);
        cpu.write32(p + 8, t.stack); cpu.write32(p + 12, t.prio);
      }
      ret(id);
    },
    0x31: () => H[0x30](),
    0x32: () => {
      const cur = SCHED.current; if (!cur) return ret(0);
      const t = k.threads.get(cur); if (!t) return ret(0);
      ret(cur);
      if (t.wakeups > 0) { t.wakeups--; return; }
      t.status = TH.SLEEP;
      saveCurrent(); SCHED.current = null; schedule();
    },
    0x33: () => {
      const id = arg(0), t = k.threads.get(id); if (!t) return ret(-1);
      if (t.status === TH.SLEEP) makeReady(id); else t.wakeups = (t.wakeups | 0) + 1;
      ret(id);
    },
    0x35: () => { const t = k.threads.get(arg(0)); if (!t) return ret(-1); const n = t.wakeups | 0; t.wakeups = 0; ret(n); },
    0x37: () => {
      const id = arg(0), t = k.threads.get(id); if (!t) return ret(-1);
      t.status = TH.SUSP; SCHED.ready = SCHED.ready.filter((x) => x !== id); ret(id);
    },
    0x39: () => { const id = arg(0); if (!k.threads.get(id)) return ret(-1); makeReady(id); ret(id); },
    0x3B: () => {
      const id = arg(0), t = k.threads.get(id); if (!t) return ret(-1);
      if (t.status === TH.ZOMBIE) { k.threads.delete(id); ret(id); return; }
      const cur = SCHED.current;
      if (cur) {
        const ct = k.threads.get(cur);
        if (ct) { ct.status = TH.WAIT; ct.joinTarget = id; saveCurrent(); SCHED.current = null; schedule(); }
      }
    },
    0x3C: () => {
      const stack = arg(1), size = arg(2);
      k.stackBase = stack === -1 ? RAM_SIZE - size : stack >>> 0;
      k.sp = (k.stackBase + size) & ~15;
      k.mainThreadId = k.nextId++; k.currentThread = k.mainThreadId;
      k.threads.set(k.mainThreadId, {
        id: k.mainThreadId, status: TH.RUN, prio: 0, func: 0,
        stack: k.stackBase, size, gp: arg(0), ctx: null, joinTarget: null,
      });
      SCHED.current = k.mainThreadId; ret(k.sp);
    },
    0x3D: () => {
      const start = arg(0) >>> 0, size = arg(1);
      k.heapEnd = size === -1 ? k.stackBase : (start + size) >>> 0;
      ret(k.heapEnd);
    },
    0x3E: () => ret(k.heapEnd),
    0x40: () => {
      const p = arg(0), id = k.nextId++;
      const count = word(p + 0), max = word(p + 4);
      const safeMax = Math.max(1, max || 1);
      const initial = Math.max(0, Math.min(count, safeMax));
      log('  CreateSema id=' + id + ' p=' + hx(p) + ' init=' + initial + ' max=' + safeMax);
      k.semas.set(id, { count: initial, max: safeMax });
      ret(id);
    },
    0x41: () => { k.semas.delete(arg(0)); ret(arg(0)); },
    0x42: () => {
      const id = arg(0), s = k.semas.get(id); if (!s) return ret(-1);
      if (wakeBySema(id)) return ret(id);
      if (s.count < s.max) s.count++;
      ret(id);
    },
    0x43: () => H[0x42](),
    0x44: () => {
      const id = arg(0), s = k.semas.get(id); if (!s) return ret(-1);
      if (s.count > 0) { s.count--; ret(id); return; }
      const cur = SCHED.current;
      if (cur) {
        const t = k.threads.get(cur);
        if (t) { t.status = TH.WAIT; SCHED.waiting.set(cur, { semaId: id }); saveCurrent(); SCHED.current = null; schedule(); }
      }
    },
    0x45: () => {
      const id = arg(0), s = k.semas.get(id);
      if (s && s.count > 0) { s.count--; ret(id); } else ret(-1);
    },
    0x46: () => H[0x45](),
    0x4A: () => { k.osd = cpu.read32(cpu.get(4)); ret(0); },
    0x4B: () => { cpu.write32(cpu.get(4), k.osd ?? 0x34010); ret(0); },
    0x5B: () => ret(userSys[cpu.get(4)] | 0),
    0x64: () => ret(0),
    0x70: () => cpu.set64(2, k.imr),
    0x71: () => { k.imr = cpu.get64(4); if (typeof GS !== 'undefined') GS.imr = Number(k.imr & 0xFFFFFFFFn); ret(0); },
    0x72: () => cpu.set64(2, k.imr),
    0x73: () => {
      if (arg(0)) { k.vsFlag1 = arg(0) >>> 0; k.vsFlag2 = arg(1) >>> 0; return ret(0); }
      k.vsync++; if (k.onVSync) k.onVSync(k.vsync); wakeByVSync(); ret(0);
    },
    0x74: () => {
      const n = cpu.get(4), old = userSys[n] | 0;
      userSys[n] = cpu.get(5) >>> 0;
      cpu.write32(0x80000300, 0x24037FFF); cpu.write32(0x80000304, 0x0000000C); cpu.write32(0x80000308, 0);
      ret(old);
    },
    0x75: () => ret(0),
    // SifStopDma detiene el canal SIF0 (DMAC ch5), no recibe un ID de transferencia.
    0x6B: () => {
      const ch = k.dmacCh[5];
      ch.active = false; ch.chcr &= ~CHCR.STR;
      k.dmacStat |= (1 << 5);
      k.sifDChainEnabled = false;
      k.hwStats.sifDChainStops = (k.hwStats.sifDChainStops || 0) + 1;
      ret(0);
    },
    // sceSifDmaStat devuelve un valor >= 0 mientras sigue ocupado y negativo al terminar.
    0x76: () => {
      const id = arg(0), transfer = k.sifDma.get(id);
      ret(!transfer || transfer.done || transfer.cancelled ? -1 : id);
    },
    0x77: () => {
      const id = k.nextId++;
      if (sifTraceCount < 80) { sifTraceCount++; log('[siftrace] SifSetDma pc=0x' + hex(cpu.lastPc || cpu.pc) + ' list=0x' + hex(arg(0)) + ' count=' + arg(1) + ' id=' + id); }
      k.sifDma.set(id, { addr: arg(0) >>> 0, count: arg(1) >>> 0, done: true, cancelled: false });
      // Mantener acotada la tabla: solo los IDs recientes son consultables.
      if (k.sifDma.size > 256) {
        for (const [oldId, item] of k.sifDma) { if (item.done || item.cancelled) { k.sifDma.delete(oldId); break; } }
      }
      ret(id);
    },
    // SifSetDChain habilita la recepción en SIF0 mediante DMAC canal 5.
    0x78: () => {
      if (sifTraceCount < 80) { sifTraceCount++; log('[siftrace] SifSetDChain pc=0x' + hex(cpu.lastPc || cpu.pc)); }
      const ch = k.dmacCh[5];
      ch.chcr = 0x184; ch.active = true;
      k.sifDChainEnabled = true;
      k.hwStats.sifDChainStarts = (k.hwStats.sifDChainStarts || 0) + 1;
      ret(0);
    },
    0x79: () => {
      const reg = arg(0) >>> 0, value = arg(1) >>> 0;
      if (sifTraceCount < 80) { sifTraceCount++; log('[siftrace] SifSetReg pc=0x' + hex(cpu.lastPc || cpu.pc) + ' reg=0x' + hex(reg) + ' value=0x' + hex(value)); }
      if (reg & 0x80000000) k.sifSysRegs[reg & 0x7FFFFFFF] = value;
      else if (reg === 3 || reg === 4) k.sifRegs[reg] = ((k.sifRegs[reg] || 0) | value) >>> 0;
      else k.sifRegs[reg] = value;
      ret(0);
    },
    0x7A: () => {
      const reg = arg(0) >>> 0;
      const value = (reg & 0x80000000) ? (k.sifSysRegs[reg & 0x7FFFFFFF] || 0) : (k.sifRegs[reg] || 0);
      if (sifTraceCount < 80) { sifTraceCount++; log('[siftrace] SifGetReg pc=0x' + hex(cpu.lastPc || cpu.pc) + ' reg=0x' + hex(reg) + ' value=0x' + hex(value)); }
      ret(value);
    },
    0x7B: () => { cpu.halted = true; log('  ExecOSD: terminando'); ret(0); },
    0x7C: () => ret(-1),
    0x7D: () => ret(0),
    0x7E: () => ret(0),
    0x7F: () => ret(RAM_SIZE),
  };

  const INT_STACK = 0x7F000, intc = [], intStack = [];
  let intQueue = [];
  const snapshot = () => ({
    pc: cpu.pc, npc: cpu.npc, gpr: cpu.gpr.slice(), fpr: cpu.fpr.slice(),
    hi: cpu.hi, lo: cpu.lo, hi1: cpu.hi1, lo1: cpu.lo1, sa: cpu.sa, facc: cpu.facc, fpcond: cpu.fpcond,
  });
  const restoreCtx = (c) => {
    if (!c) return;
    cpu.pc = c.pc; cpu.npc = c.npc; cpu.gpr.set(c.gpr); cpu.fpr.set(c.fpr);
    cpu.hi = c.hi; cpu.lo = c.lo; cpu.hi1 = c.hi1; cpu.lo1 = c.lo1; cpu.sa = c.sa; cpu.facc = c.facc; cpu.fpcond = c.fpcond;
  };
  function nextHandler() {
    const h = intQueue.shift();
    if (!h) return false;
    cpu.write32(0x80000330, 0x24037FFE); cpu.write32(0x80000334, 0x0000000C); cpu.write32(0x80000338, 0);
    cpu.set(29, INT_STACK); cpu.set(28, h.gp); cpu.set(4, h.cause); cpu.set(5, h.arg);
    const saved = intStack[intStack.length - 1];
    cpu.set(6, saved ? saved.pc : cpu.pc);
    cpu.set(31, 0x80000330 | 0); cpu.pc = h.fn; cpu.npc = (h.fn + 4) >>> 0;
    return true;
  }
  function leaveHandler() {
    if (nextHandler()) return;
    k.inIntr = false;
    restoreCtx(intStack.pop());
    if (SCHED.ready.length) schedule();
  }
  function vsyncTick() {
    k.vsync++;
    if (k.vsFlag1) cpu.write32(k.vsFlag1, 1);
    if (k.vsFlag2) cpu.write32(k.vsFlag2, k.vsync & 1);
    if (typeof GS !== 'undefined') GS.csr |= 8;
    k.intr |= (1 << 2);
    if (k.padProvider) {
      const p = k.padProvider();
      cpu.write32(0x400, k.vsync); cpu.write32(0x404, p.buttons); cpu.write32(0x408, p.axes);
    }
    if (k.onVSync) k.onVSync(k.vsync);
    wakeByVSync();
    if (k.inIntr || !(cpu.cop0[12] & 0x10000)) return;
    intQueue = intc.filter((h) => (h.cause === 2 || h.cause === 3) && (k.intrMask & (1 << h.cause)));
    if (!intQueue.length) return;
    k.inIntr = true; intStack.push(snapshot()); nextHandler();
  }
  const jump = (c, a) => { c.pc = a >>> 0; c.npc = (a + 4) >>> 0; };
  function handler(c) {
    if (c.get(3) === 0x7FFE) return leaveHandler();
    if (c.get(3) === 0x7FFF) { const r = userRet.pop(); c.set(31, r.ra); return jump(c, r.pc); }
    let n = c.get(3), irq = false;
    if (n < 0) { n = -n; irq = true; }
    const name = (SYSCALL_NAMES[n] || '?') + (irq ? ' (i)' : '');
    const f = H[n];
    if (!f && userSys[n]) {
      userRet.push({ pc: c.pc, ra: c.get(31) });
      c.set(31, 0x80000300 | 0);
      return jump(c, userSys[n]);
    }
    if (!f) throw new Error('Syscall sin implementar: 0x' + n.toString(16) + ' ' + name);
    f();
    if ((k.nsys = (k.nsys | 0) + 1) <= 200)
      log('[syscall 0x' + n.toString(16) + ' ' + name + '] → v0 = ' + hx(c.get(2)));
  }

  function callGuest(fn, arg0, gp) {
    const h = { fn: fn >>> 0, cause: arg0 | 0, arg: 0, gp };
    if (k.inIntr) { intQueue.push(h); return; }
    k.inIntr = true; intStack.push(snapshot()); intQueue = [h]; nextHandler();
  }
  function report() {
    const N = ['ejecutando','listo','esperando','dormido','suspendido','terminado'];
    for (const t of k.threads.values()) {
      const w = SCHED.waiting.get(t.id), c = t.ctx;
      log('[hilo ' + t.id + '] ' + N[t.status] + ' prio=' + t.prio + (w ? ' sema=' + w.semaId : '') +
        (t.joinTarget ? ' join=' + t.joinTarget : '') + (c ? ' pc=' + hx(c.pc) + ' ra=' + hx(c.gpr[31 * 4]) : ''));
    }
  }

  return {
    handler, HW, DMAC, schedule, callGuest, report, vif1ReceiveWord, version: 'v12.14',
    reset() {
      Object.assign(k, {
        sp:0,heapEnd:0,imr:0n,nextId:1,mainThreadId:1,currentThread:1,
        intr:0,intrMask:0,dmacMask:0,ioPending:null,dmacStat:0,dmacCtrl:0,gsPmode:0,gsBgcolor:0,gsCsr:0,gsImr:0,
        vif0Stat:0,vif1Stat:0,gifStat:0,sifMscom:0,sifSmcom:0,sifMsflg:0,sifSmflg:0,
        sifCtrl:0,vsync:0,osd:0x34010,
      });
      k.sifRegs = { 3: 0, 4: 0x60000 };
      k.sifSysRegs = { 0: 0, 1: 0, 2: 1 };
      k.sifDChainEnabled = false;
      for (const key of Object.keys(k.hwStats)) { if (Array.isArray(k.hwStats[key])) k.hwStats[key].fill(0); else k.hwStats[key] = 0; }
      k.semas.clear(); k.threads.clear(); k.sifDma.clear();
      userRet.length = 0; intc.length = 0; intStack.length = 0; intQueue.length = 0;
      k.nextVSync = 0; k.idle = false; k.inIntr = false;
      k.vsFlag1 = k.vsFlag2 = 0;
      for (const n in userSys) delete userSys[n];
      k.timers.forEach((t) => t.count = 0);
      k.dmacCh.forEach((c) => {
        c.chcr = 0; c.madr = 0; c.qwc = 0; c.tadr = 0; c.asr0 = 0; c.asr1 = 0;
        c.active = false; c.chainStack = [];
      });
      SCHED.ready.length = 0; SCHED.sleeping.clear(); SCHED.waiting.clear(); SCHED.current = null;
      vifReset(); k.nsys = 0;
      if (typeof VU1 !== 'undefined' && VU1.reset) VU1.reset();
    },
    state() { return k; },
    dmacState() {
      return {
        ch: k.dmacCh.map((c) => ({ chcr: c.chcr, madr: c.madr, qwc: c.qwc, tadr: c.tadr, active: c.active })),
        stat: k.dmacStat, ctrl: k.dmacCtrl,
      };
    },
    tick(n) { for (let i = 0; i < 4; i++) k.timers[i].count = (k.timers[i].count + n) >>> 0; },
    run(maxSteps) {
      const start = cpu.steps;
      let sinceSwitch = 0;
      if (!k.nextVSync) k.nextVSync = cpu.steps + k.stepsPerVSync;
      while (!cpu.halted && (cpu.steps - start) < maxSteps) {
        if (k.idle && !k.inIntr) {
          cpu.steps = Math.max(cpu.steps + 1, k.nextVSync);
          k.nextVSync = cpu.steps + k.stepsPerVSync;
          vsyncTick();
          if (k.inIntr) continue;
          if (SCHED.ready.length) schedule();
          else if (++k.idleTicks > 3000) {
            report();
            log('Interbloqueo: todos los hilos están bloqueados');
            cpu.halted = true;
          }
          continue;
        }
        cpu.step();
        sinceSwitch++;
        if (k.ioPending) break;
        if (cpu.steps >= k.nextVSync) { k.nextVSync = cpu.steps + k.stepsPerVSync; vsyncTick(); }
        if (SCHED.ready.length > 0 && !k.inIntr && sinceSwitch >= SCHED.slice) { schedule(); sinceSwitch = 0; }
      }
    },
  };
}
