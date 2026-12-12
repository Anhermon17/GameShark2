// Núcleo mínimo del Emotion Engine (MIPS R5900), escrito desde cero.
// Hito 1: registros de 128 bits (por ahora solo se usan los 32 bits bajos),
// instrucciones enteras básicas, ranuras de retardo y cargador de ELF.
const RAM_SIZE = 32 * 1024 * 1024; // la RAM del EE son 32 MB
const M64 = 0xFFFFFFFFFFFFFFFFn;
const MAXF = 3.4028234663852886e38;   // el FPU del EE no tiene infinito: satura al mayor valor
const REG_NAMES = ['zero','at','v0','v1','a0','a1','a2','a3','t0','t1','t2','t3','t4','t5','t6','t7',
                   's0','s1','s2','s3','s4','s5','s6','s7','t8','t9','k0','k1','gp','sp','fp','ra'];
const hex = (v) => (v >>> 0).toString(16).padStart(8, '0');

class R5900 {
  constructor() {
    this.ram = new Uint8Array(RAM_SIZE);
    this.dv = new DataView(this.ram.buffer);      // la PS2 es little-endian
    this.gpr = new Uint32Array(32 * 4);           // 128 bits por registro = 4 palabras
    this.cp0 = new Int32Array(32);                // coprocesador 0 (mínimo)
    this.fpr = new Float32Array(32);              // FPU (COP1): 32 registros de 32 bits
    this.fbits = new Uint32Array(this.fpr.buffer); // mismos registros vistos como bits
    this.syscall = null;                          // gancho HLE: (cpu) => void
    this.log = null; this.sio = null;             // ganchos: registro de eventos y salida de texto (SIO)
    this.reset(0);
  }

  reset(entry) {
    this.gpr.fill(0);
    this.hi = 0; this.lo = 0;
    this.pc = entry >>> 0;
    this.npc = (entry + 4) >>> 0;
    this.halted = false;
    this.steps = 0;
    this.set(29, RAM_SIZE - 0x1000);              // $sp cerca del final de la RAM
    this.cp0.fill(0); this.cp0[15] = 0x2E20;      // PRId del R5900
    this.fpr.fill(0); this.acc = 0; this.fcr31 = 0;
  }

  get(r) { return this.gpr[r * 4] | 0; }
  set(r, v) {                                     // un resultado de 32 bits se extiende con signo a 64
    if (r) { v |= 0; this.gpr[r * 4] = v; this.gpr[r * 4 + 1] = v >> 31; }
  }

  // Acceso a los 64 bits bajos de un registro (BigInt: primero correcto, optimizable después).
  get64(r) { return (BigInt(this.gpr[r * 4 + 1]) << 32n) | BigInt(this.gpr[r * 4]); }
  set64(r, v) {
    if (r) { v = BigInt.asUintN(64, v); this.gpr[r * 4] = Number(v & 0xFFFFFFFFn); this.gpr[r * 4 + 1] = Number(v >> 32n); }
  }
  mov(rd, rs) { if (rd) { this.gpr[rd * 4] = this.gpr[rs * 4]; this.gpr[rd * 4 + 1] = this.gpr[rs * 4 + 1]; } }
  eq(x, y) { return this.gpr[x * 4] === this.gpr[y * 4] && this.gpr[x * 4 + 1] === this.gpr[y * 4 + 1]; }
  neg(x) { return (this.gpr[x * 4 + 1] | 0) < 0; }
  zero(x) { return this.gpr[x * 4] === 0 && this.gpr[x * 4 + 1] === 0; }
  lt(x, y) {                                      // comparación con signo de 64 bits
    const xh = this.gpr[x * 4 + 1] | 0, yh = this.gpr[y * 4 + 1] | 0;
    return xh < yh || (xh === yh && this.gpr[x * 4] < this.gpr[y * 4]);
  }
  ltu(x, y) {                                     // comparación sin signo de 64 bits
    const xh = this.gpr[x * 4 + 1], yh = this.gpr[y * 4 + 1];
    return xh < yh || (xh === yh && this.gpr[x * 4] < this.gpr[y * 4]);
  }
  lti(x, simm) {                                  // contra un inmediato con signo extendido
    const xh = this.gpr[x * 4 + 1] | 0, ih = simm >> 31;
    return xh < ih || (xh === ih && this.gpr[x * 4] < (simm >>> 0));
  }
  ltiu(x, simm) {
    const xh = this.gpr[x * 4 + 1], ih = (simm >> 31) >>> 0;
    return xh < ih || (xh === ih && this.gpr[x * 4] < (simm >>> 0));
  }
  likely(taken, tgt) {                            // rama "likely": si no se toma, se anula la ranura de retardo
    if (taken) this.npc = tgt; else { this.pc = this.npc; this.npc = (this.npc + 4) >>> 0; }
  }
  regimm(ins, pc, rs, rt, tgt) {                  // BLTZ/BGEZ y sus variantes L, AL y ALL
    if (rt & ~0x13) this.unimplemented(ins, pc);
    const neg = this.neg(rs);                     // se lee antes de enlazar (rs podría ser $ra)
    if (rt & 0x10) this.set(31, pc + 8);
    const taken = (rt & 1) ? !neg : neg;
    if (rt & 2) this.likely(taken, tgt); else if (taken) this.npc = tgt;
  }

