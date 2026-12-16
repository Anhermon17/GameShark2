// VU0/VU1 v11 — C1: branches + integers + ILW/ISW + XGKICK + LQ/SQ/LQI/SQI
const VU = {
  vf: null, vi: null, acc: [0,0,0,0], q: 0, p: 0, i: 0, r: 0,
  status: 0, mac: 0, clip: 0, rflag: 0,
  pc: 0,                    // PC para branches (en unidades de word de 4 bytes)
  running: false, isVU1: false,
  mem: null, memSize: 0, log: null,
  onXGKick: null,           // callback(addr) para XGKICK → GS

  init(isVU1, log) {
    this.isVU1 = isVU1;
    this.vf = new Float32Array(32 * 4);
    this.vi = new Uint32Array(16);
    this.vi[0] = 0;
    this.acc = [0, 0, 0, 0];
    this.q = 0; this.p = 0; this.i = 0; this.r = 0;
    this.status = 0; this.mac = 0; this.clip = 0; this.rflag = 0;
    this.pc = 0; this.running = false;
    this.memSize = isVU1 ? 0x4000 : 0x1000;
    this.mem = new Uint8Array(this.memSize);
    this.log = log || (() => {});
  },

  reset() {
    this.vf.fill(0); this.vi.fill(0);
    this.acc = [0, 0, 0, 0]; this.q = 0; this.p = 0; this.i = 0; this.r = 0;
    this.status = 0; this.mac = 0; this.clip = 0; this.rflag = 0;
    this.pc = 0; this.running = false; this.mem.fill(0);
  },

  memRead(addr, size) {
    addr &= (this.memSize - 1);
    const dv = new DataView(this.mem.buffer);
    if (size === 4) return dv.getUint32(addr, true);
    if (size === 2) return dv.getUint16(addr, true);
    return this.mem[addr];
  },
  memWrite(addr, v, size) {
    addr &= (this.memSize - 1);
    const dv = new DataView(this.mem.buffer);
    if (size === 4) dv.setUint32(addr, v >>> 0, true);
    else if (size === 2) dv.setUint16(addr, v & 0xFFFF, true);
    else this.mem[addr] = v & 0xFF;
  },

  mfc2(reg, word) {
    const off = reg * 4 + (word & 3);
    return new DataView(this.vf.buffer).getUint32(off * 4, true);
  },
  mtc2(reg, word, val) {
    const off = reg * 4 + (word & 3);
    new DataView(this.vf.buffer).setUint32(off * 4, val >>> 0, true);
  },
  cfc2(reg) {
    if (reg < 16) return this.vi[reg];
    switch (reg) {
      case 16: return this.status; case 17: return this.mac;
      case 18: return this.clip;
      case 19: return floatToBits(this.r); case 20: return floatToBits(this.i);
      case 21: return floatToBits(this.q); case 22: return floatToBits(this.p);
      case 26: return this.rflag; default: return 0;
    }
  },
  ctc2(reg, val) {
    if (reg < 16) { this.vi[reg] = val >>> 0; if (reg === 0) this.vi[0] = 0; return; }
    switch (reg) {
      case 16: this.status = val >>> 0; break;
      case 17: this.mac = val >>> 0; break;
      case 18: this.clip = val >>> 0; break;
      case 19: this.r = bitsToFloat(val); break;
      case 20: this.i = bitsToFloat(val); break;
      case 21: this.q = bitsToFloat(val); break;
      case 22: this.p = bitsToFloat(val); break;
      case 26: this.rflag = val >>> 0; break;
      default: break;
    }
  },

  // Ejecuta una instrucción lower (32 bits)
  execLower(ins) {
    const op = ins & 0x3F;

    // === LQ / SQ / LQI / SQI ===
    if (op === 0x20) {
      const is_ = (ins >>> 11) & 0xF;
      const ft_ = (ins >>> 16) & 0x1F;
      const addr = this.vi[is_] & (this.memSize - 1);
      if (ft_ !== 0) {
        this.vf[ft_ * 4 + 0] = bitsToFloat(this.memRead((addr + 0) & (this.memSize - 1), 4));
        this.vf[ft_ * 4 + 1] = bitsToFloat(this.memRead((addr + 4) & (this.memSize - 1), 4));
        this.vf[ft_ * 4 + 2] = bitsToFloat(this.memRead((addr + 8) & (this.memSize - 1), 4));
        this.vf[ft_ * 4 + 3] = bitsToFloat(this.memRead((addr + 12) & (this.memSize - 1), 4));
      }
      return [0, 0, 0, 0];
    }
    if (op === 0x21) {
      const it_ = (ins >>> 16) & 0xF;
      const fs_ = (ins >>> 11) & 0x1F;
      const addr = this.vi[it_] & (this.memSize - 1);
      this.memWrite((addr + 0) & (this.memSize - 1), floatToBits(this.vf[fs_ * 4 + 0]), 4);
      this.memWrite((addr + 4) & (this.memSize - 1), floatToBits(this.vf[fs_ * 4 + 1]), 4);
      this.memWrite((addr + 8) & (this.memSize - 1), floatToBits(this.vf[fs_ * 4 + 2]), 4);
      this.memWrite((addr + 12) & (this.memSize - 1), floatToBits(this.vf[fs_ * 4 + 3]), 4);
      return [0, 0, 0, 0];
    }
    if (op === 0x22) { // LQI
      const is_ = (ins >>> 11) & 0xF;
      const ft_ = (ins >>> 16) & 0x1F;
      const addr = this.vi[is_] & (this.memSize - 1);
      if (ft_ !== 0) {
        this.vf[ft_ * 4 + 0] = bitsToFloat(this.memRead((addr + 0) & (this.memSize - 1), 4));
        this.vf[ft_ * 4 + 1] = bitsToFloat(this.memRead((addr + 4) & (this.memSize - 1), 4));
        this.vf[ft_ * 4 + 2] = bitsToFloat(this.memRead((addr + 8) & (this.memSize - 1), 4));
        this.vf[ft_ * 4 + 3] = bitsToFloat(this.memRead((addr + 12) & (this.memSize - 1), 4));
      }
      this.vi[is_] = (this.vi[is_] + 16) & (this.memSize - 1);
      return [0, 0, 0, 0];
    }
    if (op === 0x23) { // SQI
      const it_ = (ins >>> 16) & 0xF;
      const fs_ = (ins >>> 11) & 0x1F;
      const addr = this.vi[it_] & (this.memSize - 1);
      this.memWrite((addr + 0) & (this.memSize - 1), floatToBits(this.vf[fs_ * 4 + 0]), 4);
      this.memWrite((addr + 4) & (this.memSize - 1), floatToBits(this.vf[fs_ * 4 + 1]), 4);
      this.memWrite((addr + 8) & (this.memSize - 1), floatToBits(this.vf[fs_ * 4 + 2]), 4);
      this.memWrite((addr + 12) & (this.memSize - 1), floatToBits(this.vf[fs_ * 4 + 3]), 4);
      this.vi[it_] = (this.vi[it_] + 16) & (this.memSize - 1);
      return [0, 0, 0, 0];
    }

    // === C1: ILW / ISW (16-bit, VI es word address = byte offset * 2) ===
    if (op === 0x24) { // ILW: VI[ft] = sign_extend_16(VUmem[VI[is] * 2])
      const ft_ = (ins >>> 16) & 0xF;
      const is_ = (ins >>> 11) & 0xF;
      const byteAddr = (this.vi[is_] * 2) & (this.memSize - 1);
      const val16 = this.memRead(byteAddr, 2);
      const val32 = (val16 & 0x8000) ? ((val16 | 0xFFFF0000) >>> 0) : val16;
      if (ft_ !== 0) this.vi[ft_] = val32 >>> 0;
      return [0, 0, 0, 0];
    }
    if (op === 0x25) { // ISW: VUmem[VI[it] * 2] = VI[fs] & 0xFFFF
      const it_ = (ins >>> 16) & 0xF;
      const fs_ = (ins >>> 11) & 0xF;
      const byteAddr = (this.vi[it_] * 2) & (this.memSize - 1);
      this.memWrite(byteAddr, this.vi[fs_] & 0xFFFF, 2);
      return [0, 0, 0, 0];
    }

    // === C1: integer arithmetic (VI ops) ===
    if (op === 0x30) { // VIADD: VI[fd] = VI[fs] + VI[ft]
      const fd = (ins >>> 6) & 0xF;
      const fs_ = (ins >>> 11) & 0xF;
      const ft_ = (ins >>> 16) & 0xF;
      if (fd !== 0) this.vi[fd] = (this.vi[fs_] + this.vi[ft_]) >>> 0;
      return [0, 0, 0, 0];
    }
    if (op === 0x31) { // VIADDI: VI[ft] = VI[fs] + imm5
      const ft_ = (ins >>> 16) & 0xF;
      const fs_ = (ins >>> 11) & 0xF;
      const imm5 = (ins >>> 25) & 0x7F;
      if (ft_ !== 0) this.vi[ft_] = (this.vi[fs_] + imm5) >>> 0;
      return [0, 0, 0, 0];
    }
    if (op === 0x32) { // ISUBIU: VI[ft] = VI[fs] - imm5
      const ft_ = (ins >>> 16) & 0xF;
      const fs_ = (ins >>> 11) & 0xF;
      const imm5 = (ins >>> 25) & 0x7F;
      if (ft_ !== 0) this.vi[ft_] = (this.vi[fs_] - imm5) >>> 0;
      return [0, 0, 0, 0];
    }
    if (op === 0x33) { // VIAND
      const fd = (ins >>> 6) & 0xF;
      const fs_ = (ins >>> 11) & 0xF;
      const ft_ = (ins >>> 16) & 0xF;
      if (fd !== 0) this.vi[fd] = (this.vi[fs_] & this.vi[ft_]) >>> 0;
      return [0, 0, 0, 0];
    }
    if (op === 0x34) { // VIOR
      const fd = (ins >>> 6) & 0xF;
      const fs_ = (ins >>> 11) & 0xF;
      const ft_ = (ins >>> 16) & 0xF;
      if (fd !== 0) this.vi[fd] = (this.vi[fs_] | this.vi[ft_]) >>> 0;
      return [0, 0, 0, 0];
    }

    // === C1: branches (actualizan this.pc) ===
    // Todos los branches interpretan imm11 como signed offset: PC = PC + 1 + imm11
    if (op === 0x40) { // B
      const imm11 = (ins >>> 21) & 0x7FF;
      const signed = (imm11 & 0x400) ? (imm11 - 0x800) : imm11;
      this.pc = this.pc + 1 + signed;
      return [0, 0, 0, 0];
    }
    if (op === 0x41) { // BAL (branch and link): VI[it] = PC+1; PC += 1+imm11
      const it_ = (ins >>> 16) & 0xF;
      const imm11 = (ins >>> 21) & 0x7FF;
      const signed = (imm11 & 0x400) ? (imm11 - 0x800) : imm11;
      if (it_ !== 0) this.vi[it_] = (this.pc + 1) >>> 0;
      this.pc = this.pc + 1 + signed;
      return [0, 0, 0, 0];
    }
    if (op === 0x42) { // JR: PC = VI[is] (en word units)
      const is_ = (ins >>> 11) & 0xF;
      this.pc = this.vi[is_] >>> 0;
      return [0, 0, 0, 0];
    }
    if (op === 0x43) { // JALR: VI[it] = PC+1; PC = VI[is]
      const it_ = (ins >>> 16) & 0xF;
      const is_ = (ins >>> 11) & 0xF;
      if (it_ !== 0) this.vi[it_] = (this.pc + 1) >>> 0;
      this.pc = this.vi[is_] >>> 0;
      return [0, 0, 0, 0];
    }
    if (op === 0x44) { // IBEQ: if VI[it] == VI[is], branch
      const it_ = (ins >>> 16) & 0xF;
      const is_ = (ins >>> 11) & 0xF;
      const imm11 = (ins >>> 21) & 0x7FF;
      const signed = (imm11 & 0x400) ? (imm11 - 0x800) : imm11;
      if (this.vi[it_] === this.vi[is_]) this.pc = this.pc + 1 + signed;
      return [0, 0, 0, 0];
    }
    if (op === 0x45) { // IBNE: if VI[it] != VI[is], branch
      const it_ = (ins >>> 16) & 0xF;
      const is_ = (ins >>> 11) & 0xF;
      const imm11 = (ins >>> 21) & 0x7FF;
      const signed = (imm11 & 0x400) ? (imm11 - 0x800) : imm11;
      if (this.vi[it_] !== this.vi[is_]) this.pc = this.pc + 1 + signed;
      return [0, 0, 0, 0];
    }
    if (op === 0x46) { // IBLTZ: if signed(VI[is]) < 0
      const is_ = (ins >>> 11) & 0xF;
      const imm11 = (ins >>> 21) & 0x7FF;
      const signed = (imm11 & 0x400) ? (imm11 - 0x800) : imm11;
      if ((this.vi[is_] | 0) < 0) this.pc = this.pc + 1 + signed;
      return [0, 0, 0, 0];
    }
    if (op === 0x47) { // IBGTZ: if signed(VI[is]) > 0
      const is_ = (ins >>> 11) & 0xF;
      const imm11 = (ins >>> 21) & 0x7FF;
      const signed = (imm11 & 0x400) ? (imm11 - 0x800) : imm11;
      if ((this.vi[is_] | 0) > 0) this.pc = this.pc + 1 + signed;
      return [0, 0, 0, 0];
    }
    if (op === 0x48) { // IBLEZ: if signed(VI[is]) <= 0
      const is_ = (ins >>> 11) & 0xF;
      const imm11 = (ins >>> 21) & 0x7FF;
      const signed = (imm11 & 0x400) ? (imm11 - 0x800) : imm11;
      if ((this.vi[is_] | 0) <= 0) this.pc = this.pc + 1 + signed;
      return [0, 0, 0, 0];
    }
    if (op === 0x49) { // IBGEZ: if signed(VI[is]) >= 0
      const is_ = (ins >>> 11) & 0xF;
      const imm11 = (ins >>> 21) & 0x7FF;
      const signed = (imm11 & 0x400) ? (imm11 - 0x800) : imm11;
      if ((this.vi[is_] | 0) >= 0) this.pc = this.pc + 1 + signed;
      return [0, 0, 0, 0];
    }

    // === C2: XGKICK (VU1.mem → GIF PATH2) ===
    if (op === 0x50) { // XGKICK: addr = VI[is], lee GIF packet y lo envía a GS
      const is_ = (ins >>> 11) & 0xF;
      const addr = this.vi[is_];
      if (this.log) this.log('  VU1 XGKICK: addr=0x' + addr.toString(16) + ' (VI[' + is_ + '])');
      if (this.onXGKick) this.onXGKick(addr);
      return [0, 0, 0, 0];
    }

    // === Operaciones vectoriales (upper) ===
    const fd = (ins >>> 6) & 0x1F;
    const fs = (ins >>> 11) & 0x1F;
    const ft = (ins >>> 16) & 0x1F;
    const dest = (ins >>> 21) & 0xF;
    const a = this.readVF(fs);
    const b = this.readVF(ft);
    let r = [0, 0, 0, 0];
    switch (op) {
      case 0x28: r = add4(a, b); break;
      case 0x29: r = sub4(a, b); break;
      case 0x2A: r = mul4(a, b); break;
      case 0x2B: r = madd4(a, b, this.acc); break;
      case 0x2C: r = msub4(a, b, this.acc); break;
      case 0x2D: r = max4(a, b); break;
      case 0x2E: r = min4(a, b); break;
      case 0x2F: r = [Math.abs(a[0]), Math.abs(a[1]), Math.abs(a[2]), Math.abs(a[3])]; break;
      case 0x1E: r = clamp4(a, b); break;
      case 0x1C: r = [0, 0, 0, 0]; this.acc = a.slice(); break;
      case 0x1D: r = mul4(a, b); this.acc = add4(this.acc, r); break;
      case 0x04: this.q = b[3] !== 0 ? a[0] / b[3] : 0; r = a; break;
      case 0x05: this.q = Math.sqrt(Math.abs(a[0])); r = a; break;
      case 0x06: this.q = b[3] !== 0 ? 1 / Math.sqrt(Math.abs(b[3])) : 0; r = a; break;
      case 0x07: r = [lerp(a[0], a[1], b[0]), lerp(a[1], a[2], b[0]), lerp(a[2], a[3], b[0]), lerp(a[3], a[0], b[0])]; break;
      case 0x08: r = [a[0], a[1], a[2], a[3]]; this.acc = r.slice(); break;
      case 0x09: this.p = a[0] * a[1] * a[2] * a[3]; r = a; break;
      case 0x0A: case 0x0B: this.r = bitsToFloat(this.vi[ft & 0xF] | 0); r = a; break;
      case 0x0C: case 0x0D: if ((ft & 0xF) < 16) this.vi[ft & 0xF] = floatToBits(a[0]); r = a; break;
      case 0x0E: if ((ft & 0xF) < 16) this.vi[ft & 0xF] = Math.round(a[0]); r = a; break;
      default: break;
    }
    if (fd !== 0 && dest !== 0) {
      for (let i = 0; i < 4; i++) if (dest & (1 << i)) this.writeVF(fd, i, r[i]);
    }
    return r;
  },

  // Ejecuta microcódigo desde startPC (en word units), hasta maxSteps
  run(startPC, maxSteps) {
    this.pc = startPC || 0;
    const max = maxSteps || 1024;
    let steps = 0;
    for (let i = 0; i < max; i++) {
      if (this.pc * 4 >= this.memSize) break;
      const ins = this.memRead(this.pc * 4, 4);
      const prevPC = this.pc;
      this.execLower(ins);
      if (this.pc === prevPC) this.pc++;
      steps++;
    }
    if (this.log) this.log('  VU1.run: ' + steps + ' steps, final PC=' + this.pc);
    return this.pc;
  },

  readVF(reg) { const off = reg * 4; return [this.vf[off], this.vf[off+1], this.vf[off+2], this.vf[off+3]]; },
  writeVF(reg, comp, val) { if (reg === 0) return; this.vf[reg * 4 + comp] = Math.fround(val); },
  writeVF4(reg, arr) { if (reg === 0) return;
    this.vf[reg*4] = Math.fround(arr[0]); this.vf[reg*4+1] = Math.fround(arr[1]);
    this.vf[reg*4+2] = Math.fround(arr[2]); this.vf[reg*4+3] = Math.fround(arr[3]); },
};

