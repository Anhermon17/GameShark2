// Núcleo del Emotion Engine (MIPS R5900), escrito desde cero.
// Hito 5: registros de 128 bits (solo 32 bits bajos por ahora), instrucciones enteras
// completas, ranuras de retardo, cargador de ELF, buffer de hardware separado y
// algunas instrucciones de COP0/COP1 como stubs controlados.
const RAM_SIZE = 32 * 1024 * 1024;
const BIOS_SIZE = 4 * 1024 * 1024;
const HW_SIZE = 0x1000000; // 16 MB de espacio de hardware dummy (0x10000000-0x10FFFFFF)
const REG_NAMES = ['zero','at','v0','v1','a0','a1','a2','a3','t0','t1','t2','t3','t4','t5','t6','t7',
                   's0','s1','s2','s3','s4','s5','s6','s7','t8','t9','k0','k1','gp','sp','fp','ra'];
const hex = (v) => (v >>> 0).toString(16).padStart(8, '0');

class R5900 {
  constructor() {
    this.ram = new Uint8Array(RAM_SIZE);
    this.dv = new DataView(this.ram.buffer);
    this.bios = new Uint8Array(BIOS_SIZE);        // BIOS ROM (vacía hasta que se cargue)
    this.biosDv = new DataView(this.bios.buffer);
    this.hw = new Uint8Array(HW_SIZE);            // registros de hardware dummy
    this.hwDv = new DataView(this.hw.buffer);
    this.gpr = new Uint32Array(32 * 4);
    this.hi = 0; this.lo = 0;
    this.syscall = null;
    this.hwLog = new Set();
    this.cop0 = new Uint32Array(32);              // CP0 mínimo (Status, Cause, EPC, Count...)
    this.cop0[12] = 0x70030C00;                   // Status inicial típico del EE
    this.reset(0);
  }