  // Cargas y guardados no alineados (little-endian): trabajan sobre la palabra alineada que contiene la dirección.
  lwl(rt, addr) {
    const sh = 8 * (3 - (addr & 3)), w = this.dv.getUint32(this.phys(addr & ~3, 4), true);
    this.set(rt, (this.gpr[rt * 4] & ((1 << sh) - 1)) | (w << sh));
  }
  lwr(rt, addr) {
    const k = addr & 3, sh = 8 * k, w = this.dv.getUint32(this.phys(addr & ~3, 4), true);
    const v = ((this.gpr[rt * 4] & ~(0xFFFFFFFF >>> sh)) | (w >>> sh)) >>> 0;
    if (k === 0) this.set(rt, v);                 // palabra completa: se extiende el signo
    else if (rt) this.gpr[rt * 4] = v;            // parcial: los 32 bits altos se conservan
  }
  swl(rt, addr) {
    const sh = 8 * (3 - (addr & 3)), p = this.phys(addr & ~3, 4);
    this.dv.setUint32(p, ((this.dv.getUint32(p, true) & ~(0xFFFFFFFF >>> sh)) | (this.gpr[rt * 4] >>> sh)) >>> 0, true);
  }
  swr(rt, addr) {
    const sh = 8 * (addr & 3), p = this.phys(addr & ~3, 4);
    this.dv.setUint32(p, ((this.dv.getUint32(p, true) & ((1 << sh) - 1)) | (this.gpr[rt * 4] << sh)) >>> 0, true);
  }
  rd64(addr) { const p = this.phys(addr & ~7, 8); return (BigInt(this.dv.getUint32(p + 4, true)) << 32n) | BigInt(this.dv.getUint32(p, true)); }
  wr64(addr, v) { const p = this.phys(addr & ~7, 8); this.dv.setUint32(p, Number(v & 0xFFFFFFFFn), true); this.dv.setUint32(p + 4, Number(v >> 32n), true); }
  ldl(rt, addr) { const sh = BigInt(8 * (7 - (addr & 7))); this.set64(rt, (this.get64(rt) & ((1n << sh) - 1n)) | (this.rd64(addr) << sh)); }
  ldr(rt, addr) { const sh = BigInt(8 * (addr & 7)); this.set64(rt, (this.get64(rt) & ~(M64 >> sh)) | (this.rd64(addr) >> sh)); }
  sdl(rt, addr) { const sh = BigInt(8 * (7 - (addr & 7))); this.wr64(addr, (this.rd64(addr) & ~(M64 >> sh)) | (this.get64(rt) >> sh)); }
  sdr(rt, addr) { const sh = BigInt(8 * (addr & 7)); this.wr64(addr, ((this.rd64(addr) & ((1n << sh) - 1n)) | (this.get64(rt) << sh)) & M64); }

