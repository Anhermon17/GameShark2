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
    this.syscall = null;                          // gancho HLE: (cpu) => void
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
        if (rt === 0) { if (a < 0) this.npc = tgt; }        // BLTZ
        else if (rt === 1) { if (a >= 0) this.npc = tgt; }  // BGEZ
        else this.unimplemented(ins, pc);
        break;
      case 0x02: this.npc = jtgt; break;                                // J
      case 0x03: this.set(31, pc + 8); this.npc = jtgt; break;          // JAL
      case 0x04: if (a === b) this.npc = tgt; break;                    // BEQ
      case 0x05: if (a !== b) this.npc = tgt; break;                    // BNE
      case 0x06: if (a <= 0) this.npc = tgt; break;                     // BLEZ
      case 0x07: if (a > 0) this.npc = tgt; break;                      // BGTZ
      case 0x08: case 0x09: this.set(rt, a + simm); break;              // ADDI/ADDIU (sin excepción de desbordamiento)
      case 0x0A: this.set(rt, a < simm ? 1 : 0); break;                 // SLTI
      case 0x0B: this.set(rt, (a >>> 0) < (simm >>> 0) ? 1 : 0); break; // SLTIU
      case 0x0C: this.set(rt, a & imm); break;                          // ANDI
      case 0x0D: this.set(rt, a | imm); break;                          // ORI
      case 0x0E: this.set(rt, a ^ imm); break;                          // XORI
      case 0x0F: this.set(rt, imm << 16); break;                        // LUI
      case 0x20: this.set(rt, this.dv.getInt8(this.phys(a + simm, 1))); break;          // LB
      case 0x21: this.set(rt, this.dv.getInt16(this.phys(a + simm, 2), true)); break;   // LH
      case 0x23: this.set(rt, this.dv.getInt32(this.phys(a + simm, 4), true)); break;   // LW
      case 0x24: this.set(rt, this.dv.getUint8(this.phys(a + simm, 1))); break;         // LBU
      case 0x25: this.set(rt, this.dv.getUint16(this.phys(a + simm, 2), true)); break;  // LHU
      case 0x28: this.dv.setUint8(this.phys(a + simm, 1), b); break;                    // SB
      case 0x29: this.dv.setUint16(this.phys(a + simm, 2), b, true); break;             // SH
      case 0x2B: this.dv.setInt32(this.phys(a + simm, 4), b, true); break;              // SW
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
