// Núcleo mínimo del Emotion Engine (MIPS R5900), escrito desde cero.
// Hito 1: registros de 128 bits (por ahora solo se usan los 32 bits bajos),
// instrucciones enteras básicas, ranuras de retardo y cargador de ELF.
const RAM_SIZE = 32 * 1024 * 1024; // la RAM del EE son 32 MB
const REG_NAMES = ['zero','at','v0','v1','a0','a1','a2','a3','t0','t1','t2','t3','t4','t5','t6','t7',
                   's0','s1','s2','s3','s4','s5','s6','s7','t8','t9','k0','k1','gp','sp','fp','ra'];
const hex = (v) => (v >>> 0).toString(16).padStart(8, '0');

class R5900 {
  constructor() {
    this.ram = new Uint8Array(RAM_SIZE);
    this.dv = new DataView(this.ram.buffer);      // la PS2 es little-endian
    this.gpr = new Uint32Array(32 * 4);           // 128 bits por registro = 4 palabras
    this.hi = 0; this.lo = 0;
    this.syscall = null;                          // gancho HLE: (cpu) => void
    this.hwLog = new Set();                       // para no repetir logs de hardware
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
  }

  get(r) { return this.gpr[r * 4] | 0; }
  set(r, v) {                                     // un resultado de 32 bits se extiende con signo a 64
    if (r) { v |= 0; this.gpr[r * 4] = v; this.gpr[r * 4 + 1] = v >> 31; }
  }
  get64(r) { return BigInt(this.gpr[r * 4] >>> 0) | (BigInt(this.gpr[r * 4 + 1] >>> 0) << 32n); }
  set64(r, v) {
    if (r) {
      v = BigInt.asUintN(64, v);
      this.gpr[r * 4] = Number(v & 0xFFFFFFFFn) >>> 0;
      this.gpr[r * 4 + 1] = Number((v >> 32n) & 0xFFFFFFFFn) >>> 0;
    }
  }

