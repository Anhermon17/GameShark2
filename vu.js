// VU0/VU1 mínimos: 32 registros VF (4 floats), 16 VI, ACC, Q, P, I, R.
// Implementa las instrucciones vectoriales más comunes y el acceso desde la CPU.
const VU = {
  // Estado de un VU
  vf: null,        // Float32Array(32 * 4)
  vi: null,        // Uint32Array(16)
  acc: [0,0,0,0],
  q: 0, p: 0, i: 0, r: 0,
  status: 0, mac: 0, clip: 0, rflag: 0,
  pc: 0,          // PC del microprograma (para VU1 con microcódigo)
  running: false,
  isVU1: false,
  // Memoria de datos: VU0 = 4KB, VU1 = 16KB (como floats empaquetados)
  mem: null,
  memSize: 0,
  log: null,

  init(isVU1, log) {
    this.isVU1 = isVU1;
    this.vf = new Float32Array(32 * 4);
    this.vi = new Uint32Array(16);
    this.vi[0] = 0; // VI00 siempre 0
    this.acc = [0, 0, 0, 0];
    this.q = 0; this.p = 0; this.i = 0; this.r = 0;
    this.status = 0; this.mac = 0; this.clip = 0; this.rflag = 0;
    this.pc = 0;
    this.running = false;
    this.memSize = isVU1 ? 0x4000 : 0x1000;  // 16 KB / 4 KB
    this.mem = new Uint8Array(this.memSize);
    this.log = log || (() => {});
  },

  reset() {
    this.vf.fill(0);
    this.vi.fill(0);
    this.acc = [0, 0, 0, 0];
    this.q = 0; this.p = 0; this.i = 0; this.r = 0;
    this.status = 0; this.mac = 0; this.clip = 0; this.rflag = 0;
    this.pc = 0;
    this.running = false;
    this.mem.fill(0);
  },

  // Lectura/escritura de memoria de datos del VU (4 bytes por dirección)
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

  // Acceso a VF desde la CPU (MFC2/MTC2/QMFC2/QMTC2)
  mfc2(reg, word) {
    const off = reg * 4 + (word & 3);
    return new DataView(this.vf.buffer).getUint32(off * 4, true);
  },
  mtc2(reg, word, val) {
    const off = reg * 4 + (word & 3);
    new DataView(this.vf.buffer).setUint32(off * 4, val >>> 0, true);
  },
  // Acceso a VI
  cfc2(reg) {
    if (reg < 16) return this.vi[reg];
    // Registros especiales (Q, P, I, R, etc.) mapeados a partir de VI[16..]
    // En VU0/VU1, los VI 16..31 son registros especiales
    switch (reg) {
      case 16: return this.status;
      case 17: return this.mac;
      case 18: return this.clip;
      case 19: return floatToBits(this.r);
      case 20: return floatToBits(this.i);
      case 21: return floatToBits(this.q);
      case 22: return floatToBits(this.p);
      case 26: return this.rflag;
      case 27: return 0;
      default: return 0;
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
      case 27: break;
      default: break;
    }
  },

  // Ejecuta una instrucción del VU (formato inferior + superior).
  // Aquí aceptamos la instrucción "lower" sola, con el formato simplificado
  // que usan los emuladores: opcode de 11 bits + operandos.
  // Este ejecutor se invoca desde CPU cuando un juego ejecuta VCALLMS o desde
  // un microprograma cargado en memoria (VU1).
  execLower(ins) {
    const dest = (ins >>> 21) & 0x1F;
    const ft = (ins >>> 16) & 0x1F;
    const fs = (ins >>> 11) & 0x1F;
    const fd = (ins >>> 6) & 0x1F;
    const op = ins & 0x3F;
    // Campo de destino (dest) controla qué componentes se escriben (x,y,z,w)
    const destMask = dest & 0xF;
    const a = this.readVF(fs);
    const b = this.readVF(ft);
    let r = [0, 0, 0, 0];

    switch (op) {
      case 0x00: r = [0, 0, 0, 0]; break;                              // NOP / LQ
      case 0x28: r = add4(a, b); break;                                // ADDx/y/z/w
      case 0x29: r = sub4(a, b); break;                                // SUBx/y/z/w
      case 0x2A: r = mul4(a, b); break;                                // MULx/y/z/w
      case 0x2B: r = madd4(a, b, this.acc); break;                     // MADD
      case 0x2C: r = msub4(a, b, this.acc); break;                     // MSUB
      case 0x2D: r = max4(a, b); break;                                // MAX
      case 0x2E: r = min4(a, b); break;                                // MIN
      case 0x2F: r = [Math.abs(a[0]), Math.abs(a[1]), Math.abs(a[2]), Math.abs(a[3])]; break; // ABS
      case 0x1E: r = clamp4(a, b); break;                              // CLIP
      case 0x1C: r = [0, 0, 0, 0]; this.acc = a.slice(); break;        // OPMULA (aprox)
      case 0x1D: r = mul4(a, b); this.acc = add4(this.acc, r); break;  // OPMSUB (aprox)
      case 0x04: this.q = b[3] !== 0 ? a[0] / b[3] : 0; r = a; break;  // DIV
      case 0x05: this.q = Math.sqrt(Math.abs(a[0])); r = a; break;     // SQRT
      case 0x06: this.q = b[3] !== 0 ? 1 / Math.sqrt(Math.abs(b[3])) : 0; r = a; break; // RSQRT
      case 0x07: r = [lerp(a[0], a[1], b[0]), lerp(a[1], a[2], b[0]), lerp(a[2], a[3], b[0]), lerp(a[3], a[0], b[0])]; break; // LERP
      case 0x08: r = [a[0], a[1], a[2], a[3]]; this.acc = r.slice(); break; // WAITQ (aprox)
      case 0x09: this.p = a[0] * a[1] * a[2] * a[3]; r = a; break;     // MTIR / wait
      case 0x0A: this.r = bitsToFloat(this.vi[ft & 0xF] | 0); r = a; break; // RNEXT
      case 0x0B: this.r = bitsToFloat(this.vi[ft & 0xF] | 0); r = a; break; // RGET
      case 0x0C: this.vi[ft & 0xF] = floatToBits(a[0]); r = a; break;  // RINIT
      case 0x0D: this.vi[ft & 0xF] = floatToBits(a[0]); r = a; break;  // RXOR
      case 0x0E: this.vi[ft & 0xF] = Math.round(a[0]); r = a; break;   // WAITQ (approx)
      default: break;
    }

    // Escritura con máscara de componentes
    if (dest !== 0) {
      for (let i = 0; i < 4; i++) {
        if (destMask & (1 << i)) this.writeVF(dest, i, r[i]);
      }
    }
    return r;
  },

  readVF(reg) {
    const off = reg * 4;
    return [this.vf[off], this.vf[off + 1], this.vf[off + 2], this.vf[off + 3]];
  },
  writeVF(reg, comp, val) {
    if (reg === 0) return;
    this.vf[reg * 4 + comp] = Math.fround(val);
  },
  writeVF4(reg, arr) {
    if (reg === 0) return;
    this.vf[reg * 4] = Math.fround(arr[0]);
    this.vf[reg * 4 + 1] = Math.fround(arr[1]);
    this.vf[reg * 4 + 2] = Math.fround(arr[2]);
    this.vf[reg * 4 + 3] = Math.fround(arr[3]);
  },
};