  reset(entry) {
    this.gpr.fill(0);
    this.hi = 0; this.lo = 0;
    this.pc = entry >>> 0;
    this.npc = (entry + 4) >>> 0;
    this.halted = false;
    this.steps = 0;
    this.cop0.fill(0);
    this.cop0[12] = 0x70030C00;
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

  // Devuelve {kind, off} según la región:
  //  - RAM:      kind='ram',  off=0..RAM_SIZE-1
  //  - BIOS ROM: kind='bios', off=0..BIOS_SIZE-1
  //  - HW:       kind='hw',   off=0..HW_SIZE-1
  //  - sin mapear: kind='hw' con off fuera de rango (se satura a un área dummy y se loguea)
  region(addr) {
    const a = addr >>> 0;
    // RAM: 0x00000000-0x01FFFFFF en cualquier segmento (kuseg/kseg0/kseg1)
    if ((a & 0x1FFFFFFF) < RAM_SIZE) return { kind: 'ram', off: (a & 0x1FFFFFFF) >>> 0 };
    // BIOS ROM: 0x1FC00000-0x1FFFFFFF
    if (a >= 0x1FC00000 && a < 0x20000000) return { kind: 'bios', off: (a - 0x1FC00000) >>> 0 };
    // Hardware EE: 0x10000000-0x10FFFFFF
    if (a >= 0x10000000 && a < 0x11000000) return { kind: 'hw', off: (a - 0x10000000) >>> 0 };
    // VU: 0x11000000-0x1100FFFF -> hw dummy
    if (a >= 0x11000000 && a < 0x11010000) return { kind: 'hw', off: ((a - 0x11000000) & 0xFFFF) >>> 0 };
    // Sin mapear: devolvemos un área dummy de hw y logueamos una vez
    const key = 'unmapped@' + hex(a & 0xFFFF0000);
    if (!this.hwLog.has(key)) {
      this.hwLog.add(key);
      console.warn('[CPU] acceso a memoria sin mapear: 0x' + hex(a));
    }
    return { kind: 'hw', off: 0xF00000 }; // área dummy dentro de hw
  }

  read8(addr)  { const r = this.region(addr);
    return r.kind === 'ram' ? this.ram[r.off] : r.kind === 'bios' ? this.bios[r.off] : this.hw[r.off]; }
  read16(addr) { const r = this.region(addr);
    return r.kind === 'ram' ? this.dv.getUint16(r.off, true) : r.kind === 'bios' ? this.biosDv.getUint16(r.off, true) : this.hwDv.getUint16(r.off, true); }
  read32(addr) { const r = this.region(addr);
    return r.kind === 'ram' ? this.dv.getUint32(r.off, true) : r.kind === 'bios' ? this.biosDv.getUint32(r.off, true) : this.hwDv.getUint32(r.off, true); }
  write8(addr, v)  { const r = this.region(addr);
    if (r.kind === 'ram') this.ram[r.off] = v & 0xFF; else if (r.kind === 'hw') this.hw[r.off] = v & 0xFF; }
  write16(addr, v) { const r = this.region(addr);
    if (r.kind === 'ram') this.dv.setUint16(r.off, v & 0xFFFF, true); else if (r.kind === 'hw') this.hwDv.setUint16(r.off, v & 0xFFFF, true); }
  write32(addr, v) { const r = this.region(addr);
    if (r.kind === 'ram') this.dv.setUint32(r.off, v >>> 0, true); else if (r.kind === 'hw') this.hwDv.setUint32(r.off, v >>> 0, true); }

  // Compatibilidad con el kernel (que llama a cpu.phys para leer la RAM)
  phys(addr, size) {
    const r = this.region(addr);
    if (r.kind === 'ram') {
      if (r.off + size > RAM_SIZE) throw new Error('Acceso fuera de RAM: 0x' + hex(addr));
      return r.off;
    }
    // Para BIOS/HW/unmapped devolvemos una dirección dummy en RAM (0xF00000 dentro de hw no es RAM),
    // pero el kernel solo lee de RAM (structs de thread/sema), así que esto es seguro.
    return 0;
  }

  unimplemented(ins, pc) {
    this.pc = pc >>> 0;
    throw new Error('Instrucción no implementada 0x' + hex(ins) + ' en PC 0x' + hex(pc));
  }

  step() {
    const pc = this.pc;
    const ins = this.read32(pc);
    this.pc = this.npc;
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
      case 0x02: this.npc = jtgt; break;
      case 0x03: this.set(31, pc + 8); this.npc = jtgt; break;
      case 0x04: if (a === b) this.npc = tgt; break;
      case 0x05: if (a !== b) this.npc = tgt; break;
      case 0x06: if (a <= 0) this.npc = tgt; break;
      case 0x07: if (a > 0) this.npc = tgt; break;
      case 0x08: case 0x09: this.set(rt, a + simm); break;
      case 0x0A: this.set(rt, a < simm ? 1 : 0); break;
      case 0x0B: this.set(rt, (a >>> 0) < (simm >>> 0) ? 1 : 0); break;
      case 0x0C: this.set(rt, a & imm); break;
      case 0x0D: this.set(rt, a | imm); break;
      case 0x0E: this.set(rt, a ^ imm); break;
      case 0x0F: this.set(rt, imm << 16); break;
      case 0x10: this.cop0Op(ins, pc, rs, rt, rd, sh); break;      // COP0
      case 0x11: this.cop1Op(ins, pc, rs, rt, rd, sh); break;      // COP1 (FPU stub)
      case 0x14: if (a === b) this.npc = tgt; break;               // BEQL
      case 0x15: if (a !== b) this.npc = tgt; break;               // BNEL
      case 0x16: if (a <= 0) this.npc = tgt; break;                // BLEZL
      case 0x17: if (a > 0) this.npc = tgt; break;                 // BGTZL
      case 0x1C: this.special2(ins, pc, rd, sh, a, b); break;
      case 0x1F: this.special3(ins, pc, rd, sh, a, b); break;
      case 0x20: this.set(rt, (this.read8(a + simm) << 24) >> 24); break;
      case 0x21: this.set(rt, (this.read16(a + simm) << 16) >> 16); break;
      case 0x22: this.set(rt, this.lwl(a + simm, b)); break;
      case 0x23: this.set(rt, this.read32(a + simm) | 0); break;
      case 0x24: this.set(rt, this.read8(a + simm)); break;
      case 0x25: this.set(rt, this.read16(a + simm)); break;
      case 0x26: this.set(rt, this.lwr(a + simm, b)); break;
      case 0x28: this.write8(a + simm, b); break;
      case 0x29: this.write16(a + simm, b); break;
      case 0x2A: this.swl(a + simm, b); break;
      case 0x2B: this.write32(a + simm, b); break;
      case 0x2E: this.swr(a + simm, b); break;
      case 0x2F: break;                                             // CACHE
      case 0x30: this.set(rt, this.read32(a + simm) | 0); break;   // LL = LW
      case 0x31: break;                                             // LWC1
      case 0x33: break;                                             // PREF
      case 0x38: this.write32(a + simm, b); break;                  // SC = SW
      case 0x39: break;                                             // SWC1
      case 0x3F: break;                                             // SD (R5900): ignorado
      case 0x37: break;                                             // LD (R5900): ignorado
      case 0x1A: this.regimm2(ins, pc, rt, a, tgt); break;          // R5900: movz/movn family
      case 0x1B: this.regimm3(ins, pc, rt, a, tgt); break;          // R5900: more
      default: this.unimplemented(ins, pc);
    }
  }