  store(ea, size, v) {                            // guardado con soporte de registros de hardware (MMIO)
    const pa = (ea & 0x1FFFFFFF) >>> 0;
    if (pa >= RAM_SIZE) { this.mmioWrite(pa, v); return; }
    if (size === 1) this.dv.setUint8(pa, v); else if (size === 2) this.dv.setUint16(pa, v, true); else this.dv.setInt32(pa, v, true);
  }
  mmioWrite(pa, v) {
    if (pa === 0x1000F180) { if (this.sio) this.sio(v & 0xFF); return; }   // SIO_TXFIFO: aquí sale el printf por serie
    this.mmioLog = this.mmioLog || new Set();
    if (!this.mmioLog.has(pa)) {                  // cada dirección se anota una sola vez
      this.mmioLog.add(pa);
      if (this.log) this.log('[MMIO] escritura 0x' + hex(pa) + ' = 0x' + hex(v) + ' (aún sin hardware)');
    }
  }

  cop0(ins, pc, rs, rt, rd) {
    if (rs === 0) this.set(rt, rd === 9 ? this.steps : this.cp0[rd]);        // MFC0 (Count = pasos ejecutados)
    else if (rs === 4) this.cp0[rd] = this.gpr[rt * 4] | 0;                  // MTC0
    else if (rs === 0x10 && (ins & 63) === 0x38) this.cp0[12] |= 1 << 16;    // EI
    else if (rs === 0x10 && (ins & 63) === 0x39) this.cp0[12] &= ~(1 << 16); // DI
    else this.unimplemented(ins, pc);
  }

  fr(v) {                                         // aproxima el FPU del EE: sin NaN ni infinito, sin denormales
    v = Math.fround(v);
    if (v !== v) return 0;
    if (v === Infinity) return MAXF;
    if (v === -Infinity) return -MAXF;
    return Math.abs(v) < 1.1754943508222875e-38 ? 0 : v;
  }
  fc(c) { this.fcr31 = c ? (this.fcr31 | (1 << 23)) : (this.fcr31 & ~(1 << 23)); }

  cop1(ins, pc, fmt, ft, fs, fd, tgt) {           // en MFC1/MTC1/CFC1/CTC1/BC1, "ft" es el campo rt de la instrucción
    const f = this.fpr, B = this.fbits;
    switch (fmt) {
      case 0x00: this.set(ft, B[fs]); break;                                           // MFC1
      case 0x02: this.set(ft, fs === 31 ? this.fcr31 : fs === 0 ? 0x2E00 : 0); break;  // CFC1
      case 0x04: B[fs] = this.gpr[ft * 4]; break;                                      // MTC1
      case 0x06: if (fs === 31) this.fcr31 = this.gpr[ft * 4] | 0; break;              // CTC1
      case 0x08: {                                                                     // BC1F/BC1T/BC1FL/BC1TL
        if (ft > 3) this.unimplemented(ins, pc);
        const c = (this.fcr31 >>> 23) & 1, taken = (ft & 1) ? c === 1 : c === 0;
        if (ft & 2) this.likely(taken, tgt); else if (taken) this.npc = tgt;
        break; }
      case 0x10: this.fpuS(ins, pc, ft, fs, fd); break;
      case 0x14: if ((ins & 63) === 0x20) f[fd] = this.fr(B[fs] | 0); else this.unimplemented(ins, pc); break;  // CVT.S.W
      default: this.unimplemented(ins, pc);
    }
  }

  fpuS(ins, pc, ft, fs, fd) {                     // operaciones de precisión simple
    const f = this.fpr, x = f[fs], y = f[ft];
    switch (ins & 63) {
      case 0x00: f[fd] = this.fr(x + y); break;                                        // ADD.S
      case 0x01: f[fd] = this.fr(x - y); break;                                        // SUB.S
      case 0x02: f[fd] = this.fr(x * y); break;                                        // MUL.S
      case 0x03: f[fd] = this.fr(y === 0 ? (x < 0 ? -MAXF : MAXF) : x / y); break;     // DIV.S
      case 0x04: f[fd] = this.fr(Math.sqrt(Math.abs(y))); break;                       // SQRT.S
      case 0x05: f[fd] = Math.abs(x); break;                                           // ABS.S
      case 0x06: this.fbits[fd] = this.fbits[fs]; break;                               // MOV.S
      case 0x07: f[fd] = -x; break;                                                    // NEG.S
      case 0x16: f[fd] = this.fr(y === 0 ? MAXF : x / Math.sqrt(Math.abs(y))); break;  // RSQRT.S
      case 0x18: this.acc = this.fr(x + y); break;                                     // ADDA.S
      case 0x19: this.acc = this.fr(x - y); break;                                     // SUBA.S
      case 0x1A: this.acc = this.fr(x * y); break;                                     // MULA.S
      case 0x1C: f[fd] = this.fr(this.acc + x * y); break;                             // MADD.S
      case 0x1D: f[fd] = this.fr(this.acc - x * y); break;                             // MSUB.S
      case 0x1E: this.acc = this.fr(this.acc + x * y); break;                          // MADDA.S
      case 0x1F: this.acc = this.fr(this.acc - x * y); break;                          // MSUBA.S
      case 0x24: this.fbits[fd] = Math.max(-2147483648, Math.min(2147483647, Math.trunc(x))); break;  // CVT.W.S
      case 0x28: f[fd] = Math.max(x, y); break;                                        // MAX.S
      case 0x29: f[fd] = Math.min(x, y); break;                                        // MIN.S
      case 0x30: this.fc(false); break;                                                // C.F.S
      case 0x32: this.fc(x === y); break;                                              // C.EQ.S
      case 0x34: this.fc(x < y); break;                                                // C.LT.S
      case 0x36: this.fc(x <= y); break;                                               // C.LE.S
      default: this.unimplemented(ins, pc);
    }
  }

