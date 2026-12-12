// Núcleo del Emotion Engine (MIPS R5900) con bus de hardware, 64/128 bits, FPU básica y cargas/almacenamientos no alineados.
const RAM_SIZE = 32 * 1024 * 1024;
const REG_NAMES = ['zero','at','v0','v1','a0','a1','a2','a3','t0','t1','t2','t3','t4','t5','t6','t7',
                   's0','s1','s2','s3','s4','s5','s6','s7','t8','t9','k0','k1','gp','sp','fp','ra'];
const hex = (v) => (v >>> 0).toString(16).padStart(8, '0');
const hex64 = (v) => (BigInt.asUintN(64, v)).toString(16).padStart(16, '0');

class R5900 {
  constructor() {
    this.ram = new Uint8Array(RAM_SIZE);
    this.dv = new DataView(this.ram.buffer);
    this.gpr = new Uint32Array(32 * 4);       // 128 bits por registro
    this.fpr = new Float32Array(32);          // COP1 (FPU) 32 registros float
    this.fcr31 = 0;
    this.cop0 = new Uint32Array(32);
    this.syscall = null;
    this.hw = null;                           // manejador de registros mapeados (GS, INTC, Timers, DMAC, PAD)
    this.reset(0);
  }

  reset(entry) {
    this.gpr.fill(0);
    this.fpr.fill(0);
    this.cop0.fill(0);
    this.cop0[12] = 0x00010001;               // Status: IE habilitado
    this.hi = 0; this.lo = 0;
    this.pc = entry >>> 0;
    this.npc = (entry + 4) >>> 0;
    this.halted = false;
    this.steps = 0;
    this.set(29, RAM_SIZE - 0x1000);          // $sp
  }

  get(r) { return this.gpr[r * 4] | 0; }
  set(r, v) {
    if (r) { v |= 0; this.gpr[r * 4] = v; this.gpr[r * 4 + 1] = v >> 31; }
  }

  get64(r) {
    const lo = BigInt(this.gpr[r * 4] >>> 0);
    const hi = BigInt(this.gpr[r * 4 + 1] >>> 0);
    return BigInt.asIntN(64, (hi << 32n) | lo);
  }

  set64(r, v) {
    if (!r) return;
    const u = BigInt.asUintN(64, BigInt(v));
    this.gpr[r * 4] = Number(u & 0xFFFFFFFFn) >>> 0;
    this.gpr[r * 4 + 1] = Number((u >> 32n) & 0xFFFFFFFFn) >>> 0;
  }

  phys(addr) {
    return (addr & 0x1FFFFFFF) >>> 0;
  }

  read8(addr) {
    const p = this.phys(addr);
    if (p < RAM_SIZE) return this.dv.getUint8(p);
    if (this.hw) return this.hw.read(p, 1) & 0xFF;
    throw new Error('Lectura 8-bit sin mapear: 0x' + hex(addr));
  }

  read16(addr) {
    const p = this.phys(addr);
    if (p + 2 <= RAM_SIZE) return this.dv.getUint16(p, true);
    if (this.hw) return this.hw.read(p, 2) & 0xFFFF;
    throw new Error('Lectura 16-bit sin mapear: 0x' + hex(addr));
  }

  read32(addr) {
    const p = this.phys(addr);
    if (p + 4 <= RAM_SIZE) return this.dv.getInt32(p, true);
    if (this.hw) return this.hw.read(p, 4) | 0;
    throw new Error('Lectura 32-bit sin mapear: 0x' + hex(addr));
  }

  read64(addr) {
    const p = this.phys(addr);
    if (p + 8 <= RAM_SIZE) return this.dv.getBigInt64(p, true);
    if (this.hw) return BigInt.asIntN(64, BigInt(this.hw.read64(p)));
    throw new Error('Lectura 64-bit sin mapear: 0x' + hex(addr));
  }

  write8(addr, v) {
    const p = this.phys(addr);
    if (p < RAM_SIZE) { this.dv.setUint8(p, v); return; }
    if (this.hw) { this.hw.write(p, v & 0xFF, 1); return; }
    throw new Error('Escritura 8-bit sin mapear: 0x' + hex(addr));
  }

  write16(addr, v) {
    const p = this.phys(addr);
    if (p + 2 <= RAM_SIZE) { this.dv.setUint16(p, v, true); return; }
    if (this.hw) { this.hw.write(p, v & 0xFFFF, 2); return; }
    throw new Error('Escritura 16-bit sin mapear: 0x' + hex(addr));
  }