  // Devuelve la dirección física, o -1 si es hardware (para que el llamante decida).
  // Regiones de la PS2:
  //   0x00000000 - 0x01FFFFFF  RAM (32 MB)
  //   0x10000000 - 0x1000FFFF  Registros EE (timers, INTC, DMAC, GIF, VIF, GS, SIF...)
  //   0x11000000 - 0x1100FFFF  VU0/VU1
  //   0x1FC00000 - 0x1FFFFFFF  BIOS ROM (4 MB)
  //   0x20000000 - 0x2FFFFFFF  scratchpad / otra RAM
  phys(addr, size) {
    const region = (addr >>> 28) & 0xF;
    const offset = addr & 0x0FFFFFFF;
    // RAM normal
    if ((addr & 0x1FFFFFFF) < RAM_SIZE) {
      const p = (addr & 0x1FFFFFFF) >>> 0;
      if (p + size > RAM_SIZE) throw new Error('Acceso fuera de RAM: 0x' + hex(addr));
      return p;
    }
    // BIOS ROM (solo lectura; devolvemos una zona "vacía" en RAM para no crashear)
    if (addr >= 0x1FC00000 && addr < 0x20000000) {
      throw new Error('Acceso a BIOS ROM no implementado: 0x' + hex(addr));
    }
    // Hardware: devolvemos una dirección "scratch" dentro de RAM para no crashear,
    // y logueamos una sola vez cada región tocada.
    const key = 'hw@' + hex(addr & 0xFFFF0000);
    if (!this.hwLog.has(key)) {
      this.hwLog.add(key);
      console.warn('[HW] acceso no implementado a ' + hex(addr) + ' (size=' + size + ')');
    }
    return 0; // dirección 0 de RAM, usada como buffer dummy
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
      case 0x01: this.regimm(ins, pc, rt, a, tgt); break;
      case 0x02: this.npc = jtgt; break;                                // J
      case 0x03: this.set(31, pc + 8); this.npc = jtgt; break;          // JAL
      case 0x04: if (a === b) this.npc = tgt; break;                    // BEQ
      case 0x05: if (a !== b) this.npc = tgt; break;                    // BNE
      case 0x06: if (a <= 0) this.npc = tgt; break;                     // BLEZ
      case 0x07: if (a > 0) this.npc = tgt; break;                      // BGTZ
      case 0x08: case 0x09: this.set(rt, a + simm); break;              // ADDI/ADDIU
      case 0x0A: this.set(rt, a < simm ? 1 : 0); break;                 // SLTI
      case 0x0B: this.set(rt, (a >>> 0) < (simm >>> 0) ? 1 : 0); break; // SLTIU
      case 0x0C: this.set(rt, a & imm); break;                          // ANDI
      case 0x0D: this.set(rt, a | imm); break;                          // ORI
      case 0x0E: this.set(rt, a ^ imm); break;                          // XORI
      case 0x0F: this.set(rt, imm << 16); break;                        // LUI
      case 0x10: break;                                                 // COP0: ignorado (sin CP0 aún)
      case 0x11: this.cop1(ins, pc, rs, rt, rd, sh); break;             // COP1 (FPU): stubs
      case 0x14: if (a === b) this.npc = tgt; break;                    // BEQL (branch likely)
      case 0x15: if (a !== b) this.npc = tgt; break;                    // BNEL
      case 0x16: if (a <= 0) this.npc = tgt; break;                     // BLEZL
      case 0x17: if (a > 0) this.npc = tgt; break;                      // BGTZL
      case 0x1C: this.special2(ins, pc, rd, sh, a, b); break;           // SPECIAL2 (MADD, etc.)
      case 0x1F: this.special3(ins, pc, rd, sh, a, b); break;           // SPECIAL3
      case 0x20: this.set(rt, this.dv.getInt8(this.phys(a + simm, 1))); break;          // LB
      case 0x21: this.set(rt, this.dv.getInt16(this.phys(a + simm, 2), true)); break;   // LH
      case 0x22: this.set(rt, this.lwl(a + simm, b)); break;                             // LWL
      case 0x23: this.set(rt, this.dv.getInt32(this.phys(a + simm, 4), true)); break;   // LW
      case 0x24: this.set(rt, this.dv.getUint8(this.phys(a + simm, 1))); break;         // LBU
      case 0x25: this.set(rt, this.dv.getUint16(this.phys(a + simm, 2), true)); break;  // LHU
      case 0x26: this.set(rt, this.lwr(a + simm, b)); break;                             // LWR
      case 0x28: this.dv.setUint8(this.phys(a + simm, 1), b); break;                    // SB
      case 0x29: this.dv.setUint16(this.phys(a + simm, 2), b, true); break;             // SH
      case 0x2A: this.swl(a + simm, b); break;                                           // SWL
      case 0x2B: this.dv.setInt32(this.phys(a + simm, 4), b, true); break;              // SW
      case 0x2E: this.swr(a + simm, b); break;                                           // SWR
      case 0x2F: break;                                                 // CACHE: ignorado
      case 0x30: this.set(rt, this.dv.getInt32(this.phys(a + simm, 4), true)); break;   // LL (como LW)
      case 0x31: break;                                                 // LWC1 (FPU): stub
      case 0x33: break;                                                 // PREF: ignorado
      case 0x38: this.dv.setInt32(this.phys(a + simm, 4), b, true); break;              // SC (como SW)
      case 0x39: break;                                                 // SWC1 (FPU): stub
      default: this.unimplemented(ins, pc);
    }
  }

  regimm(ins, pc, rt, a, tgt) {
    switch (rt) {
      case 0x00: if (a < 0) this.npc = tgt; break;                      // BLTZ
      case 0x01: if (a >= 0) this.npc = tgt; break;                     // BGEZ
      case 0x02: if (a < 0) this.npc = tgt; break;                      // BLTZL
      case 0x03: if (a >= 0) this.npc = tgt; break;                     // BGEZL
      case 0x10: this.set(31, pc + 8); if (a < 0) this.npc = tgt; break;   // BLTZAL
      case 0x11: this.set(31, pc + 8); if (a >= 0) this.npc = tgt; break;  // BGEZAL
      default: this.unimplemented(ins, pc);
    }
  }

  special(ins, pc, rd, sh, a, b) {
    switch (ins & 63) {
      case 0x00: this.set(rd, b << sh); break;                 // SLL (con todo a cero es NOP)
      case 0x02: this.set(rd, b >>> sh); break;                // SRL
      case 0x03: this.set(rd, b >> sh); break;                 // SRA
      case 0x04: this.set(rd, b << (a & 31)); break;           // SLLV
      case 0x06: this.set(rd, b >>> (a & 31)); break;          // SRLV
      case 0x07: this.set(rd, b >> (a & 31)); break;           // SRAV
      case 0x08: this.npc = a >>> 0; break;                    // JR
      case 0x09: this.set(rd, pc + 8); this.npc = a >>> 0; break; // JALR
      case 0x0A: if (b === 0) this.set(rd, a); break;          // MOVZ
      case 0x0B: if (b !== 0) this.set(rd, a); break;         // MOVN
      case 0x0C:                                               // SYSCALL
        if (!this.syscall) throw new Error('SYSCALL sin manejador en PC 0x' + hex(pc));
        this.syscall(this); break;
      case 0x0D: break;                                        // BREAK: ignorado (como NOP)
      case 0x0F: break;                                        // SYNC
      case 0x10: this.set(rd, this.hi); break;                 // MFHI
      case 0x11: this.hi = a; break;                           // MTHI
      case 0x12: this.set(rd, this.lo); break;                 // MFLO
      case 0x13: this.lo = a; break;                           // MTLO
      case 0x18: { const p = BigInt(a) * BigInt(b);            // MULT
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); break; }
      case 0x19: { const p = BigInt(a >>> 0) * BigInt(b >>> 0); // MULTU
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); break; }
      case 0x1A: if (b !== 0) { this.lo = (a / b) | 0; this.hi = (a % b) | 0; } break;   // DIV
      case 0x1B: if (b !== 0) { const x = a >>> 0, y = b >>> 0;                            // DIVU
        this.lo = Math.floor(x / y) | 0; this.hi = (x % y) | 0; } break;
      case 0x20: case 0x21: this.set(rd, a + b); break;        // ADD/ADDU
      case 0x22: case 0x23: this.set(rd, a - b); break;        // SUB/SUBU
      case 0x24: this.set(rd, a & b); break;                   // AND
      case 0x25: this.set(rd, a | b); break;                   // OR
      case 0x26: this.set(rd, a ^ b); break;                   // XOR
      case 0x27: this.set(rd, ~(a | b)); break;                // NOR
      case 0x2A: this.set(rd, a < b ? 1 : 0); break;           // SLT
      case 0x2B: this.set(rd, (a >>> 0) < (b >>> 0) ? 1 : 0); break; // SLTU
      case 0x2C: case 0x2D: this.set(rd, a + b); break;        // DADD/DADDU (32-bit truncado)
      case 0x2E: case 0x2F: this.set(rd, a - b); break;        // DSUB/DSUBU
      default: this.unimplemented(ins, pc);
    }
  }

  special2(ins, pc, rd, sh, a, b) {
    switch (ins & 63) {
      case 0x00: {                                             // MADD
        const acc = (BigInt(this.hi) << 32n) | BigInt(this.lo >>> 0);
        const p = BigInt(a) * BigInt(b);
        const r = BigInt.asIntN(64, acc + p);
        this.lo = Number(BigInt.asIntN(32, r));
        this.hi = Number(BigInt.asIntN(32, r >> 32n));
        break;
      }
      case 0x01: {                                             // MADDU
        const acc = (BigInt(this.hi >>> 0) << 32n) | BigInt(this.lo >>> 0);
        const p = BigInt(a >>> 0) * BigInt(b >>> 0);
        const r = BigInt.asUintN(64, acc + p);
        this.lo = Number(BigInt.asIntN(32, r));
        this.hi = Number(BigInt.asIntN(32, r >> 32n));
        break;
      }
      case 0x20: this.set(rd, a); break;                       // CLZ (aprox: si a=0 -> 32)
      case 0x21: this.set(rd, a); break;                       // CLO
      case 0x04: {                                             // MSUB
        const acc = (BigInt(this.hi) << 32n) | BigInt(this.lo >>> 0);
        const p = BigInt(a) * BigInt(b);
        const r = BigInt.asIntN(64, acc - p);
        this.lo = Number(BigInt.asIntN(32, r));
        this.hi = Number(BigInt.asIntN(32, r >> 32n));
        break;
      }
      case 0x05: {                                             // MSUBU
        const acc = (BigInt(this.hi >>> 0) << 32n) | BigInt(this.lo >>> 0);
        const p = BigInt(a >>> 0) * BigInt(b >>> 0);
        const r = BigInt.asUintN(64, acc - p);
        this.lo = Number(BigInt.asIntN(32, r));
        this.hi = Number(BigInt.asIntN(32, r >> 32n));
        break;
      }
      default: this.unimplemented(ins, pc);
    }
  }

  special3(ins, pc, rd, sh, a, b) {
    switch (ins & 63) {
      case 0x00: { // EXT: extrae bits (rt, pos=sh, size=rd+1)
        const size = rd + 1;
        const mask = size >= 32 ? 0xFFFFFFFF : ((1 << size) - 1);
        this.set(b, (a >>> sh) & mask); // nota: en R5900 los campos van distinto; aprox
        break;
      }
      default: this.unimplemented(ins, pc);
    }
  }

  cop1(ins, pc, rs, rt, rd, sh) {
    // FPU: por ahora ignoramos. Muchos juegos usan COP1 para matemáticas básicas.
    // Un stub silencioso permite avanzar más en el boot.
    // (Si necesitas depurar, cambia el break por un console.warn.)
    switch (rs) {
      case 0x00: break; // MFC1
      case 0x04: break; // MTC1
      case 0x08: break; // BC1 (branch): no saltamos -> puede desviar el flujo
      default: break;
    }
  }

  // LWL/LWR/SWL/SWR: operaciones de carga/almacén no alineadas.
  // En MIPS little-endian, LWL carga los bytes altos de la palabra y LWR los bajos.
  lwl(addr, cur) {
    const aligned = addr & ~3;
    const shift = (addr & 3) * 8;            // 0, 8, 16, 24
    const w = this.dv.getUint32(this.phys(aligned, 4), true);
    const mask = 0xFFFFFFFF >>> (24 - shift);
    return ((w << (24 - shift)) | (cur & ~mask)) | 0;
  }
  lwr(addr, cur) {
    const aligned = addr & ~3;
    const shift = (addr & 3) * 8;
    const w = this.dv.getUint32(this.phys(aligned, 4), true);
    const mask = 0xFFFFFFFF >>> shift;
    return ((w >>> shift) | (cur & ~mask)) | 0;
  }
  swl(addr, val) {
    const aligned = addr & ~3;
    const shift = (addr & 3) * 8;
    const cur = this.dv.getUint32(this.phys(aligned, 4), true);
    const mask = 0xFFFFFFFF >>> (24 - shift);
    const merged = ((val >>> (24 - shift)) | (cur & ~mask)) | 0;
    this.dv.setUint32(this.phys(aligned, 4), merged >>> 0, true);
  }
  swr(addr, val) {
    const aligned = addr & ~3;
    const shift = (addr & 3) * 8;
    const cur = this.dv.getUint32(this.phys(aligned, 4), true);
    const mask = 0xFFFFFFFF >>> shift;
    const merged = ((val << shift) | (cur & ~mask)) | 0;
    this.dv.setUint32(this.phys(aligned, 4), merged >>> 0, true);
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
