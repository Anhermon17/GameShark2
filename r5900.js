// Núcleo del Emotion Engine (MIPS R5900) con inspector profundo de payload, RAM y arranque directo.
const RAM_SIZE = 32 * 1024 * 1024;
const REG_NAMES = ['zero','at','v0','v1','a0','a1','a2','a3','t0','t1','t2','t3','t4','t5','t6','t7',
                   's0','s1','s2','s3','s4','s5','s6','s7','t8','t9','k0','k1','gp','sp','fp','ra'];
const hex = (v) => (v >>> 0).toString(16).padStart(8, '0');
const hex64 = (v) => (BigInt.asUintN(64, v)).toString(16).padStart(16, '0');
const R5900_VERSION = 'R5900 v26 Deep Payload & RAM Inspector';

class R5900 {
  constructor() {
    this.ram = new Uint8Array(RAM_SIZE);
    this.dv = new DataView(this.ram.buffer);
    this.gpr = new Uint32Array(32 * 4);
    this.fpr = new Float32Array(32);
    this.fcr31 = 0;
    this.fcc = false;
    this.cop0 = new Uint32Array(32);
    this.syscall = null;
    this.hw = null;
    this.hleLoose = false;
    this.stopOnZeroJump = false;
    this.trace = [];
    this.jumps = [];
    this._payloadWrites = 0;
    this._payloadRegions = new Map();
    this.reset(0);
  }

  reset(entry) {
    this.gpr.fill(0);
    this.fpr.fill(0);
    this.cop0.fill(0);
    this.cop0[12] = 0x00010001;
    this.fcc = false;
    this.hi = 0; this.lo = 0;
    this.hi1 = 0; this.lo1 = 0;
    this.trace = [];
    this.jumps = [];
    this._payloadWrites = 0;
    this._payloadRegions.clear();
    this.pc = entry >>> 0;
    this.npc = (entry + 4) >>> 0;
    this.halted = false;
    this.haltReason = '';
    this.steps = 0;
    this.set(29, RAM_SIZE - 0x1000);
  }

  recordJump(kind, fromPc, toAddr, raVal) {
    this.jumps.push({
      kind,
      from: fromPc >>> 0,
      to: toAddr >>> 0,
      ra: raVal >>> 0,
      step: this.steps
    });
    if (this.jumps.length > 16) this.jumps.shift();
  }

  dumpJumps() {
    if (this.jumps.length === 0) return '[JUMPS] Sin saltos registrados.';
    return '[JUMPS - últimos 16 saltos]:\n' + this.jumps.map(j =>
      `  #${j.step} ${j.kind} from=0x${hex(j.from)} -> to=0x${hex(j.to)} (RA=0x${hex(j.ra)})`
    ).join('\n');
  }

  logPayloadWrite(p, size, val) {
    const inElfSeg = p >= 0x01c8b920 && p < 0x01d05d60;
    const inStack = p >= 0x01fd0000;
    if (inElfSeg || inStack) return;

    const bucket = (p >>> 16) << 16;
    const rec = this._payloadRegions.get(bucket) || { count: 0, min: p, max: p, firstPc: this.pc };
    rec.count++;
    if (p < rec.min) rec.min = p;
    if (p > rec.max) rec.max = p;
    this._payloadRegions.set(bucket, rec);

    if (this._payloadWrites < 25) {
      this._payloadWrites++;
      if (typeof console !== 'undefined') {
        console.log(`[PAYLOAD WRITE ${size}B @0x${hex(p)}] = 0x${hex(val)} PC=0x${hex(this.pc)} step=${this.steps}`);
      }
    }
  }