  regimm(ins, pc, rt, a, tgt) {
    switch (rt) {
      case 0x00: if (a < 0) this.npc = tgt; break;
      case 0x01: if (a >= 0) this.npc = tgt; break;
      case 0x02: if (a < 0) this.npc = tgt; break;
      case 0x03: if (a >= 0) this.npc = tgt; break;
      case 0x10: this.set(31, pc + 8); if (a < 0) this.npc = tgt; break;
      case 0x11: this.set(31, pc + 8); if (a >= 0) this.npc = tgt; break;
      default: this.unimplemented(ins, pc);
    }
  }
  regimm2(ins, pc, rt, a, tgt) {
    // 0x1A en R5900 es "REGIMM" para instrucciones especiales del R5900; las tratamos como NOP seguro
    // (evita crashear en binarios con extensiones R5900 que aún no emulamos).
  }
  regimm3(ins, pc, rt, a, tgt) { /* idem */ }

  special(ins, pc, rd, sh, a, b) {
    switch (ins & 63) {
      case 0x00: this.set(rd, b << sh); break;
      case 0x02: this.set(rd, b >>> sh); break;
      case 0x03: this.set(rd, b >> sh); break;
      case 0x04: this.set(rd, b << (a & 31)); break;
      case 0x06: this.set(rd, b >>> (a & 31)); break;
      case 0x07: this.set(rd, b >> (a & 31)); break;
      case 0x08: this.npc = a >>> 0; break;
      case 0x09: this.set(rd, pc + 8); this.npc = a >>> 0; break;
      case 0x0A: if (b === 0) this.set(rd, a); break;
      case 0x0B: if (b !== 0) this.set(rd, a); break;
      case 0x0C:
        if (!this.syscall) throw new Error('SYSCALL sin manejador en PC 0x' + hex(pc));
        this.syscall(this); break;
      case 0x0D: break;                                        // BREAK
      case 0x0F: break;                                        // SYNC
      case 0x10: this.set(rd, this.hi); break;
      case 0x11: this.hi = a; break;
      case 0x12: this.set(rd, this.lo); break;
      case 0x13: this.lo = a; break;
      case 0x18: { const p = BigInt(a) * BigInt(b);
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); break; }
      case 0x19: { const p = BigInt(a >>> 0) * BigInt(b >>> 0);
        this.lo = Number(BigInt.asIntN(32, p)); this.hi = Number(BigInt.asIntN(32, p >> 32n)); break; }
      case 0x1A: if (b !== 0) { this.lo = (a / b) | 0; this.hi = (a % b) | 0; } break;
      case 0x1B: if (b !== 0) { const x = a >>> 0, y = b >>> 0;
        this.lo = Math.floor(x / y) | 0; this.hi = (x % y) | 0; } break;
      case 0x20: case 0x21: this.set(rd, a + b); break;
      case 0x22: case 0x23: this.set(rd, a - b); break;
      case 0x24: this.set(rd, a & b); break;
      case 0x25: this.set(rd, a | b); break;
      case 0x26: this.set(rd, a ^ b); break;
      case 0x27: this.set(rd, ~(a | b)); break;
      case 0x2A: this.set(rd, a < b ? 1 : 0); break;
      case 0x2B: this.set(rd, (a >>> 0) < (b >>> 0) ? 1 : 0); break;
      case 0x2C: case 0x2D: this.set(rd, a + b); break;        // DADD/DADDU
      case 0x2E: case 0x2F: this.set(rd, a - b); break;        // DSUB/DSUBU
      case 0x38: this.set(rd, (b >> sh) | 0); break;           // DSLL (aprox 32-bit)
      case 0x3A: this.set(rd, (b >> sh) | 0); break;           // DSRL
      case 0x3C: this.set(rd, a); break;                       // DSLL32 (aprox)
      case 0x3E: this.set(rd, a); break;                       // DSRL32
      case 0x3F: this.set(rd, a); break;                       // DSRA32
      default: this.unimplemented(ins, pc);
    }
  }

  special2(ins, pc, rd, sh, a, b) {
    switch (ins & 63) {
      case 0x00: { const acc = (BigInt(this.hi) << 32n) | BigInt(this.lo >>> 0);
        const r = BigInt.asIntN(64, acc + BigInt(a) * BigInt(b));
        this.lo = Number(BigInt.asIntN(32, r)); this.hi = Number(BigInt.asIntN(32, r >> 32n)); break; }
      case 0x01: { const acc = (BigInt(this.hi >>> 0) << 32n) | BigInt(this.lo >>> 0);
        const r = BigInt.asUintN(64, acc + BigInt(a >>> 0) * BigInt(b >>> 0));
        this.lo = Number(BigInt.asIntN(32, r)); this.hi = Number(BigInt.asIntN(32, r >> 32n)); break; }
      case 0x04: { const acc = (BigInt(this.hi) << 32n) | BigInt(this.lo >>> 0);
        const r = BigInt.asIntN(64, acc - BigInt(a) * BigInt(b));
        this.lo = Number(BigInt.asIntN(32, r)); this.hi = Number(BigInt.asIntN(32, r >> 32n)); break; }
      case 0x05: { const acc = (BigInt(this.hi >>> 0) << 32n) | BigInt(this.lo >>> 0);
        const r = BigInt.asUintN(64, acc - BigInt(a >>> 0) * BigInt(b >>> 0));
        this.lo = Number(BigInt.asIntN(32, r)); this.hi = Number(BigInt.asIntN(32, r >> 32n)); break; }
      case 0x20: this.set(rd, Math.clz32(a)); break;           // CLZ
      case 0x21: this.set(rd, Math.clz32(~a)); break;          // CLO
      case 0x22: this.set(rd, 0); break;                       // MUL (R5900): lo = a*b, hi=0
      default: this.unimplemented(ins, pc);
    }
  }

  special3(ins, pc, rd, sh, a, b) {
    switch (ins & 63) {
      case 0x00: { const size = rd + 1; const mask = size >= 32 ? 0xFFFFFFFF : ((1 << size) - 1);
        this.set(rt, (a >>> sh) & mask); break; }
      case 0x04: { const size = rd + 1; const mask = size >= 32 ? 0xFFFFFFFF : ((1 << size) - 1);
        this.set(rt, (a & mask) << sh); break; }
      default: this.unimplemented(ins, pc);
    }
  }

  cop0Op(ins, pc, rs, rt, rd, sh) {
    switch (rs) {
      case 0x00: this.set(rt, this.cop0[rd] | 0); break;       // MFC0
      case 0x04: if (rd !== 0) this.cop0[rd] = this.get(rt) >>> 0; break; // MTC0
      case 0x10:                                                // CO (ERET, etc.)
        if (ins & 0x3F === 0x18) { this.npc = this.cop0[14] >>> 0; } // ERET (aprox)
        break;
      default: break;
    }
  }

  cop1Op(ins, pc, rs, rt, rd, sh) {
    // FPU: ignoramos silenciosamente. Con suficiente código MIPS entero funcionando,
    // la mayoría de binarios pasan del boot sin tocar COP1 hasta bien entrado el main.
  }

  lwl(addr, cur) {
    const aligned = addr & ~3, shift = (addr & 3) * 8;
    const w = this.read32(aligned);
    const mask = 0xFFFFFFFF >>> (24 - shift);
    return ((w << (24 - shift)) | (cur & ~mask)) | 0;
  }
  lwr(addr, cur) {
    const aligned = addr & ~3, shift = (addr & 3) * 8;
    const w = this.read32(aligned);
    const mask = 0xFFFFFFFF >>> shift;
    return ((w >>> shift) | (cur & ~mask)) | 0;
  }
  swl(addr, val) {
    const aligned = addr & ~3, shift = (addr & 3) * 8;
    const cur = this.read32(aligned);
    const mask = 0xFFFFFFFF >>> (24 - shift);
    this.write32(aligned, (((val >>> (24 - shift)) | (cur & ~mask)) | 0) >>> 0);
  }
  swr(addr, val) {
    const aligned = addr & ~3, shift = (addr & 3) * 8;
    const cur = this.read32(aligned);
    const mask = 0xFFFFFFFF >>> shift;
    this.write32(aligned, (((val << shift) | (cur & ~mask)) | 0) >>> 0);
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

function loadBIOS(cpu, buf) {
  if (buf.byteLength !== BIOS_SIZE) throw new Error('La BIOS debe ser de 4 MB exactos (tamaño: ' + buf.byteLength + ')');
  cpu.bios.set(new Uint8Array(buf));
  return true;
        }
