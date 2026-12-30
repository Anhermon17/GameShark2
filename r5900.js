// Núcleo del Emotion Engine (MIPS R5900), escrito desde cero.
const RAM_SIZE = 32 * 1024 * 1024;
const BIOS_SIZE = 4 * 1024 * 1024;
const HW_SIZE = 0x1000000;
const REG_NAMES = ['zero','at','v0','v1','a0','a1','a2','a3','t0','t1','t2','t3','t4','t5','t6','t7',
                   's0','s1','s2','s3','s4','s5','s6','s7','t8','t9','k0','k1','gp','sp','fp','ra'];
const hex = (v) => (v >>> 0).toString(16).padStart(8, '0');

class R5900 {
  constructor() {
    this.ram = new Uint8Array(RAM_SIZE);
    this.dv = new DataView(this.ram.buffer);
    this.ram32 = new Uint32Array(this.ram.buffer);
    this.bios = new Uint8Array(BIOS_SIZE);
    this.biosDv = new DataView(this.bios.buffer);
    this.bios32 = new Uint32Array(this.bios.buffer);
    this.hw = new Uint8Array(HW_SIZE);
    this.hwDv = new DataView(this.hw.buffer);
    this.hw32 = new Uint32Array(this.hw.buffer);
    this.gpr = new Uint32Array(32 * 4);
    this.fpr = new Float32Array(32);
    this.fpi = new Int32Array(this.fpr.buffer);
    this.fcr31 = 0; this.fpcond = false; this.facc = 0;
    this.hi = 0; this.lo = 0; this.hi1 = 0; this.lo1 = 0; this.sa = 0;
    this.lastPc = 0; this.lastIns = 0;
    this.llAddr = null; this.llSize = 0;
    this.cop0 = new Uint32Array(32);
    this.cop0[12] = 0x70030C00;
    this.syscall = null;
    this.hwLog = new Set();
    // Optional diagnostic callback: (physicalAddress, value) for watched RAM writes.
    this.memoryWatch = null;
    this.memoryWatch8 = null;
    this.memoryWatch16 = null;
    this.memoryReadWatch32 = null;
    this.reset(0);
  }
  reset(entry) {
    this.gpr.fill(0); this.fpr.fill(0);
    this.fcr31 = 0; this.fpcond = false; this.facc = 0;
    this.hi = 0; this.lo = 0; this.hi1 = 0; this.lo1 = 0; this.sa = 0;
    this.lastPc = 0; this.lastIns = 0;
    this.llAddr = null; this.llSize = 0;
    this.pc = entry >>> 0; this.npc = (entry + 4) >>> 0;
    this.halted = false; this.steps = 0;
    this.cop0.fill(0); this.cop0[12] = 0x70030C00;
    this.set(29, RAM_SIZE - 0x1000);
  }
  get(r) { return this.gpr[r * 4] | 0; }
  set(r, v) { if (r) { v |= 0; this.gpr[r * 4] = v; this.gpr[r * 4 + 1] = v >> 31; } }
  get64(r) { return BigInt(this.gpr[r * 4] >>> 0) | (BigInt(this.gpr[r * 4 + 1] >>> 0) << 32n); }
  set64(r, v) {
    if (r) {
      v = BigInt.asUintN(64, v);
      this.gpr[r * 4] = Number(v & 0xFFFFFFFFn) >>> 0;
      this.gpr[r * 4 + 1] = Number((v >> 32n) & 0xFFFFFFFFn) >>> 0;
    }
  }
  fget(r) { return this.fpr[r]; }
  fset(r, v) { this.fpr[r] = v; }
  region(addr) {
    const v = addr >>> 0;
    if (v >= 0x70000000 && v < 0x70004000) return { kind: 'hw', off: 0xE00000 + (v & 0x3FFF) };
    const a = v & 0x1FFFFFFF;
    if (a < RAM_SIZE) return { kind: 'ram', off: a };
    if (a >= 0x12000000 && a < 0x12002000) return { kind: 'hw', off: 0x12000 + (a - 0x12000000) };
    if (a >= 0x1FC00000 && a < 0x20000000) return { kind: 'bios', off: (a - 0x1FC00000) >>> 0 };
    if (a >= 0x10000000 && a < 0x11000000) return { kind: 'hw', off: (a - 0x10000000) >>> 0 };
    if (a >= 0x11000000 && a < 0x11010000) return { kind: 'hw', off: 0xD00000 + (a & 0xFFFF) };
    const key = 'unmapped@' + hex(a & 0xFFFF0000);
    if (!this.hwLog.has(key)) { this.hwLog.add(key); console.warn('[CPU] acceso sin mapear: 0x' + hex(a)); }
    return { kind: 'hw', off: 0xF00000 };
  }
  read8(addr) {
    const r = this.region(addr);
    return r.kind === 'ram' ? this.ram[r.off] : r.kind === 'bios' ? this.bios[r.off] : this.hw[r.off];
  }
  read16(addr) {
    const r = this.region(addr);
    return r.kind === 'ram' ? this.dv.getUint16(r.off, true) : r.kind === 'bios' ? this.biosDv.getUint16(r.off, true) : this.hwDv.getUint16(r.off, true);
  }
  read32(addr) {
    const v = addr >>> 0;
    if (this.memoryReadWatch32) this.memoryReadWatch32(v);
    if (!(v >= 0x70000000 && v < 0x70004000)) {
      const a = v & 0x1FFFFFFF;
      if (a < RAM_SIZE && (a & 3) === 0) return this.ram32[a >>> 2];
    }
    const r = this.region(addr);
    if ((r.off & 3) === 0) return r.kind === 'ram' ? this.ram32[r.off >>> 2] : r.kind === 'bios' ? this.bios32[r.off >>> 2] : this.hw32[r.off >>> 2];
    return r.kind === 'ram' ? this.dv.getUint32(r.off, true) : r.kind === 'bios' ? this.biosDv.getUint32(r.off, true) : this.hwDv.getUint32(r.off, true);
  }
  invalidateLL(r, size) {
    if (this.llAddr !== null && r.kind === 'ram' &&
        this.llAddr < r.off + size && this.llAddr + this.llSize > r.off) {
      this.llAddr = null; this.llSize = 0;
    }
  }
  write8(addr, v) {
    const u = addr >>> 0;
    if (this.memoryWatch8) this.memoryWatch8(u, v & 0xFF);
    const r = this.region(addr);
    this.invalidateLL(r, 1);
    if (r.kind === 'ram') this.ram[r.off] = v & 0xFF;
    else if (r.kind === 'hw') this.hw[r.off] = v & 0xFF;
  }
  write16(addr, v) {
    const u = addr >>> 0;
    if (this.memoryWatch16) this.memoryWatch16(u, v & 0xFFFF);
    const r = this.region(addr);
    this.invalidateLL(r, 2);
    if (r.kind === 'ram') this.dv.setUint16(r.off, v & 0xFFFF, true);
    else if (r.kind === 'hw') this.hwDv.setUint16(r.off, v & 0xFFFF, true);
  }
  write32(addr, v) {
    const u = addr >>> 0;
    if (this.memoryWatch) this.memoryWatch(u, v >>> 0);
    if (!(u >= 0x70000000 && u < 0x70004000)) {
      const a = u & 0x1FFFFFFF;
      if (a < RAM_SIZE && (a & 3) === 0) {
        this.invalidateLL({ kind: 'ram', off: a }, 4);
        this.ram32[a >>> 2] = v >>> 0; return;
      }
    }
    const r = this.region(addr);
    this.invalidateLL(r, 4);
    if (r.kind === 'ram') this.dv.setUint32(r.off, v >>> 0, true);
    else if (r.kind === 'hw') {
      if ((r.off & 3) === 0) this.hw32[r.off >>> 2] = v >>> 0;
      else this.hwDv.setUint32(r.off, v >>> 0, true);
    }
  }
  phys(addr, size) {
    const r = this.region(addr);
    if (r.kind === 'ram') {
      if (r.off + size > RAM_SIZE) throw new Error('Acceso fuera de RAM: 0x' + hex(addr));
      return r.off;
    }
    return 0;
  }
  unimplemented(ins, pc) {
    this.pc = pc >>> 0;
    throw new Error('Instrucción no implementada 0x' + hex(ins) + ' en PC 0x' + hex(pc));
  }
  step() {
    const pc = this.pc;
    if ((pc & 0x1FFFFFFF) < 0x04) {
      throw new Error('Salto inválido a 0x' + hex(pc) + ' desde 0x' + hex(this.lastPc || 0) +
        ' (ins=0x' + hex(this.lastIns || 0) + ', ra=0x' + hex(this.get(31)) + ')');
    }
    const ins = this.read32(pc);
    this.lastPc = pc; this.lastIns = ins;
    this.pc = this.npc; this.npc = (this.npc + 4) >>> 0; this.steps++;
    const op = ins >>> 26, rs = (ins >>> 21) & 31, rt = (ins >>> 16) & 31, rd = (ins >>> 11) & 31, sh = (ins >>> 6) & 31;
    const imm = ins & 0xFFFF, simm = (ins << 16) >> 16;
    const a = this.get(rs), b = this.get(rt);
    const tgt = (pc + 4 + (simm << 2)) >>> 0;
    const jtgt = (((pc + 4) & 0xF0000000) | ((ins & 0x3FFFFFF) << 2)) >>> 0;
    switch (op) {
      case 0x00: this.special(ins, pc, rd, sh, a, b); break;
      case 0x01: this.regimm(ins, pc, rt, a, tgt); break;
      case 0x02: this.npc = jtgt; break;
      case 0x03: this.set(31, pc + 8); this.npc = jtgt; break;
      case 0x04: if (a === b) this.npc = tgt; break;
      case 0x05: if (a !== b) this.npc = tgt; break;
      case 0x06: if (a <= 0) this.npc = tgt; break;
      case 0x07: if (a > 0) this.npc = tgt; break;
      case 0x08: case 0x09: this.set(rt, a + simm); break;
      case 0x0A: this.set(rt, BigInt.asIntN(64, this.get64(rs)) < BigInt(simm) ? 1 : 0); break;
      case 0x0B: this.set(rt, this.get64(rs) < BigInt.asUintN(64, BigInt(simm)) ? 1 : 0); break;
      case 0x0C: this.set(rt, a & imm); break;
      case 0x0D: this.set(rt, a | imm); break;
      case 0x0E: this.set(rt, a ^ imm); break;
      case 0x0F: this.set(rt, imm << 16); break;
      case 0x10: this.cop0Op(ins, pc, rs, rt, rd, sh); break;
      case 0x11: this.cop1Op(ins, pc, rs, rt, rd, sh); break;
      case 0x12: this.cop2Op(ins, pc, rs, rt, rd, sh); break;
      case 0x14: if (a === b) this.npc = tgt; else this.annul(); break;
      case 0x15: if (a !== b) this.npc = tgt; else this.annul(); break;
      case 0x16: if (a <= 0) this.npc = tgt; else this.annul(); break;
      case 0x17: if (a > 0) this.npc = tgt; else this.annul(); break;
      case 0x18: case 0x19: this.set64(rt, this.get64(rs) + BigInt(simm)); break;
      case 0x1A: case 0x1B: case 0x2C: case 0x2D: this.unaligned(op, (a + simm) >>> 0, rt); break;
      case 0x1C: this.special2(ins, pc, rd, sh, a, b); break;
      case 0x1E: { const e = (a + simm) & ~15; for (let i = 0; i < 4; i++) { const w = this.read32(e + 4 * i); if (rt) this.gpr[rt * 4 + i] = w; } break; }
      case 0x1F: { const e = (a + simm) & ~15; for (let i = 0; i < 4; i++) this.write32(e + 4 * i, this.gpr[rt * 4 + i]); break; }
      case 0x20: this.set(rt, (this.read8(a + simm) << 24) >> 24); break;
      case 0x21: this.set(rt, (this.read16(a + simm) << 16) >> 16); break;
      case 0x22: this.set(rt, this.lwl(a + simm, b)); break;
      case 0x23: this.set(rt, this.read32(a + simm) | 0); break;
      case 0x24: this.set(rt, this.read8(a + simm)); break;
      case 0x25: this.set(rt, this.read16(a + simm)); break;
      case 0x26: this.set(rt, this.lwr(a + simm, b)); break;
      case 0x27: this.set64(rt, BigInt(this.read32(a + simm) >>> 0)); break;
      case 0x28: this.write8(a + simm, b); break;
      case 0x29: this.write16(a + simm, b); break;
      case 0x2A: this.swl(a + simm, b); break;
      case 0x2B: this.write32(a + simm, b); break;
      case 0x2E: this.swr(a + simm, b); break;
      case 0x2F: break;
      case 0x30: {
        const ea = (a + simm) >>> 0, r = this.region(ea);
        this.set(rt, this.read32(ea) | 0);
        this.llAddr = r.kind === 'ram' ? r.off & ~3 : null; this.llSize = this.llAddr === null ? 0 : 4;
        break;
      }
      case 0x31: this.fpi[rt] = this.read32(a + simm); break;
      case 0x33: break;
      case 0x34: {
        const ea = (a + simm) >>> 0, r = this.region(ea);
        this.set64(rt, this.read64m(ea));
        this.llAddr = r.kind === 'ram' ? r.off & ~7 : null; this.llSize = this.llAddr === null ? 0 : 8;
        break;
      }
      case 0x37: if (rt) { this.gpr[rt * 4] = this.read32(a + simm); this.gpr[rt * 4 + 1] = this.read32(a + simm + 4); } break;
      case 0x38: {
        const ea = (a + simm) >>> 0, r = this.region(ea);
        const success = r.kind === 'ram' && this.llAddr === (r.off & ~3) && this.llSize === 4;
        this.llAddr = null; this.llSize = 0;
        if (success) this.write32(ea, b);
        this.set(rt, success ? 1 : 0);
        break;
      }
      case 0x39: this.write32(a + simm, this.fpi[rt]); break;
      case 0x3C: {
        const ea = (a + simm) >>> 0, r = this.region(ea), value = this.get64(rt);
        const success = r.kind === 'ram' && this.llAddr === (r.off & ~7) && this.llSize === 8;
        this.llAddr = null; this.llSize = 0;
        if (success) this.write64m(ea, value);
        this.set(rt, success ? 1 : 0);
        break;
      }
      case 0x3F: this.write32(a + simm, this.gpr[rt * 4]); this.write32(a + simm + 4, this.gpr[rt * 4 + 1]); break;
      default: this.unimplemented(ins, pc);
    }
  }
  annul() { this.pc = this.npc; this.npc = (this.npc + 4) >>> 0; }
  read64m(e) { return BigInt(this.read32(e)) | (BigInt(this.read32(e + 4)) << 32n); }
  write64m(e, v) { this.write32(e, Number(v & 0xFFFFFFFFn)); this.write32(e + 4, Number((v >> 32n) & 0xFFFFFFFFn)); }
  unaligned(op, ea, rt) {
    const e = (ea & ~7) >>> 0, s = BigInt((ea & 7) * 8), M = 0xFFFFFFFFFFFFFFFFn, m = this.read64m(e), r = this.get64(rt);
    if (op === 0x1A) this.set64(rt, (r & (0x00FFFFFFFFFFFFFFn >> s)) | (m << (56n - s)));
    else if (op === 0x1B) this.set64(rt, (m >> s) | (r & ~(M >> s)));
    else if (op === 0x2C) this.write64m(e, (m & ~(M >> (56n - s))) | (r >> (56n - s)));
    else this.write64m(e, (m & ((1n << s) - 1n)) | ((r << s) & M));
  }
  regimm(ins, pc, rt, a, tgt) {
    switch (rt) {
      case 0x00: if (a < 0) this.npc = tgt; break;
      case 0x01: if (a >= 0) this.npc = tgt; break;
      case 0x02: if (a < 0) this.npc = tgt; else this.annul(); break;
      case 0x03: if (a >= 0) this.npc = tgt; else this.annul(); break;
      case 0x10: this.set(31, pc + 8); if (a < 0) this.npc = tgt; break;
      case 0x11: this.set(31, pc + 8); if (a >= 0) this.npc = tgt; break;
      case 0x12: this.set(31, pc + 8); if (a < 0) this.npc = tgt; else this.annul(); break;
      case 0x13: this.set(31, pc + 8); if (a >= 0) this.npc = tgt; else this.annul(); break;
      case 0x18: case 0x19: this.sa = a & 15; break;
      default: break;
    }
  }
  special(ins, pc, rd, sh, a, b) {
    const rs = (ins >>> 21) & 31, rt = (ins >>> 16) & 31;
    switch (ins & 63) {
      case 0x00: this.set(rd, b << sh); break;
      case 0x02: this.set(rd, b >>> sh); break;
      case 0x03: this.set(rd, b >> sh); break;
      case 0x04: this.set(rd, b << (a & 31)); break;
      case 0x06: this.set(rd, b >>> (a & 31)); break;
      case 0x07: this.set(rd, b >> (a & 31)); break;
      case 0x08: this.npc = a >>> 0; break;
      case 0x09: this.set(rd, pc + 8); this.npc = a >>> 0; break;
      case 0x0A: if (this.get64(rt) === 0n) this.set64(rd, this.get64(rs)); break;
      case 0x0B: if (this.get64(rt) !== 0n) this.set64(rd, this.get64(rs)); break;
      case 0x0C:
        if (!this.syscall) throw new Error('SYSCALL sin manejador en PC 0x' + hex(pc));
        this.syscall(this); break;
      case 0x0D: case 0x0F: break;
      case 0x10: this.set(rd, this.hi); break;
      case 0x11: this.hi = a; break;
      case 0x12: this.set(rd, this.lo); break;
      case 0x13: this.lo = a; break;
      case 0x14: case 0x16: case 0x17: {
        const x = this.get64(rt), n = BigInt(a & 63), f = ins & 63;
        this.set64(rd, f === 0x14 ? x << n : f === 0x16 ? x >> n : BigInt.asIntN(64, x) >> n); break;
      }
      case 0x18: {
        const p = BigInt(a) * BigInt(b);
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); this.set(rd, this.lo); break;
      }
      case 0x19: {
        const p = BigInt(a >>> 0) * BigInt(b >>> 0);
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); this.set(rd, this.lo); break;
      }
      case 0x1A: if (b !== 0) { this.lo = (a / b) | 0; this.hi = (a % b) | 0; } else { this.lo = a < 0 ? 1 : -1; this.hi = a; } break;
      case 0x1B: if (b !== 0) { const x = a >>> 0, y = b >>> 0; this.lo = Math.floor(x / y) | 0; this.hi = (x % y) | 0; } else { this.lo = -1; this.hi = a; } break;
      case 0x20: case 0x21: this.set(rd, a + b); break;
      case 0x22: case 0x23: this.set(rd, a - b); break;
      case 0x24: case 0x25: case 0x26: case 0x27: {
        const f = ins & 63;
        for (let i = 0; i < 2; i++) {
          const x = this.gpr[rs * 4 + i], y = this.gpr[rt * 4 + i];
          if (rd) this.gpr[rd * 4 + i] = f === 0x24 ? x & y : f === 0x25 ? x | y : f === 0x26 ? x ^ y : ~(x | y);
        }
        break;
      }
      case 0x2A: this.set(rd, BigInt.asIntN(64, this.get64(rs)) < BigInt.asIntN(64, this.get64(rt)) ? 1 : 0); break;
      case 0x2B: this.set(rd, this.get64(rs) < this.get64(rt) ? 1 : 0); break;
      case 0x2C: case 0x2D: this.set64(rd, this.get64(rs) + this.get64(rt)); break;
      case 0x2E: case 0x2F: this.set64(rd, this.get64(rs) - this.get64(rt)); break;
      case 0x38: case 0x3C: this.set64(rd, this.get64(rt) << BigInt(sh + (ins & 4 ? 32 : 0))); break;
      case 0x3A: case 0x3E: this.set64(rd, this.get64(rt) >> BigInt(sh + (ins & 4 ? 32 : 0))); break;
      case 0x3B: case 0x3F: this.set64(rd, BigInt.asIntN(64, this.get64(rt)) >> BigInt(sh + (ins & 4 ? 32 : 0))); break;
      default: this.unimplemented(ins, pc);
    }
  }
  special2(ins, pc, rd, sh, a, b) {
    switch (ins & 63) {
      case 0x00: {
        const acc = (BigInt(this.hi) << 32n) | BigInt(this.lo >>> 0);
        const r = BigInt.asIntN(64, acc + BigInt(a) * BigInt(b));
        this.lo = Number(BigInt.asIntN(32, r)); this.hi = Number(BigInt.asIntN(32, r >> 32n)); break;
      }
      case 0x01: {
        const acc = (BigInt(this.hi >>> 0) << 32n) | BigInt(this.lo >>> 0);
        const r = BigInt.asUintN(64, acc + BigInt(a >>> 0) * BigInt(b >>> 0));
        this.lo = Number(BigInt.asIntN(32, r)); this.hi = Number(BigInt.asIntN(32, r >> 32n)); break;
      }
      case 0x04: {
        const acc = (BigInt(this.hi) << 32n) | BigInt(this.lo >>> 0);
        const r = BigInt.asIntN(64, acc - BigInt(a) * BigInt(b));
        this.lo = Number(BigInt.asIntN(32, r)); this.hi = Number(BigInt.asIntN(32, r >> 32n)); break;
      }
      case 0x05: {
        const acc = (BigInt(this.hi >>> 0) << 32n) | BigInt(this.lo >>> 0);
        const r = BigInt.asUintN(64, acc - BigInt(a >>> 0) * BigInt(b >>> 0));
        this.lo = Number(BigInt.asIntN(32, r)); this.hi = Number(BigInt.asIntN(32, r >> 32n)); break;
      }
      case 0x20: this.set(rd, Math.clz32(a)); break;
      case 0x21: this.set(rd, Math.clz32(~a)); break;
      case 0x22: this.lo = (a * b) | 0; this.hi = 0; break;
      default: this.unimplemented(ins, pc);
    }
  }
  cop0Op(ins, pc, rs, rt, rd, sh) {
    switch (rs) {
      case 0x00: this.set(rt, (rd === 9 ? this.steps : this.cop0[rd]) | 0); break;
      case 0x04: if (rd !== 0) this.cop0[rd] = this.get(rt) >>> 0; break;
      case 0x10: {
        if ((ins & 0x3F) === 0x18) {
          const epc = this.cop0[14] >>> 0;
          if (epc !== 0 && (epc & 0x1FFFFFFF) >= 0x04) { this.pc = epc; this.npc = (epc + 4) >>> 0; }
        }
        break;
      }
      default: break;
    }
  }
  cop1Op(ins, pc, rs, rt, rd, sh) {
    switch (rs) {
      case 0x00: this.set(rt, this.fpi[rd]); break;
      case 0x02: this.set(rt, rd === 31 ? this.fcr31 : 0); break;
      case 0x04: this.fpi[rd] = this.get(rt); break;
      case 0x06: if (rd === 31) this.fcr31 = this.get(rt) >>> 0; break;
      case 0x08: {
        const tf = rt & 1;
        const take = (tf && this.fpcond) || (!tf && !this.fpcond);
        if (take) this.npc = (pc + 4 + (((ins << 16) >> 16) << 2)) >>> 0;
        else if (rt & 2) this.annul();
        break;
      }
      default: this.cop1Arith(ins, pc, rs, rt, rd, sh); break;
    }
  }
  cop1Arith(ins, pc, rs, rt, rd, sh) {
    const fn = ins & 0x3F, a = this.fpr[rt], b = this.fpr[rd];
    const roundEven = (x) => {
      if (!Number.isFinite(x)) return x;
      const lo = Math.floor(x), frac = x - lo;
      if (frac < 0.5) return lo;
      if (frac > 0.5) return lo + 1;
      return (lo % 2 === 0) ? lo : lo + 1;
    };
    const roundByFn = (x, f) => f === 0x08 || f === 0x0C ? roundEven(x)
      : f === 0x09 || f === 0x0D ? Math.trunc(x)
      : f === 0x0A || f === 0x0E ? Math.ceil(x) : Math.floor(x);
    const toInt32 = (x) => Number.isFinite(x) && x >= -2147483648 && x <= 2147483647
      ? Math.trunc(x) | 0 : -2147483648;
    const toInt64 = (x) => {
      if (!Number.isFinite(x) || x < -9223372036854775808 || x >= 9223372036854775808) return -9223372036854775808n;
      return BigInt(Math.trunc(x));
    };

    if (rs === 0x14) {
      if (fn === 0x20) { this.fset(sh, this.fpi[rd]); return; } // CVT.S.W
      if (fn === 0x24) { this.fpi[sh] = toInt32(b); return; } // CVT.W.S
    }
    if (fn >= 0x08 && fn <= 0x0F) {
      const rounded = roundByFn(b, fn);
      if (fn <= 0x0B) {
        const value = BigInt.asUintN(64, toInt64(rounded));
        this.fpi[sh] = Number(value & 0xFFFFFFFFn) | 0;
        this.fpi[(sh + 1) & 31] = Number((value >> 32n) & 0xFFFFFFFFn) | 0;
      } else this.fpi[sh] = toInt32(rounded);
      return;
    }
    switch (fn) {
      case 0x00: this.fset(sh, a + b); break;
      case 0x01: this.fset(sh, b - a); break;
      case 0x02: this.fset(sh, a * b); break;
      case 0x03: this.fset(sh, a !== 0 ? b / a : 0); break;
      case 0x04: this.fset(sh, Math.sqrt(b)); break;
      case 0x05: this.fset(sh, Math.abs(b)); break;
      case 0x06: this.fset(sh, b); break;
      case 0x07: this.fset(sh, -b); break;
      case 0x20: case 0x21: case 0x22: this.fset(sh, b); break;
      case 0x16: this.fset(sh, a !== 0 ? b / Math.sqrt(Math.abs(a)) : 0); break;
      case 0x18: this.facc = Math.fround(b + a); break;
      case 0x19: this.facc = Math.fround(b - a); break;
      case 0x1A: this.facc = Math.fround(b * a); break;
      case 0x1C: this.fset(sh, this.facc + Math.fround(b * a)); break;
      case 0x1D: this.fset(sh, this.facc - Math.fround(b * a)); break;
      case 0x1E: this.facc = Math.fround(this.facc + Math.fround(b * a)); break;
      case 0x1F: this.facc = Math.fround(this.facc - Math.fround(b * a)); break;
      case 0x28: this.fset(sh, Math.max(b, a)); break;
      case 0x29: this.fset(sh, Math.min(b, a)); break;
      case 0x30: this.fpcond = false; break;
      case 0x32: this.fpcond = b === a; break;
      case 0x34: this.fpcond = b < a; break;
      case 0x36: this.fpcond = b <= a; break;
      default: break;
    }
  }
  cop2Op(ins, pc, rs, rt, rd, sh) {
    if (typeof VU0 === 'undefined') return;
    switch (rs) {
      case 0x00: this.set(rt, VU0.mfc2(rd, (ins >>> 21) & 3)); break;
      case 0x02: this.set(rt, VU0.cfc2(rd)); break;
      case 0x04: VU0.mtc2(rd, (ins >>> 21) & 3, this.get(rt)); break;
      case 0x06: VU0.ctc2(rd, this.get(rt) >>> 0); break;
      case 0x08: break;
      case 0x10: {
        if ((ins & 0x3F) === 0x38 && VU0.mem) {
          const addr = this.get(4) >>> 0, micro = [];
          for (let i = 0; i < 128; i++) micro.push(VU0.memRead(addr + i * 4, 4));
          this.execVUMicro(micro);
        }
        break;
      }
      default: break;
    }
  }
  execVUMicro(micro) {
    for (let pc = 0; pc < micro.length && pc < 128; pc++) {
      if (micro[pc] === 0) break;
      VU0.execLower(micro[pc]);
    }
  }
  lwl(addr, cur) {
    const aligned = addr & ~3, shift = (addr & 3) * 8, w = this.read32(aligned);
    return ((w << (24 - shift)) | (cur & (0x00FFFFFF >>> shift))) | 0;
  }
  lwr(addr, cur) {
    const aligned = addr & ~3, shift = (addr & 3) * 8, w = this.read32(aligned);
    const mask = 0xFFFFFFFF >>> shift;
    return ((w >>> shift) | (cur & ~mask)) | 0;
  }
  swl(addr, val) {
    const aligned = addr & ~3, shift = (addr & 3) * 8, cur = this.read32(aligned);
    const mask = 0xFFFFFFFF >>> (24 - shift);
    this.write32(aligned, (((val >>> (24 - shift)) | (cur & ~mask)) | 0) >>> 0);
  }
  swr(addr, val) {
    const aligned = addr & ~3, shift = (addr & 3) * 8, cur = this.read32(aligned);
    const keep = shift ? 0xFFFFFFFF >>> (32 - shift) : 0;
    this.write32(aligned, ((val << shift) | (cur & keep)) >>> 0);
  }
  run(maxSteps) {
    for (let n = 0; n < maxSteps && !this.halted; n++) this.step();
  }
}