  phys(addr, size) {                              // kseg0/kseg1/kuseg: se enmascara a dirección física
    const p = (addr & 0x1FFFFFFF) >>> 0;
    if (p + size > RAM_SIZE) throw new Error('Acceso a memoria sin mapear: 0x' + hex(addr) + ' (aquí irán los registros de hardware)');
    return p;
  }

  unimplemented(ins, pc) {
    this.pc = pc >>> 0;
    throw new Error('Instrucción no implementada 0x' + hex(ins) + ' en PC 0x' + hex(pc));
  }

  step() {
    const pc = this.pc;
    const ins = this.dv.getUint32(this.phys(pc, 4), true);
    this.pc = this.npc;                           // ranura de retardo: el salto cambia npc, no pc
    this.npc = (this.npc + 4) >>> 0;
    this.steps++;

    const op = ins >>> 26, rs = (ins >>> 21) & 31, rt = (ins >>> 16) & 31, rd = (ins >>> 11) & 31, sh = (ins >>> 6) & 31;
    const imm = ins & 0xFFFF, simm = (ins << 16) >> 16;
    const a = this.get(rs), b = this.get(rt);
    const tgt = (pc + 4 + (simm << 2)) >>> 0;
    const jtgt = (((pc + 4) & 0xF0000000) | ((ins & 0x3FFFFFF) << 2)) >>> 0;

    switch (op) {
      case 0x00: this.special(ins, pc, rd, sh, a, b); break;
      case 0x01:
        this.regimm(ins, pc, rs, rt, tgt);
        break;
      case 0x02: this.npc = jtgt; break;                                // J
      case 0x03: this.set(31, pc + 8); this.npc = jtgt; break;          // JAL
      case 0x04: if (this.eq(rs, rt)) this.npc = tgt; break;                       // BEQ
      case 0x05: if (!this.eq(rs, rt)) this.npc = tgt; break;                      // BNE
      case 0x06: if (this.neg(rs) || this.zero(rs)) this.npc = tgt; break;         // BLEZ
      case 0x07: if (!this.neg(rs) && !this.zero(rs)) this.npc = tgt; break;       // BGTZ
      case 0x08: case 0x09: this.set(rt, a + simm); break;              // ADDI/ADDIU (sin excepción de desbordamiento)
      case 0x0A: this.set(rt, this.lti(rs, simm) ? 1 : 0); break;                  // SLTI
      case 0x0B: this.set(rt, this.ltiu(rs, simm) ? 1 : 0); break;                 // SLTIU
      case 0x0C: this.set(rt, a & imm); break;                          // ANDI
      case 0x0D: this.set(rt, a | imm); break;                          // ORI
      case 0x0E: this.set(rt, a ^ imm); break;                          // XORI
      case 0x0F: this.set(rt, imm << 16); break;                        // LUI
      case 0x20: this.set(rt, this.dv.getInt8(this.phys(a + simm, 1))); break;          // LB
      case 0x21: this.set(rt, this.dv.getInt16(this.phys(a + simm, 2), true)); break;   // LH
      case 0x23: this.set(rt, this.dv.getInt32(this.phys(a + simm, 4), true)); break;   // LW
      case 0x24: this.set(rt, this.dv.getUint8(this.phys(a + simm, 1))); break;         // LBU
      case 0x25: this.set(rt, this.dv.getUint16(this.phys(a + simm, 2), true)); break;  // LHU
      case 0x28: this.store(a + simm, 1, b); break;                      // SB
      case 0x29: this.store(a + simm, 2, b); break;                      // SH
      case 0x2B: this.store(a + simm, 4, b); break;                      // SW
      case 0x14: case 0x15: case 0x16: case 0x17: {                                  // BEQL/BNEL/BLEZL/BGTZL
        const le = this.neg(rs) || this.zero(rs);
        this.likely(op === 0x14 ? this.eq(rs, rt) : op === 0x15 ? !this.eq(rs, rt) : op === 0x16 ? le : !le, tgt);
        break; }
      case 0x18: case 0x19: this.set64(rt, this.get64(rs) + BigInt(simm)); break;  // DADDI/DADDIU
      case 0x1E: { const p = this.phys((a + simm) & ~15, 16);                      // LQ (128 bits, alineado a 16)
        if (rt) for (let k = 0; k < 4; k++) this.gpr[rt * 4 + k] = this.dv.getUint32(p + k * 4, true);
        break; }
      case 0x1F: { const p = this.phys((a + simm) & ~15, 16);                      // SQ
        for (let k = 0; k < 4; k++) this.dv.setUint32(p + k * 4, this.gpr[rt * 4 + k], true);
        break; }
      case 0x27: this.set64(rt, BigInt(this.dv.getUint32(this.phys(a + simm, 4), true))); break; // LWU
      case 0x37: { const p = this.phys(a + simm, 8);                               // LD
        if (rt) { this.gpr[rt * 4] = this.dv.getUint32(p, true); this.gpr[rt * 4 + 1] = this.dv.getUint32(p + 4, true); }
        break; }
      case 0x3F: { const p = this.phys(a + simm, 8);                               // SD
        this.dv.setUint32(p, this.gpr[rt * 4], true); this.dv.setUint32(p + 4, this.gpr[rt * 4 + 1], true);
        break; }
      case 0x10: this.cop0(ins, pc, rs, rt, rd); break;                            // COP0
      case 0x11: this.cop1(ins, pc, rs, rt, rd, sh, tgt); break;                   // COP1 (FPU)
      case 0x31: this.fbits[rt] = this.dv.getUint32(this.phys(a + simm, 4), true); break;  // LWC1
      case 0x39: this.dv.setUint32(this.phys(a + simm, 4), this.fbits[rt], true); break;   // SWC1
      case 0x1A: this.ldl(rt, a + simm); break;                                    // LDL
      case 0x1B: this.ldr(rt, a + simm); break;                                    // LDR
      case 0x22: this.lwl(rt, a + simm); break;                                    // LWL
      case 0x26: this.lwr(rt, a + simm); break;                                    // LWR
      case 0x2A: this.swl(rt, a + simm); break;                                    // SWL
      case 0x2C: this.sdl(rt, a + simm); break;                                    // SDL
      case 0x2D: this.sdr(rt, a + simm); break;                                    // SDR
      case 0x2E: this.swr(rt, a + simm); break;                                    // SWR
      default: this.unimplemented(ins, pc);
    }
  }