function add4(a, b) { return [a[0]+b[0], a[1]+b[1], a[2]+b[2], a[3]+b[3]]; }
function sub4(a, b) { return [a[0]-b[0], a[1]-b[1], a[2]-b[2], a[3]-b[3]]; }
function mul4(a, b) { return [a[0]*b[0], a[1]*b[1], a[2]*b[2], a[3]*b[3]]; }
function madd4(a, b, acc) { return [a[0]*b[0]+acc[0], a[1]*b[1]+acc[1], a[2]*b[2]+acc[2], a[3]*b[3]+acc[3]]; }
function msub4(a, b, acc) { return [a[0]*b[0]-acc[0], a[1]*b[1]-acc[1], a[2]*b[2]-acc[2], a[3]*b[3]-acc[3]]; }
function max4(a, b) { return [Math.max(a[0],b[0]), Math.max(a[1],b[1]), Math.max(a[2],b[2]), Math.max(a[3],b[3])]; }
function min4(a, b) { return [Math.min(a[0],b[0]), Math.min(a[1],b[1]), Math.min(a[2],b[2]), Math.min(a[3],b[3])]; }
function clamp4(a, b) {
  // CLIP: compara a con b (b es el w del vector)
  const w = Math.abs(b[3]) || 1;
  return [a[0] / w, a[1] / w, a[2] / w, a[3] / w];
}
function lerp(a, b, t) { return a + (b - a) * t; }
function bitsToFloat(v) { const b = new ArrayBuffer(4); new DataView(b).setUint32(0, v >>> 0, true); return new DataView(b).getFloat32(0, true); }
function floatToBits(v) { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, Math.fround(v), true); return new DataView(b).getUint32(0, true); }

// Creamos las dos instancias globales
const VU0 = Object.assign({}, VU);
const VU1 = Object.assign({}, VU);
// Copiamos las funciones que usan `this` (ya están en VU)
// Importante: los métodos usan `this`, así que las instancias deben tener
// sus propias copias de los campos mutables. Object.assign las crea.
// Los métodos se heredan del prototipo de VU, pero como VU es un objeto literal,
// hacemos un pequeño parche para que cada instancia tenga su propio estado:
VU0.vf = null; VU1.vf = null;
VU0.vi = null; VU1.vi = null;
VU0.acc = null; VU1.acc = null;
VU0.mem = null; VU1.mem = null;