function add4(a, b) { return [a[0]+b[0], a[1]+b[1], a[2]+b[2], a[3]+b[3]]; }
function sub4(a, b) { return [a[0]-b[0], a[1]-b[1], a[2]-b[2], a[3]-b[3]]; }
function mul4(a, b) { return [a[0]*b[0], a[1]*b[1], a[2]*b[2], a[3]*b[3]]; }
function madd4(a, b, acc) { return [a[0]*b[0]+acc[0], a[1]*b[1]+acc[1], a[2]*b[2]+acc[2], a[3]*b[3]+acc[3]]; }
function msub4(a, b, acc) { return [a[0]*b[0]-acc[0], a[1]*b[1]-acc[1], a[2]*b[2]-acc[2], a[3]*b[3]-acc[3]]; }
function max4(a, b) { return [Math.max(a[0],b[0]), Math.max(a[1],b[1]), Math.max(a[2],b[2]), Math.max(a[3],b[3])]; }
function min4(a, b) { return [Math.min(a[0],b[0]), Math.min(a[1],b[1]), Math.min(a[2],b[2]), Math.min(a[3],b[3])]; }
function clamp4(a, b) { const w = Math.abs(b[3]) || 1; return [a[0]/w, a[1]/w, a[2]/w, a[3]/w]; }
function lerp(a, b, t) { return a + (b - a) * t; }
function bitsToFloat(v) { const b = new ArrayBuffer(4); new DataView(b).setUint32(0, v >>> 0, true); return new DataView(b).getFloat32(0, true); }
function floatToBits(v) { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, Math.fround(v), true); return new DataView(b).getUint32(0, true); }

const VU0 = Object.assign({}, VU);
const VU1 = Object.assign({}, VU);
VU0.vf = null; VU1.vf = null;
VU0.vi = null; VU1.vi = null;
VU0.acc = null; VU1.acc = null;
VU0.mem = null; VU1.mem = null;