  dumpPayloadSummary() {
    if (this._payloadRegions.size === 0) {
      return '[PAYLOAD SUMMARY] Cero escrituras fuera del segmento ELF inicial y stack.';
    }
    const lines = ['[PAYLOAD SUMMARY - bloques 64KB tocados]:'];
    for (const [bucket, r] of this._payloadRegions.entries()) {
      lines.push(
        `  región 0x${hex(bucket)} (0x${hex(r.min)}..0x${hex(r.max)}) writes=${r.count} firstPC=0x${hex(r.firstPc)}`
      );
    }
    return lines.join('\n');
  }

  findEmbeddedElfs() {
    let minAddr = Infinity;
    let maxAddr = 0;
    for (const r of this._payloadRegions.values()) {
      if (r.min < minAddr) minAddr = r.min;
      if (r.max > maxAddr) maxAddr = r.max;
    }

    const start = Number.isFinite(minAddr) ? Math.max(0, minAddr - 0x200) : 0;
    const end = Number.isFinite(minAddr) && maxAddr > minAddr
      ? Math.min(RAM_SIZE - 52, maxAddr + 1)
      : RAM_SIZE - 52;
    const matches = [];

    for (let addr = start; addr <= end; addr++) {
      if (
        this.ram[addr] === 0x7F &&
        this.ram[addr + 1] === 0x45 &&
        this.ram[addr + 2] === 0x4C &&
        this.ram[addr + 3] === 0x46 &&
        this.ram[addr + 4] === 1 &&
        this.ram[addr + 5] === 1
      ) {
        const eMachine = this.dv.getUint16(addr + 18, true);
        if (eMachine === 8) {
          matches.push({
            offset: addr,
            entry: this.dv.getUint32(addr + 24, true) >>> 0,
            phoff: this.dv.getUint32(addr + 28, true) >>> 0,
            phentsize: this.dv.getUint16(addr + 42, true),
            phnum: this.dv.getUint16(addr + 44, true)
          });
        }
      }
    }
    return matches;
  }

  hexBytes(addr, len) {
    const out = [];
    for (let i = 0; i < len && addr + i < RAM_SIZE; i++) {
      out.push(this.ram[addr + i].toString(16).padStart(2, '0'));
    }
    return out.join(' ');
  }

  scanPayloadForElf() {
    let minAddr = Infinity;
    let maxAddr = 0;
    for (const r of this._payloadRegions.values()) {
      if (r.min < minAddr) minAddr = r.min;
      if (r.max > maxAddr) maxAddr = r.max;
    }
    const start = Number.isFinite(minAddr) ? minAddr : 0x0028c807;
    const end = Number.isFinite(minAddr) && maxAddr > minAddr ? maxAddr : 0x004395f3;

    const lines = [`[ELF SCAN en 0x${hex(start)}..0x${hex(end)}]:`];
    lines.push(`  Bytes @0x${hex(start)}: ${this.hexBytes(start, 32)}`);
    lines.push(`  Bytes @PC (0x${hex(this.pc)}): ${this.hexBytes(this.phys(this.pc), 32)}`);

    const found = this.findEmbeddedElfs();
    if (found.length === 0) {
      lines.push('  No se encontró ELF MIPS válido en el rango escrito.');
    } else {
      for (const m of found.slice(0, 8)) {
        lines.push(
          `  ELF embebido @0x${hex(m.offset)} | entry=0x${hex(m.entry)} phoff=0x${m.phoff.toString(16)} phnum=${m.phnum}`
        );
        lines.push(`    bytes: ${this.hexBytes(m.offset, 32)}`);
      }
      if (found.length > 8) lines.push(`  ... (${found.length} ELFs encontrados)`);
    }
    return lines.join('\n');
  }

  bootEmbeddedElf(index = 0, outLog) {
    const found = this.findEmbeddedElfs();
    if (!found.length || !found[index]) {
      throw new Error('No hay ELF embebido válido en el payload descomprimido.');
    }
    const m = found[index];
    const elfSlice = this.ram.slice(m.offset, Math.min(RAM_SIZE, m.offset + 8 * 1024 * 1024)).buffer;
    const msg = `[BOOT EMBEDDED ELF @0x${hex(m.offset)}] -> entry=0x${hex(m.entry)}`;
    if (typeof console !== 'undefined') console.log(msg);
    if (typeof outLog === 'function') outLog(msg);
    return loadELF(this, elfSlice, outLog);
  }

