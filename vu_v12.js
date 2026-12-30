// VU0/VU1 v12 — fix opcodes (branches/XGKICK ahora en 0x35-0x3F)
const VU = {
  vf: null, vi: null, acc: [0,0,0,0], q: 0, p: 0, i: 0, r: 0,
  status: 0, mac: 0, clip: 0, rflag: 0,
  pc: 0, running: false, isVU1: false,
  mem: null, memSize: 0, microDv: null, memDv: null, log: null,
  onXGKick: null,

  init(isVU1, log) {
    this.isVU1 = isVU1;
    this.vf = new Float32Array(32 * 4);
    this.vi = new Uint32Array(16);
    this.vf[3] = 1;
    this.micro = new Uint8Array(isVU1 ? 0x4000 : 0x1000);
    this.microDv = new DataView(this.micro.buffer);
    this.acc = [0, 0, 0, 0];
    this.q = 0; this.p = 0; this.i = 0; this.r = 0;
    this.status = 0; this.mac = 0; this.clip = 0; this.rflag = 0;
    this.pc = 0; this.running = false;
    this.memSize = isVU1 ? 0x4000 : 0x1000;
    this.mem = new Uint8Array(this.memSize);
    this.memDv = new DataView(this.mem.buffer);
    this.log = log || (() => {});
  },

  reset() {
    this.vf.fill(0); this.vf[3] = 1; this.vi.fill(0); this.micro.fill(0);
    this.acc = [0, 0, 0, 0]; this.q = 0; this.p = 0; this.i = 0; this.r = 0;
    this.status = 0; this.mac = 0; this.clip = 0; this.rflag = 0;
    this.pc = 0; this.running = false; this.mem.fill(0);
  },

  memRead(addr, size) {
    addr &= (this.memSize - 1);
    const dv = this.memDv;
    if (size === 4) return dv.getUint32(addr, true);
    if (size === 2) return dv.getUint16(addr, true);
    return this.mem[addr];
  },
  memWrite(addr, v, size) {
    addr &= (this.memSize - 1);
    const dv = this.memDv;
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

  // Codificación real de PS2. Cada instrucción son 64 bits: lower (+0) y upper (+4).
  loadMicro(pairs, at = 0) {
    pairs.forEach(([lo, up], i) => { this.microDv.setUint32((at + i) * 8, lo >>> 0, true); this.microDv.setUint32((at + i) * 8 + 4, up >>> 0, true); });
  },
  quad(q) { return (q * 16) & (this.memSize - 1); },
  setVI(r, v) { if (r) this.vi[r] = v & 0xFFFF; },
  loadQ(ft, dest, q) { for (let c = 0; c < 4; c++) if (dest & (8 >> c)) this.writeVF(ft, c, bitsToFloat(this.memRead(this.quad(q) + c * 4, 4))); },
  storeQ(fs, dest, q) { for (let c = 0; c < 4; c++) if (dest & (8 >> c)) this.memWrite(this.quad(q) + c * 4, floatToBits(this.vf[fs * 4 + c]), 4); },

  execLower(ins) {
    ins >>>= 0;
    const op = ins >>> 25, dest = (ins >>> 21) & 15, it = (ins >>> 16) & 15, ft = (ins >>> 16) & 31;
    const is = (ins >>> 11) & 15, fs = (ins >>> 11) & 31, imm = (ins << 21) >> 21;
    const imm15 = (dest << 11) | (ins & 0x7FF);
    const s = (r) => (this.vi[r] << 16) >> 16;
    const jump = () => { this.branch = this.pc + 1 + imm; };
    switch (op) {
      case 0x00: return this.loadQ(ft, dest, s(is) + imm);
      case 0x01: return this.storeQ(fs, dest, s(it) + imm);
      case 0x04: for (let c = 0; c < 4; c++) if (dest & (8 >> c)) this.setVI(it, this.memRead(this.quad(s(is) + imm) + c * 4, 2)); return;
      case 0x05: for (let c = 0; c < 4; c++) if (dest & (8 >> c)) this.memWrite(this.quad(s(is) + imm) + c * 4, this.vi[it], 4); return;
      case 0x08: return this.setVI(it, this.vi[is] + imm15);
      case 0x09: return this.setVI(it, this.vi[is] - imm15);
      case 0x20: return jump();
      case 0x21: this.setVI(it, this.pc + 2); return jump();
      case 0x24: this.branch = this.vi[is]; return;
      case 0x25: this.branch = this.vi[is]; return this.setVI(it, this.pc + 2);
      case 0x28: if (this.vi[it] === this.vi[is]) jump(); return;
      case 0x29: if (this.vi[it] !== this.vi[is]) jump(); return;
      case 0x2C: if (s(is) < 0) jump(); return;
      case 0x2D: if (s(is) > 0) jump(); return;
      case 0x2E: if (s(is) <= 0) jump(); return;
      case 0x2F: if (s(is) >= 0) jump(); return;
      case 0x40: {
        const id = (ins >>> 6) & 15, f = ins & 63;
        if (f === 0x30) return this.setVI(id, this.vi[is] + this.vi[it]);
        if (f === 0x31) return this.setVI(id, this.vi[is] - this.vi[it]);
        if (f === 0x32) return this.setVI(it, this.vi[is] + ((ins << 21) >> 27));
        if (f === 0x34) return this.setVI(id, this.vi[is] & this.vi[it]);
        if (f === 0x35) return this.setVI(id, this.vi[is] | this.vi[it]);
        const x = ins & 0x7FF;
        if (x === 0x33C) { if (ft) for (let c = 0; c < 4; c++) if (dest & (8 >> c)) this.vf[ft * 4 + c] = this.vf[fs * 4 + c]; return; }
        if (x === 0x37C) { this.loadQ(ft, dest, this.vi[is]); return this.setVI(is, this.vi[is] + 1); }
        if (x === 0x37D) { this.storeQ(fs, dest, this.vi[it]); return this.setVI(it, this.vi[it] + 1); }
        if (x === 0x6BC) return this.setVI(it, this.top || 0);
        if (x === 0x6FC) {
          const addr = this.quad(this.vi[is]);
          this.log('  VU1 XGKICK: addr=0x' + addr.toString(16) + ' (VI[' + is + '])');
          if (this.onXGKick) this.onXGKick(addr);
          return;
        }
      }
    }
    throw new Error('VU lower no implementada: 0x' + ins.toString(16));
  },

  // Devuelve una función que escribe el resultado, para que lower lea los valores anteriores.
  upper(ins) {
    const dest = (ins >>> 21) & 15, ft = (ins >>> 16) & 31, fs = (ins >>> 11) & 31, fd = (ins >>> 6) & 31;
    const f = ins & 63, x = ins & 0x7FF, a = this.readVF(fs), b = this.readVF(ft);
    const put = (arr, v) => () => { for (let c = 0; c < 4; c++) if (dest & (8 >> c)) arr(c, v(c)); };
    const reg = (r) => (c, v) => this.writeVF(r, c, v), acc = (c, v) => { this.acc[c] = Math.fround(v); };
    if (x === 0x2FF) return () => {};
    if (x === 0x17C || x === 0x17D) { const k = x === 0x17D ? 16 : 1; return put((c, v) => { if (ft) new Int32Array(this.vf.buffer)[ft * 4 + c] = v; }, (c) => Math.trunc(a[c] * k)); }
    if (f >= 0x3C) { // ACC con broadcast
      const g = fd, bc = f & 3;
      if (g === 0) return put(acc, (c) => a[c] + b[bc]);
      if (g === 2) return put(acc, (c) => this.acc[c] + a[c] * b[bc]);
      if (g === 6) return put(acc, (c) => a[c] * b[bc]);
    }
    const bc = b[f & 3];
    if (f < 4) return put(reg(fd), (c) => a[c] + bc);
    if (f < 8) return put(reg(fd), (c) => a[c] - bc);
    if (f < 12) return put(reg(fd), (c) => this.acc[c] + a[c] * bc);
    if (f >= 0x18 && f < 0x1C) return put(reg(fd), (c) => a[c] * bc);
    const t = { 0x28: (c) => a[c] + b[c], 0x29: (c) => this.acc[c] + a[c] * b[c], 0x2A: (c) => a[c] * b[c],
      0x2B: (c) => Math.max(a[c], b[c]), 0x2C: (c) => a[c] - b[c], 0x2F: (c) => Math.min(a[c], b[c]) }[f];
    if (t) return put(reg(fd), t);
    throw new Error('VU upper no implementada: 0x' + (ins >>> 0).toString(16));
  },

  // startPC en instrucciones de 64 bits. Con delay slot en saltos y parada por E-bit.
  run(startPC, maxSteps) {
    const dv = this.microDv, total = this.micro.length / 8;
    this.pc = (startPC || 0) % total; this.branch = null;
    let steps = 0, ending = false;
    while (steps < (maxSteps || 1024)) {
      const lo = dv.getUint32(this.pc * 8, true), up = dv.getUint32(this.pc * 8 + 4, true);
      const target = this.branch; this.branch = null;
      const commit = this.upper(up);
      if (up >>> 31) this.i = bitsToFloat(lo); else this.execLower(lo);
      commit();
      steps++;
      this.pc = (target ?? this.pc + 1) % total;
      if (ending) break;
      ending = (up & 0x40000000) !== 0;
    }
    this.log('  VU1.run: ' + steps + ' steps, final PC=' + this.pc);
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