  write32(addr, v) {
    const p = this.phys(addr);
    if (p + 4 <= RAM_SIZE) { this.dv.setInt32(p, v, true); return; }
    if (this.hw) { this.hw.write(p, v >>> 0, 4); return; }
    throw new Error('Escritura 32-bit sin mapear: 0x' + hex(addr));
  }

  write64(addr, v) {
    const p = this.phys(addr);
    if (p + 8 <= RAM_SIZE) { this.dv.setBigUint64(p, BigInt.asUintN(64, BigInt(v)), true); return; }
    if (this.hw) { this.hw.write64(p, BigInt.asUintN(64, BigInt(v))); return; }
    throw new Error('Escritura 64-bit sin mapear: 0x' + hex(addr));
  }

  unimplemented(ins, pc) {
    this.pc = pc >>> 0;
    throw new Error('Instrucción no implementada 0x' + hex(ins) + ' en PC 0x' + hex(pc));
  }

  step() {
    const pc = this.pc;
    const p = this.phys(pc);
    if (p + 4 > RAM_SIZE) throw new Error('PC fuera de RAM: 0x' + hex(pc));
    const ins = this.dv.getUint32(p, true);
    this.pc = this.npc;
    this.npc = (this.npc + 4) >>> 0;
    this.steps++;

    const op = ins >>> 26, rs = (ins >>> 21) & 31, rt = (ins >>> 16) & 31, rd = (ins >>> 11) & 31, sh = (ins >>> 6) & 31;
    const imm = ins & 0xFFFF, simm = (ins << 16) >> 16;
    const a = this.get(rs), b = this.get(rt);
    const tgt = (pc + 4 + (simm << 2)) >>> 0;
    const jtgt = (((pc + 4) & 0xF0000000) | ((ins & 0x3FFFFFF) << 2)) >>> 0;

    switch (op) {
      case 0x00: this.special(ins, pc, rs, rt, rd, sh, a, b); break;
      case 0x01:
        if (rt === 0) { if (a < 0) this.npc = tgt; }              // BLTZ
        else if (rt === 1) { if (a >= 0) this.npc = tgt; }        // BGEZ
        else if (rt === 0x10) { this.set(31, pc + 8); if (a < 0) this.npc = tgt; }  // BLTZAL
        else if (rt === 0x11) { this.set(31, pc + 8); if (a >= 0) this.npc = tgt; } // BGEZAL
        else this.unimplemented(ins, pc);
        break;
      case 0x02: this.npc = jtgt; break;                            // J
      case 0x03: this.set(31, pc + 8); this.npc = jtgt; break;      // JAL
      case 0x04: if (a === b) this.npc = tgt; break;                // BEQ
      case 0x05: if (a !== b) this.npc = tgt; break;                // BNE
      case 0x06: if (a <= 0) this.npc = tgt; break;                 // BLEZ
      case 0x07: if (a > 0) this.npc = tgt; break;                  // BGTZ
      case 0x08: case 0x09: this.set(rt, a + simm); break;          // ADDI / ADDIU
      case 0x0A: this.set(rt, a < simm ? 1 : 0); break;             // SLTI
      case 0x0B: this.set(rt, (a >>> 0) < (simm >>> 0) ? 1 : 0); break; // SLTIU
      case 0x0C: this.set(rt, a & imm); break;                      // ANDI
      case 0x0D: this.set(rt, a | imm); break;                      // ORI
      case 0x0E: this.set(rt, a ^ imm); break;                      // XORI
      case 0x0F: this.set(rt, imm << 16); break;                    // LUI
      case 0x10: this.cop0Op(ins, pc, rs, rt, rd); break;           // COP0
      case 0x11: this.cop1Op(ins, pc, rs, rt, rd, sh); break;       // COP1 (FPU)
      case 0x14: if (a === b) this.npc = tgt; else { this.pc = this.npc; this.npc = (this.npc + 4) >>> 0; } break; // BEQL
      case 0x15: if (a !== b) this.npc = tgt; else { this.pc = this.npc; this.npc = (this.npc + 4) >>> 0; } break; // BNEL
      case 0x18: case 0x19: this.set64(rt, this.get64(rs) + BigInt(simm)); break; // DADDI / DADDIU
      case 0x1E: {                                                  // LQ (128-bit load)
        const base = (a + simm) & ~0xF;
        this.set64(rt, this.read64(base));
        const hi64 = BigInt.asUintN(64, this.read64(base + 8));
        if (rt) {
          this.gpr[rt * 4 + 2] = Number(hi64 & 0xFFFFFFFFn) >>> 0;
          this.gpr[rt * 4 + 3] = Number((hi64 >> 32n) & 0xFFFFFFFFn) >>> 0;
        }
        break;
      }
      case 0x1F: {                                                  // SQ (128-bit store)
        const base = (a + simm) & ~0xF;
        this.write64(base, this.get64(rt));
        const hi64 = (BigInt(this.gpr[rt * 4 + 3] >>> 0) << 32n) | BigInt(this.gpr[rt * 4 + 2] >>> 0);
        this.write64(base + 8, hi64);
        break;
      }
      case 0x20: this.set(rt, (this.read8(a + simm) << 24) >> 24); break;   // LB
      case 0x21: this.set(rt, (this.read16(a + simm) << 16) >> 16); break;  // LH
      case 0x22: {                                                          // LWL
        const addr = (a + simm) | 0;
        const shift = addr & 3;
        const aligned = addr & ~3;
        const b0 = this.read8(aligned) & 0xFF;
        const b1 = this.read8(aligned + 1) & 0xFF;
        const b2 = this.read8(aligned + 2) & 0xFF;
        const b3 = this.read8(aligned + 3) & 0xFF;
        const wordLE = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
        const shifts = [24, 16, 8, 0][shift];
        const mask = [0x00FFFFFF, 0x0000FFFF, 0x000000FF, 0x00000000][shift];
        const merged = ((wordLE << shifts) | ((b >>> 0) & mask)) | 0;
        this.set(rt, merged);
        break;
      }
      case 0x23: this.set(rt, this.read32(a + simm)); break;                // LW
      case 0x24: this.set(rt, this.read8(a + simm) & 0xFF); break;          // LBU
      case 0x25: this.set(rt, this.read16(a + simm) & 0xFFFF); break;       // LHU
      case 0x26: {                                                          // LWR
        const addr = (a + simm) | 0;
        const shift = addr & 3;
        const aligned = addr & ~3;
        const b0 = this.read8(aligned) & 0xFF;
        const b1 = this.read8(aligned + 1) & 0xFF;
        const b2 = this.read8(aligned + 2) & 0xFF;
        const b3 = this.read8(aligned + 3) & 0xFF;
        const wordLE = (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
        const shifts = [0, 8, 16, 24][shift];
        const mask = [0x00000000, 0xFF000000, 0xFFFF0000, 0xFFFFFF00][shift];
        const merged = ((wordLE >>> shifts) | ((b >>> 0) & mask)) | 0;
        this.set(rt, merged);
        break;
      }
      case 0x27: this.set(rt, this.read32(a + simm)); break;                // LWU
      case 0x28: this.write8(a + simm, b); break;                           // SB
      case 0x29: this.write16(a + simm, b); break;                          // SH
      case 0x2A: {                                                          // SWL
        const addr = (a + simm) | 0;
        const shift = addr & 3;
        const aligned = addr & ~3;
        const val = b >>> 0;
        const count = 4 - shift;
        for (let i = 0; i < count; i++) {
          this.write8(aligned + i, (val >>> ((3 - i) * 8)) & 0xFF);
        }
        break;
      }
      case 0x2B: this.write32(a + simm, b); break;                          // SW
      case 0x2E: {                                                          // SWR
        const addr = (a + simm) | 0;
        const shift = addr & 3;
        const aligned = addr & ~3;
        const val = b >>> 0;
        for (let i = 0; i <= shift; i++) {
          this.write8(aligned + i, (val >>> ((shift - i) * 8)) & 0xFF);
        }
        break;
      }
      case 0x31: {                                                          // LWC1
        const bits = this.read32(a + simm) >>> 0;
        const buf = new ArrayBuffer(4);
        new DataView(buf).setUint32(0, bits, true);
        this.fpr[rt] = new DataView(buf).getFloat32(0, true);
        break;
      }
      case 0x37: this.set64(rt, this.read64(a + simm)); break;              // LD
      case 0x39: {                                                          // SWC1
        const buf = new ArrayBuffer(4);
        new DataView(buf).setFloat32(0, this.fpr[rt], true);
        this.write32(a + simm, new DataView(buf).getUint32(0, true));
        break;
      }
      case 0x3F: this.write64(a + simm, this.get64(rt)); break;             // SD
      default: this.unimplemented(ins, pc);
    }
  }

  special(ins, pc, rs, rt, rd, sh, a, b) {
    switch (ins & 63) {
      case 0x00: this.set(rd, b << sh); break;                      // SLL
      case 0x02: this.set(rd, b >>> sh); break;                     // SRL
      case 0x03: this.set(rd, b >> sh); break;                      // SRA
      case 0x04: this.set(rd, b << (a & 31)); break;                // SLLV
      case 0x06: this.set(rd, b >>> (a & 31)); break;               // SRLV
      case 0x07: this.set(rd, b >> (a & 31)); break;                // SRAV
      case 0x08: this.npc = a >>> 0; break;                         // JR
      case 0x09: this.set(rd, pc + 8); this.npc = a >>> 0; break;   // JALR
      case 0x0A: if (b === 0) this.set(rd, a); break;               // MOVZ
      case 0x0B: if (b !== 0) this.set(rd, a); break;              // MOVN
      case 0x0C:                                                    // SYSCALL
        if (!this.syscall) throw new Error('SYSCALL sin manejador en PC 0x' + hex(pc));
        this.syscall(this); break;
      case 0x0D: throw new Error('BREAK ejecutado en PC 0x' + hex(pc));
      case 0x0F: break;                                             // SYNC
      case 0x10: this.set(rd, this.hi); break;                      // MFHI
      case 0x11: this.hi = a; break;                                // MTHI
      case 0x12: this.set(rd, this.lo); break;                      // MFLO
      case 0x13: this.lo = a; break;                                // MTLO
      case 0x14: this.set64(rd, this.get64(rt) << BigInt(a & 63)); break; // DSLLV
      case 0x16: this.set64(rd, BigInt.asUintN(64, this.get64(rt)) >> BigInt(a & 63)); break; // DSRLV
      case 0x17: this.set64(rd, this.get64(rt) >> BigInt(a & 63)); break; // DSRAV
      case 0x18: { const p = BigInt(a) * BigInt(b);
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); break; }
      case 0x19: { const p = BigInt(a >>> 0) * BigInt(b >>> 0);
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); break; }
      case 0x1A: if (b !== 0) { this.lo = (a / b) | 0; this.hi = (a % b) | 0; } break;
      case 0x1B: if (b !== 0) { const x = a >>> 0, y = b >>> 0;
        this.lo = Math.floor(x / y) | 0; this.hi = (x % y) | 0; } break;
      case 0x20: case 0x21: this.set(rd, a + b); break;             // ADD / ADDU
      case 0x22: case 0x23: this.set(rd, a - b); break;             // SUB / SUBU
      case 0x24: this.set(rd, a & b); break;                        // AND
      case 0x25: this.set(rd, a | b); break;                        // OR
      case 0x26: this.set(rd, a ^ b); break;                        // XOR
      case 0x27: this.set(rd, ~(a | b)); break;                     // NOR
      case 0x2A: this.set(rd, a < b ? 1 : 0); break;                // SLT
      case 0x2B: this.set(rd, (a >>> 0) < (b >>> 0) ? 1 : 0); break;// SLTU
      case 0x2C: case 0x2D: this.set64(rd, this.get64(rs) + this.get64(rt)); break; // DADD / DADDU
      case 0x2E: case 0x2F: this.set64(rd, this.get64(rs) - this.get64(rt)); break; // DSUB / DSUBU
      case 0x38: this.set64(rd, this.get64(rt) << BigInt(sh)); break; // DSLL
      case 0x3A: this.set64(rd, BigInt.asUintN(64, this.get64(rt)) >> BigInt(sh)); break; // DSRL
      case 0x3B: this.set64(rd, this.get64(rt) >> BigInt(sh)); break; // DSRA
      case 0x3C: this.set64(rd, this.get64(rt) << BigInt(sh + 32)); break; // DSLL32
      case 0x3E: this.set64(rd, BigInt.asUintN(64, this.get64(rt)) >> BigInt(sh + 32)); break; // DSRL32
      case 0x3F: this.set64(rd, this.get64(rt) >> BigInt(sh + 32)); break; // DSRA32
      default: this.unimplemented(ins, pc);
    }
  }

  cop0Op(ins, pc, rs, rt, rd) {
    if (rs === 0x00) this.set(rt, this.cop0[rd]);                    // MFC0
    else if (rs === 0x04) this.cop0[rd] = this.get(rt) >>> 0;       // MTC0
    else if (rs === 0x10 && (ins & 63) === 0x38) this.cop0[12] |= 1;// EI
    else if (rs === 0x10 && (ins & 63) === 0x39) this.cop0[12] &= ~1;// DI
    else if (rs === 0x10 && (ins & 63) === 0x18) {                  // ERET
      this.pc = this.cop0[14] >>> 0;
      this.npc = (this.pc + 4) >>> 0;
    } else this.unimplemented(ins, pc);
  }

  cop1Op(ins, pc, rs, rt, rd, sh) {
    const fn = ins & 63;
    if (rs === 0x00) {                                              // MFC1
      const buf = new ArrayBuffer(4);
      new DataView(buf).setFloat32(0, this.fpr[rd], true);
      this.set(rt, new DataView(buf).getInt32(0, true));
    } else if (rs === 0x04) {                                       // MTC1
      const buf = new ArrayBuffer(4);
      new DataView(buf).setInt32(0, this.get(rt), true);
      this.fpr[rd] = new DataView(buf).getFloat32(0, true);
    } else if (rs === 0x10) {                                       // S (Single float)
      const fs = this.fpr[rd], ft = this.fpr[rt];
      if (fn === 0x00) this.fpr[sh] = fs + ft;                      // ADD.S
      else if (fn === 0x01) this.fpr[sh] = fs - ft;                 // SUB.S
      else if (fn === 0x02) this.fpr[sh] = fs * ft;                 // MUL.S
      else if (fn === 0x03) this.fpr[sh] = fs / ft;                 // DIV.S
      else if (fn === 0x05) this.fpr[sh] = Math.abs(fs);            // ABS.S
      else if (fn === 0x06) this.fpr[sh] = fs;                      // MOV.S
      else if (fn === 0x07) this.fpr[sh] = -fs;                     // NEG.S
      else if (fn === 0x24) {                                       // CVT.W.S
        const buf = new ArrayBuffer(4);
        new DataView(buf).setInt32(0, Math.trunc(fs), true);
        this.fpr[sh] = new DataView(buf).getFloat32(0, true);
      } else this.unimplemented(ins, pc);
    } else if (rs === 0x14 && fn === 0x20) {                        // CVT.S.W
      const buf = new ArrayBuffer(4);
      new DataView(buf).setFloat32(0, this.fpr[rd], true);
      this.fpr[sh] = new DataView(buf).getInt32(0, true);
    } else this.unimplemented(ins, pc);
  }

  run(maxSteps) {
    for (let n = 0; n < maxSteps && !this.halted; n++) this.step();
  }
}