  jumpToPayloadStart(outLog) {
    let minAddr = Infinity;
    for (const r of this._payloadRegions.values()) {
      if (r.min < minAddr) minAddr = r.min;
    }
    const target = Number.isFinite(minAddr) ? minAddr : 0x0028c807;
    this.halted = false;
    this.haltReason = '';
    this.pc = target >>> 0;
    this.npc = (target + 4) >>> 0;
    const msg = `[JUMP PAYLOAD START] PC=0x${hex(this.pc)} (bytes: ${this.hexBytes(target, 16)})`;
    if (typeof console !== 'undefined') console.log(msg);
    if (typeof outLog === 'function') outLog(msg);
    return this.pc;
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
    if (this.hleLoose) return 0;
    throw new Error('Lectura 8-bit sin mapear: 0x' + hex(addr) + ' en PC 0x' + hex(this.pc));
  }

  read16(addr) {
    const p = this.phys(addr);
    if (p + 2 <= RAM_SIZE) return this.dv.getUint16(p, true);
    if (this.hw) return this.hw.read(p, 2) & 0xFFFF;
    if (this.hleLoose) return 0;
    throw new Error('Lectura 16-bit sin mapear: 0x' + hex(addr) + ' en PC 0x' + hex(this.pc));
  }

  read32(addr) {
    const p = this.phys(addr);
    if (p + 4 <= RAM_SIZE) return this.dv.getInt32(p, true);
    if (this.hw) return this.hw.read(p, 4) | 0;
    if (this.hleLoose) return 0;
    throw new Error('Lectura 32-bit sin mapear: 0x' + hex(addr) + ' en PC 0x' + hex(this.pc));
  }

  read64(addr) {
    const p = this.phys(addr);
    if (p + 8 <= RAM_SIZE) return this.dv.getBigInt64(p, true);
    if (this.hw) return BigInt.asIntN(64, BigInt(this.hw.read64(p)));
    if (this.hleLoose) return 0n;
    throw new Error('Lectura 64-bit sin mapear: 0x' + hex(addr) + ' en PC 0x' + hex(this.pc));
  }

  write8(addr, v) {
    const p = this.phys(addr);
    if (p < RAM_SIZE) {
      this.dv.setUint8(p, v);
      this.logPayloadWrite(p, 1, v & 0xFF);
      return;
    }
    if (this.hw) { this.hw.write(p, v & 0xFF, 1); return; }
    if (this.hleLoose) return;
    throw new Error('Escritura 8-bit sin mapear: 0x' + hex(addr) + ' en PC 0x' + hex(this.pc));
  }

  write16(addr, v) {
    const p = this.phys(addr);
    if (p + 2 <= RAM_SIZE) {
      this.dv.setUint16(p, v, true);
      this.logPayloadWrite(p, 2, v & 0xFFFF);
      return;
    }
    if (this.hw) { this.hw.write(p, v & 0xFFFF, 2); return; }
    if (this.hleLoose) return;
    throw new Error('Escritura 16-bit sin mapear: 0x' + hex(addr) + ' en PC 0x' + hex(this.pc));
  }

  write32(addr, v) {
    const p = this.phys(addr);
    if (p + 4 <= RAM_SIZE) {
      this.dv.setInt32(p, v, true);
      this.logPayloadWrite(p, 4, v >>> 0);
      return;
    }
    if (this.hw) { this.hw.write(p, v >>> 0, 4); return; }
    if (this.hleLoose) return;
    throw new Error('Escritura 32-bit sin mapear: 0x' + hex(addr) + ' en PC 0x' + hex(this.pc));
  }