  special(ins, pc, rd, sh, a, b) {
    const rs = (ins >>> 21) & 31, rt = (ins >>> 16) & 31;
    switch (ins & 63) {
      case 0x00: this.set(rd, b << sh); break;                 // SLL (con todo a cero es NOP)
      case 0x02: this.set(rd, b >>> sh); break;                // SRL
      case 0x03: this.set(rd, b >> sh); break;                 // SRA
      case 0x04: this.set(rd, b << (a & 31)); break;           // SLLV
      case 0x06: this.set(rd, b >>> (a & 31)); break;          // SRLV
      case 0x07: this.set(rd, b >> (a & 31)); break;           // SRAV
      case 0x08: this.npc = a >>> 0; break;                    // JR
      case 0x09: this.set(rd, pc + 8); this.npc = a >>> 0; break; // JALR
      case 0x0A: if (this.zero(rt)) this.mov(rd, rs); break;   // MOVZ
      case 0x0B: if (!this.zero(rt)) this.mov(rd, rs); break;  // MOVN
      case 0x0C:                                               // SYSCALL
        if (!this.syscall) throw new Error('SYSCALL sin manejador en PC 0x' + hex(pc));
        this.syscall(this); break;
      case 0x0F: break;                                        // SYNC
      case 0x10: this.set(rd, this.hi); break;                 // MFHI
      case 0x11: this.hi = a; break;                           // MTHI
      case 0x12: this.set(rd, this.lo); break;                 // MFLO
      case 0x13: this.lo = a; break;                           // MTLO
      case 0x18: { const p = BigInt(a) * BigInt(b);            // MULT
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); this.set(rd, this.lo); break; }
      case 0x19: { const p = BigInt(a >>> 0) * BigInt(b >>> 0); // MULTU
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); this.set(rd, this.lo); break; }
      case 0x1A: if (b !== 0) { this.lo = (a / b) | 0; this.hi = (a % b) | 0; } break;   // DIV
      case 0x1B: if (b !== 0) { const x = a >>> 0, y = b >>> 0;                            // DIVU
        this.lo = Math.floor(x / y) | 0; this.hi = (x % y) | 0; } break;
      case 0x20: case 0x21: this.set(rd, a + b); break;        // ADD/ADDU
      case 0x22: case 0x23: this.set(rd, a - b); break;        // SUB/SUBU
      case 0x24: this.set(rd, a & b); break;                   // AND
      case 0x25: this.set(rd, a | b); break;                   // OR
      case 0x26: this.set(rd, a ^ b); break;                   // XOR
      case 0x27: this.set(rd, ~(a | b)); break;                // NOR
      case 0x2A: this.set(rd, this.lt(rs, rt) ? 1 : 0); break;   // SLT
      case 0x2B: this.set(rd, this.ltu(rs, rt) ? 1 : 0); break;  // SLTU
      case 0x14: this.set64(rd, this.get64(rt) << BigInt(a & 63)); break;                    // DSLLV
      case 0x16: this.set64(rd, this.get64(rt) >> BigInt(a & 63)); break;                    // DSRLV
      case 0x17: this.set64(rd, BigInt.asIntN(64, this.get64(rt)) >> BigInt(a & 63)); break; // DSRAV
      case 0x2C: case 0x2D: this.set64(rd, this.get64(rs) + this.get64(rt)); break;          // DADD/DADDU
      case 0x2E: case 0x2F: this.set64(rd, this.get64(rs) - this.get64(rt)); break;          // DSUB/DSUBU
      case 0x38: this.set64(rd, this.get64(rt) << BigInt(sh)); break;                        // DSLL
      case 0x3A: this.set64(rd, this.get64(rt) >> BigInt(sh)); break;                        // DSRL
      case 0x3B: this.set64(rd, BigInt.asIntN(64, this.get64(rt)) >> BigInt(sh)); break;     // DSRA
      case 0x3C: this.set64(rd, this.get64(rt) << BigInt(sh + 32)); break;                   // DSLL32
      case 0x3E: this.set64(rd, this.get64(rt) >> BigInt(sh + 32)); break;                   // DSRL32
      case 0x3F: this.set64(rd, BigInt.asIntN(64, this.get64(rt)) >> BigInt(sh + 32)); break; // DSRA32
      default: this.unimplemented(ins, pc);
    }
  }

  run(maxSteps) {
    for (let n = 0; n < maxSteps && !this.halted; n++) this.step();
  }
}

// Carga un ELF de 32 bits little-endian para MIPS en la RAM y apunta el PC a su entrada.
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
    if (dv.getUint32(o, true) !== 1) continue;               // solo segmentos PT_LOAD
    const off = dv.getUint32(o + 4, true), vaddr = dv.getUint32(o + 8, true);
    const filesz = dv.getUint32(o + 16, true), memsz = dv.getUint32(o + 20, true);
    const dst = vaddr & 0x1FFFFFFF;
    if (dst + memsz > RAM_SIZE) throw new Error('Segmento fuera de la RAM: 0x' + hex(vaddr));
    cpu.ram.set(new Uint8Array(buf, off, filesz), dst);      // el resto (bss) ya está a cero
  }
  cpu.reset(entry);
  return entry;
}