function elfBytes(buf) {
  if (buf instanceof ArrayBuffer) return new Uint8Array(buf);
  if (ArrayBuffer.isView(buf)) return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  throw new Error('El archivo ELF debe ser un ArrayBuffer o una vista binaria');
}

function inspectELF(buf) {
  const bytes = elfBytes(buf);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 52 || dv.getUint32(0, false) !== 0x7F454C46) throw new Error('No es un archivo ELF válido');
  if (dv.getUint8(4) !== 1 || dv.getUint8(5) !== 1) throw new Error('Se esperaba un ELF de 32 bits little-endian');
  if (dv.getUint8(6) !== 1 || dv.getUint32(20, true) !== 1) throw new Error('Versión ELF no compatible');
  const type = dv.getUint16(16, true), machine = dv.getUint16(18, true);
  if (type !== 2 && type !== 3) throw new Error('El ELF no es ejecutable o compartido');
  if (machine !== 8) throw new Error('El ELF no es de MIPS');
  const entry = dv.getUint32(24, true), phoff = dv.getUint32(28, true);
  const ehsize = dv.getUint16(40, true), phentsize = dv.getUint16(42, true), phnum = dv.getUint16(44, true);
  if (ehsize < 52 || ehsize > bytes.byteLength) throw new Error('Cabecera ELF truncada o inválida');
  if (!phnum || phentsize < 32) throw new Error('Tabla de segmentos ELF ausente o inválida');
  const tableEnd = phoff + phentsize * phnum;
  if (!Number.isSafeInteger(tableEnd) || phoff < ehsize || tableEnd > bytes.byteLength) throw new Error('Tabla de segmentos fuera del archivo ELF');

  const segments = [];
  for (let k = 0; k < phnum; k++) {
    const o = phoff + k * phentsize;
    if (dv.getUint32(o, true) !== 1) continue;
    const off = dv.getUint32(o + 4, true), vaddr = dv.getUint32(o + 8, true);
    const filesz = dv.getUint32(o + 16, true), memsz = dv.getUint32(o + 20, true);
    const flags = dv.getUint32(o + 24, true), align = dv.getUint32(o + 28, true);
    const dst = vaddr & 0x1FFFFFFF;
    if (filesz > memsz) throw new Error('Segmento ELF inválido: filesz supera memsz en 0x' + hex(vaddr));
    if (off + filesz > bytes.byteLength) throw new Error('Datos del segmento fuera del archivo ELF en 0x' + hex(vaddr));
    if (dst + memsz > RAM_SIZE || !Number.isSafeInteger(dst + memsz)) throw new Error('Segmento fuera de la RAM: 0x' + hex(vaddr));
    if (memsz) segments.push({ off, vaddr, dst, filesz, memsz, flags, align });
  }
  if (!segments.length) throw new Error('El ELF no contiene segmentos PT_LOAD');
  const entryPhys = entry & 0x1FFFFFFF;
  if (entryPhys >= RAM_SIZE) throw new Error('Punto de entrada ELF fuera de la RAM: 0x' + hex(entry));
  if (!segments.some((seg) => entryPhys >= seg.dst && entryPhys < seg.dst + seg.memsz))
    throw new Error('El punto de entrada ELF no pertenece a ningún segmento cargable: 0x' + hex(entry));
  return { type, machine, entry, phoff, phentsize, phnum, segments, byteLength: bytes.byteLength };
}

function loadELF(cpu, buf) {
  const bytes = elfBytes(buf);
  const info = inspectELF(bytes);
  // Validamos todos los segmentos antes de modificar RAM para que una carga fallida
  // nunca deje el sistema en un estado parcialmente sobrescrito.
  cpu.ram.fill(0);
  for (const seg of info.segments) {
    if (seg.filesz) cpu.ram.set(bytes.subarray(seg.off, seg.off + seg.filesz), seg.dst);
    if (seg.memsz > seg.filesz) cpu.ram.fill(0, seg.dst + seg.filesz, seg.dst + seg.memsz);
  }
  cpu.reset(info.entry);
  return info.entry;
}
function loadBIOS(cpu, buf) {
  const bytes = elfBytes(buf);
  if (bytes.byteLength !== BIOS_SIZE) throw new Error('La BIOS debe ser de 4 MB exactos (' + bytes.byteLength + ')');
  cpu.bios.set(bytes);
  return true;
}