  write64(addr, v) {
    const p = this.phys(addr);
    if (p + 8 <= RAM_SIZE) {
      const u64 = BigInt.asUintN(64, BigInt(v));
      this.dv.setBigUint64(p, u64, true);
      this.logPayloadWrite(p, 8, Number(u64 & 0xFFFFFFFFn) >>> 0);
      return;
    }
    if (this.hw) { this.hw.write64(p, BigInt.asUintN(64, BigInt(v))); return; }
    if (this.hleLoose) return;
    throw new Error('Escritura 64-bit sin mapear: 0x' + hex(addr) + ' en PC 0x' + hex(this.pc));
  }

  unimplemented(ins, pc) {
    if (this.hleLoose) return;
    this.pc = pc >>> 0;
    throw new Error('Instrucción no implementada 0x' + hex(ins) + ' en PC 0x' + hex(pc));
  }

  trap(name, pc, a, b) {
    this.pc = pc >>> 0;
    throw new Error(
      'Trap ' + name + ' en PC 0x' + hex(pc) +
      ' (rs=0x' + hex(a) + ', rt=0x' + hex(b) + ')'
    );
  }

  dumpTrace() {
    return this.trace.map(t =>
      `PC=0x${hex(t.pc)} INS=0x${hex(t.ins)} RA=0x${hex(t.ra)} SP=0x${hex(t.sp)} A0=0x${hex(t.a0)}`
    ).join('\n');
  }