function loadELF(cpu, buf) {
  const dv = new DataView(buf);
  if (buf.byteLength < 52 || dv.getUint32(0, false) !== 0x7F454C46) throw new Error('No es un archivo ELF');
  if (dv.getUint8(4) !== 1 || dv.getUint8(5) !== 1) throw new Error('Se esperaba un ELF de 32 bits little-endian');
  if (dv.getUint16(18, true) !== 8) throw new Error('El ELF no es de MIPS');
  const entry = dv.getUint32(24, true), phoff = dv.getUint32(28, true);
  const phentsize = dv.getUint16(42, true), phnum = dv.getUint16(44, true);
  cpu.ram.fill(0);
  for (let k = 0; k < phnum; k++) {
    const o = phoff + k * phentsize;
    if (dv.getUint32(o, true) !== 1) continue;
    const off = dv.getUint32(o + 4, true), vaddr = dv.getUint32(o + 8, true);
    const filesz = dv.getUint32(o + 16, true), memsz = dv.getUint32(o + 20, true);
    const dst = vaddr & 0x1FFFFFFF;
    if (dst + memsz > RAM_SIZE) throw new Error('Segmento fuera de la RAM: 0x' + hex(vaddr));
    cpu.ram.set(new Uint8Array(buf, off, filesz), dst);
  }
  cpu.reset(entry);
  return entry;
}