  step() {
    const pc = this.pc;
    const p = this.phys(pc);
    if (p + 4 > RAM_SIZE) {
      const info = this.dumpTrace() + '\n' + this.dumpJumps();
      if (typeof console !== 'undefined') console.error('PC fuera de RAM:\n' + info);
      throw new Error('PC fuera de RAM: 0x' + hex(pc) + ' | Últimos:\n' + info);
    }
    const ins = this.dv.getUint32(p, true);

    if (this.stopOnZeroJump && ins === 0 && this.steps > 5) {
      this.halted = true;
      this.haltReason = 'Ejecución detenida en dirección vacía (0x00000000) en PC 0x' + hex(pc);
      return;
    }

    this.trace.push({
      pc: pc >>> 0,
      ins: ins >>> 0,
      ra: this.get(31) >>> 0,
      sp: this.get(29) >>> 0,
      a0: this.get(4) >>> 0
    });
    if (this.trace.length > 12) this.trace.shift();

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
        if (rt === 0x00) { if (a < 0) this.npc = tgt; }
        else if (rt === 0x01) { if (a >= 0) this.npc = tgt; }
        else if (rt === 0x08) { if (a >= simm) this.trap('TGEI', pc, a, simm); }
        else if (rt === 0x09) { if ((a >>> 0) >= (simm >>> 0)) this.trap('TGEIU', pc, a, simm); }
        else if (rt === 0x0A) { if (a < simm) this.trap('TLTI', pc, a, simm); }
        else if (rt === 0x0B) { if ((a >>> 0) < (simm >>> 0)) this.trap('TLTIU', pc, a, simm); }
        else if (rt === 0x0C) { if (a === simm) this.trap('TEQI', pc, a, simm); }
        else if (rt === 0x0E) { if (a !== simm) this.trap('TNEI', pc, a, simm); }
        else if (rt === 0x10) { this.set(31, pc + 8); if (a < 0) { this.recordJump('BLTZAL', pc, tgt, pc + 8); this.npc = tgt; } }
        else if (rt === 0x11) { this.set(31, pc + 8); if (a >= 0) { this.recordJump('BGEZAL', pc, tgt, pc + 8); this.npc = tgt; } }
        else this.unimplemented(ins, pc);
        break;
      case 0x02:
        this.recordJump('J', pc, jtgt, this.get(31));
        this.npc = jtgt;
        break;
      case 0x03:
        this.set(31, pc + 8);
        this.recordJump('JAL', pc, jtgt, pc + 8);
        this.npc = jtgt;
        break;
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
      case 0x10: this.cop0Op(ins, pc, rs, rt, rd); break;
      case 0x11: this.cop1Op(ins, pc, rs, rt, rd, sh); break;
      case 0x14:
        if (a === b) this.npc = tgt;
        else { this.pc = (pc + 8) >>> 0; this.npc = (pc + 12) >>> 0; }
        break;
      case 0x15:
        if (a !== b) this.npc = tgt;
        else { this.pc = (pc + 8) >>> 0; this.npc = (pc + 12) >>> 0; }
        break;
      case 0x18: case 0x19: this.set64(rt, this.get64(rs) + BigInt(simm)); break;
      case 0x1C: this.mmiOp(ins, pc, rs, rt, rd, sh, a, b); break;
      case 0x1E: {
        const base = (a + simm) & ~0xF;
        this.set64(rt, this.read64(base));
        const hi64 = BigInt.asUintN(64, this.read64(base + 8));
        if (rt) {
          this.gpr[rt * 4 + 2] = Number(hi64 & 0xFFFFFFFFn) >>> 0;
          this.gpr[rt * 4 + 3] = Number((hi64 >> 32n) & 0xFFFFFFFFn) >>> 0;
        }
        break;
      }
      case 0x1F: {
        const base = (a + simm) & ~0xF;
        this.write64(base, this.get64(rt));
        const hi64 = (BigInt(this.gpr[rt * 4 + 3] >>> 0) << 32n) | BigInt(this.gpr[rt * 4 + 2] >>> 0);
        this.write64(base + 8, hi64);
        break;
      }
      case 0x20: this.set(rt, (this.read8(a + simm) << 24) >> 24); break;
      case 0x21: this.set(rt, (this.read16(a + simm) << 16) >> 16); break;
      case 0x22: {
        const addr = (a + simm) | 0;
        const shift = addr & 3;
        const aligned = addr & ~3;
        const wordLE = this.read32(aligned) >>> 0;
        const shifts = [24, 16, 8, 0][shift];
        const mask = [0x00FFFFFF, 0x0000FFFF, 0x000000FF, 0x00000000][shift];
        const merged = ((wordLE << shifts) | ((b >>> 0) & mask)) | 0;
        this.set(rt, merged);
        break;
      }
      case 0x23: this.set(rt, this.read32(a + simm)); break;
      case 0x24: this.set(rt, this.read8(a + simm) & 0xFF); break;
      case 0x25: this.set(rt, this.read16(a + simm) & 0xFFFF); break;
      case 0x26: {
        const addr = (a + simm) | 0;
        const shift = addr & 3;
        const aligned = addr & ~3;
        const wordLE = this.read32(aligned) >>> 0;
        const shifts = [0, 8, 16, 24][shift];
        const mask = [0x00000000, 0xFF000000, 0xFFFF0000, 0xFFFFFF00][shift];
        const merged = ((wordLE >>> shifts) | ((b >>> 0) & mask)) | 0;
        this.set(rt, merged);
        break;
      }
      case 0x27: this.set(rt, this.read32(a + simm)); break;
      case 0x28: this.write8(a + simm, b); break;
      case 0x29: this.write16(a + simm, b); break;
      case 0x2A: {
        const addr = (a + simm) | 0;
        const shift = addr & 3;
        const aligned = addr & ~3;
        const cur = this.read32(aligned) >>> 0;
        const shifts = [24, 16, 8, 0][shift];
        const mask = [0xFFFFFF00, 0xFFFF0000, 0xFF000000, 0x00000000][shift];
        const val = (((b >>> 0) >>> shifts) | (cur & mask)) | 0;
        this.write32(aligned, val);
        break;
      }
      case 0x2B: this.write32(a + simm, b); break;
      case 0x2D: this.set64(rd, this.get64(rs) + this.get64(rt)); break;
      case 0x2E: {
        const addr = (a + simm) | 0;
        const shift = addr & 3;
        const aligned = addr & ~3;
        const cur = this.read32(aligned) >>> 0;
        const shifts = [0, 8, 16, 24][shift];
        const mask = [0x00000000, 0x000000FF, 0x0000FFFF, 0x00FFFFFF][shift];
        const val = (((b >>> 0) << shifts) | (cur & mask)) | 0;
        this.write32(aligned, val);
        break;
      }
      case 0x2F: this.set64(rt, this.read64(a + simm)); break;
      case 0x31: {
        const bits = this.read32(a + simm) >>> 0;
        const buf = new ArrayBuffer(4);
        new DataView(buf).setUint32(0, bits, true);
        this.fpr[rt] = new DataView(buf).getFloat32(0, true);
        break;
      }
      case 0x37: this.set64(rt, this.read64(a + simm)); break;
      case 0x39: {
        const buf = new ArrayBuffer(4);
        new DataView(buf).setFloat32(0, this.fpr[rt], true);
        this.write32(a + simm, new DataView(buf).getUint32(0, true));
        break;
      }
      case 0x3A: {
        const addr = (a + simm) | 0;
        const buf = new ArrayBuffer(8);
        const view = new DataView(buf);
        view.setFloat32(0, this.fpr[rt], true);
        view.setFloat32(4, this.fpr[(rt + 1) & 31], true);
        this.write32(addr, view.getInt32(0, true));
        this.write32(addr + 4, view.getInt32(4, true));
        break;
      }
      case 0x3F: this.write64(a + simm, this.get64(rt)); break;
      default: this.unimplemented(ins, pc);
    }
  }

  mmiOp(ins, pc, rs, rt, rd, sh, a, b) {
    const fn = ins & 63;
    if (fn === 0x00) {
      const acc = (BigInt(this.hi) << 32n) | BigInt(this.lo >>> 0);
      const res = acc + BigInt(a) * BigInt(b);
      this.lo = Number(BigInt.asIntN(32, res));
      this.hi = Number(BigInt.asIntN(32, res >> 32n));
      this.set(rd, this.lo);
    } else if (fn === 0x01) {
      const acc = (BigInt(this.hi >>> 0) << 32n) | BigInt(this.lo >>> 0);
      const res = acc + BigInt(a >>> 0) * BigInt(b >>> 0);
      this.lo = Number(BigInt.asIntN(32, res));
      this.hi = Number(BigInt.asIntN(32, res >> 32n));
      this.set(rd, this.lo);
    } else if (fn === 0x10) {
      this.set(rd, this.hi1);
    } else if (fn === 0x11) {
      this.hi1 = a;
    } else if (fn === 0x12) {
      this.set(rd, this.lo1);
    } else if (fn === 0x13) {
      this.lo1 = a;
    } else {
      this.unimplemented(ins, pc);
    }
  }

  special(ins, pc, rs, rt, rd, sh, a, b) {
    switch (ins & 63) {
      case 0x00: this.set(rd, b << sh); break;
      case 0x01: {
        const isMovt = ((rt >>> 16) & 1) === 1;
        const cond = isMovt ? this.fcc : !this.fcc;
        if (cond) this.set(rd, a);
        break;
      }
      case 0x02: this.set(rd, b >>> sh); break;
      case 0x03: this.set(rd, b >> sh); break;
      case 0x04: this.set(rd, b << (a & 31)); break;
      case 0x06: this.set(rd, b >>> (a & 31)); break;
      case 0x07: this.set(rd, b >> (a & 31)); break;
      case 0x08:
        this.recordJump('JR', pc, a >>> 0, this.get(31));
        this.npc = a >>> 0;
        break;
      case 0x09:
        this.set(31, pc + 8);
        this.recordJump('JALR', pc, a >>> 0, pc + 8);
        this.npc = a >>> 0;
        break;
      case 0x0A: if (b === 0) this.set(rd, a); break;
      case 0x0B: if (b !== 0) this.set(rd, a); break;
      case 0x0C:
        if (!this.syscall) throw new Error('SYSCALL sin manejador en PC 0x' + hex(pc));
        this.syscall(this); break;
      case 0x0D: throw new Error('BREAK ejecutado en PC 0x' + hex(pc));
      case 0x0F: break;
      case 0x10: this.set(rd, this.hi); break;
      case 0x11: this.hi = a; break;
      case 0x12: this.set(rd, this.lo); break;
      case 0x13: this.lo = a; break;
      case 0x14: this.set64(rd, this.get64(rt) << BigInt(a & 63)); break;
      case 0x16: this.set64(rd, BigInt.asUintN(64, this.get64(rt)) >> BigInt(a & 63)); break;
      case 0x17: this.set64(rd, this.get64(rt) >> BigInt(a & 63)); break;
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
      case 0x2C: case 0x2D: this.set64(rd, this.get64(rs) + this.get64(rt)); break;
      case 0x2E: case 0x2F: this.set64(rd, this.get64(rs) - this.get64(rt)); break;
      case 0x30: if (a >= b) this.trap('TGE', pc, a, b); break;
      case 0x31: if ((a >>> 0) >= (b >>> 0)) this.trap('TGEU', pc, a, b); break;
      case 0x32: if (a < b) this.trap('TLT', pc, a, b); break;
      case 0x33: if ((a >>> 0) < (b >>> 0)) this.trap('TLTU', pc, a, b); break;
      case 0x34: if (a === b) this.trap('TEQ', pc, a, b); break;
      case 0x36: if (a !== b) this.trap('TNE', pc, a, b); break;
      case 0x38: this.set64(rd, this.get64(rt) << BigInt(sh)); break;
      case 0x3A: this.set64(rd, BigInt.asUintN(64, this.get64(rt)) >> BigInt(sh)); break;
      case 0x3B: this.set64(rd, this.get64(rt) >> BigInt(sh)); break;
      case 0x3C: this.set64(rd, this.get64(rt) << BigInt(sh + 32)); break;
      case 0x3E: this.set64(rd, BigInt.asUintN(64, this.get64(rt)) >> BigInt(sh + 32)); break;
      case 0x3F: this.set64(rd, this.get64(rt) >> BigInt(sh + 32)); break;
      default: this.unimplemented(ins, pc);
    }
  }

  cop0Op(ins, pc, rs, rt, rd) {
    if (rs === 0x00) this.set(rt, this.cop0[rd]);
    else if (rs === 0x04) this.cop0[rd] = this.get(rt) >>> 0;
    else if (rs === 0x10 && (ins & 63) === 0x38) this.cop0[12] |= 1;
    else if (rs === 0x10 && (ins & 63) === 0x39) this.cop0[12] &= ~1;
    else if (rs === 0x10 && (ins & 63) === 0x18) {
      this.pc = this.cop0[14] >>> 0;
      this.npc = (this.pc + 4) >>> 0;
    } else if (rs >= 0x10) {
      // Operación COP0 ignorada en HLE
    } else this.unimplemented(ins, pc);
  }

  cop1Op(ins, pc, rs, rt, rd, sh) {
    const fn = ins & 63;
    if (rs === 0x00) {
      const buf = new ArrayBuffer(4);
      new DataView(buf).setFloat32(0, this.fpr[rd], true);
      this.set(rt, new DataView(buf).getInt32(0, true));
    } else if (rs === 0x04) {
      const buf = new ArrayBuffer(4);
      new DataView(buf).setInt32(0, this.get(rt), true);
      this.fpr[rd] = new DataView(buf).getFloat32(0, true);
    } else if (rs === 0x10) {
      const fs = this.fpr[rd], ft = this.fpr[rt];
      if (fn === 0x00) this.fpr[sh] = fs + ft;
      else if (fn === 0x01) this.fpr[sh] = fs - ft;
      else if (fn === 0x02) this.fpr[sh] = fs * ft;
      else if (fn === 0x03) this.fpr[sh] = fs / ft;
      else if (fn === 0x05) this.fpr[sh] = Math.abs(fs);
      else if (fn === 0x06) this.fpr[sh] = fs;
      else if (fn === 0x07) this.fpr[sh] = -fs;
      else if (fn === 0x24) {
        const buf = new ArrayBuffer(4);
        new DataView(buf).setInt32(0, Math.trunc(fs), true);
        this.fpr[sh] = new DataView(buf).getFloat32(0, true);
      } else {
        // Operación COP1 (S) tolerada en HLE
      }
    } else if (rs === 0x14 && fn === 0x20) {
      const buf = new ArrayBuffer(4);
      new DataView(buf).setFloat32(0, this.fpr[rd], true);
      this.fpr[sh] = new DataView(buf).getInt32(0, true);
    } else if (rs >= 0x10) {
      // Operación COP1 tolerada en HLE
    } else this.unimplemented(ins, pc);
  }

  run(maxSteps) {
    for (let n = 0; n < maxSteps && !this.halted; n++) this.step();
  }
}

function loadELF(cpu, buf, outLog) {
  const dv = new DataView(buf);
  if (buf.byteLength < 52 || dv.getUint32(0, false) !== 0x7F454C46) throw new Error('No es un archivo ELF');
  if (dv.getUint8(4) !== 1 || dv.getUint8(5) !== 1) throw new Error('Se esperaba un ELF de 32 bits little-endian');
  if (dv.getUint16(18, true) !== 8) throw new Error('El ELF no es de MIPS');

  const entry = dv.getUint32(24, true);
  const phoff = dv.getUint32(28, true);
  const phentsize = dv.getUint16(42, true);
  const phnum = dv.getUint16(44, true);

  const msg = `ELF entry=0x${hex(entry)} phoff=0x${phoff.toString(16)} phnum=${phnum}`;
  if (typeof console !== 'undefined') console.log(msg);
  if (typeof outLog === 'function') outLog(msg);

  cpu.ram.fill(0);

  for (let k = 0; k < phnum; k++) {
    const o = phoff + k * phentsize;
    if (o + phentsize > buf.byteLength) break;

    const pType = dv.getUint32(o, true);
    const off = dv.getUint32(o + 4, true);
    const vaddr = dv.getUint32(o + 8, true);
    const paddr = dv.getUint32(o + 12, true);
    const filesz = dv.getUint32(o + 16, true);
    const memsz = dv.getUint32(o + 20, true);

    const phLine =
      `PH[${k}] type=0x${pType.toString(16)} off=0x${off.toString(16)} ` +
      `vaddr=0x${hex(vaddr)} paddr=0x${hex(paddr)} filesz=0x${filesz.toString(16)} memsz=0x${memsz.toString(16)}`;
    if (typeof console !== 'undefined') console.log(phLine);
    if (typeof outLog === 'function') outLog(phLine);

    if (pType !== 1) continue;

    const targetAddr = (vaddr !== 0 ? vaddr : paddr);
    const dst = targetAddr & 0x1FFFFFFF;
    if (dst + memsz > RAM_SIZE) throw new Error('Segmento fuera de la RAM: 0x' + hex(targetAddr));
    const safeCopy = Math.min(filesz, Math.max(0, buf.byteLength - off));
    if (safeCopy > 0) cpu.ram.set(new Uint8Array(buf, off, safeCopy), dst);
    if (memsz > safeCopy) cpu.ram.fill(0, dst + safeCopy, dst + memsz);
  }

  cpu.reset(entry);
  return entry;
}

if (typeof console !== 'undefined') console.log(R5900_VERSION);
