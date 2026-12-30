// ps2_mmi.js — R5900: MMI (128 bits), MULT1/DIV1, SA/QFSRV, LQC2/SQC2, Traps y DI/EI.
// Cargar DESPUÉS de r5900.js. No necesita compilación.
(() => {
  const P = R5900.prototype;

  // ── 1. Registros temporales de 128 bits (A = rs, B = rt, D = resultado) ──
  const view = () => {
    const x = new ArrayBuffer(16);
    return {
      w: new Int32Array(x),
      uw: new Uint32Array(x),
      h: new Int16Array(x),
      uh: new Uint16Array(x),
      b: new Int8Array(x),
      ub: new Uint8Array(x),
    };
  };
  const A = view(), B = view(), D = view();

  const load = (c, v, r) => {
    for (let i = 0; i < 4; i++) v.uw[i] = c.gpr[r * 4 + i];
  };
  const store = (c, r) => {
    if (r) for (let i = 0; i < 4; i++) c.gpr[r * 4 + i] = D.uw[i];
  };

  // ── 2. Constructores de operaciones ──
  const lanes = (t, f) => () => {
    const dst = D[t], srcA = A[t], srcB = B[t];
    for (let i = 0; i < dst.length; i++) dst[i] = f(srcA[i], srcB[i]);
  };
  const sat = (min, max, f) => (a, b) => Math.min(max, Math.max(min, f(a, b)));
  const add = (a, b) => a + b;
  const sub = (a, b) => a - b;
  const eq = (a, b) => (a === b ? -1 : 0);
  const gt = (a, b) => (a > b ? -1 : 0);
  const abs = (max) => (a, b) => Math.min(Math.abs(b), max);

  // Intercalar (PEXT*): half = 0 parte baja, 1 parte alta
  const ext = (t, half) => () => {
    const n = D[t].length / 2;
    for (let i = 0; i < n; i++) {
      D[t][2 * i] = B[t][half * n + i];
      D[t][2 * i + 1] = A[t][half * n + i];
    }
  };

  // Empaquetar (PPAC*): carriles pares
  const pack = (t) => () => {
    const n = D[t].length / 2;
    for (let i = 0; i < n; i++) {
      D[t][i] = B[t][2 * i];
      D[t][n + i] = A[t][2 * i];
    }
  };

  // Permutaciones: 'a3' = carril 3 de rs, 'b0' = carril 0 de rt
  const pick = (t, list) => {
    const l = list.split(' ').map((s) => [s[0] === 'a' ? A : B, +s.slice(1)]);
    return () => l.forEach(([v, j], i) => { D[t][i] = v[t][j]; });
  };

  const vshift = (f) => () => {
    for (const i of [0, 2]) {
      D.w[i] = f(B.w[i], A.w[i] & 31);
      D.w[i + 1] = D.w[i] >> 31;
    }
  };

  // ── 3. Tablas MMI0..MMI3 (índice = campo sa) ──
  const MMI0 = {
    0x00: lanes('w', add),
    0x01: lanes('w', sub),
    0x02: lanes('w', gt),
    0x03: lanes('w', Math.max),
    0x04: lanes('h', add),
    0x05: lanes('h', sub),
    0x06: lanes('h', gt),
    0x07: lanes('h', Math.max),
    0x08: lanes('b', add),
    0x09: lanes('b', sub),
    0x0A: lanes('b', gt),
    0x10: lanes('w', sat(-0x80000000, 0x7FFFFFFF, add)),
    0x11: lanes('w', sat(-0x80000000, 0x7FFFFFFF, sub)),
    0x12: ext('w', 0),
    0x13: pack('w'),
    0x14: lanes('h', sat(-32768, 32767, add)),
    0x15: lanes('h', sat(-32768, 32767, sub)),
    0x16: ext('h', 0),
    0x17: pack('h'),
    0x18: lanes('b', sat(-128, 127, add)),
    0x19: lanes('b', sat(-128, 127, sub)),
    0x1A: ext('b', 0),
    0x1B: pack('b'),
  };

  const MMI1 = {
    0x01: lanes('w', abs(0x7FFFFFFF)),
    0x02: lanes('w', eq),
    0x03: lanes('w', Math.min),
    0x04: () => {
      for (let i = 0; i < 8; i++) {
        D.h[i] = i < 4 ? A.h[i] - B.h[i] : A.h[i] + B.h[i];
      }
    },
    0x05: lanes('h', abs(32767)),
    0x06: lanes('h', eq),
    0x07: lanes('h', Math.min),
    0x0A: lanes('b', eq),
    0x10: lanes('uw', sat(0, 0xFFFFFFFF, add)),
    0x11: lanes('uw', sat(0, 0xFFFFFFFF, sub)),
    0x12: ext('w', 1),
    0x14: lanes('uh', sat(0, 0xFFFF, add)),
    0x15: lanes('uh', sat(0, 0xFFFF, sub)),
    0x16: ext('h', 1),
    0x18: lanes('ub', sat(0, 0xFF, add)),
    0x19: lanes('ub', sat(0, 0xFF, sub)),
    0x1A: ext('b', 1),
    0x1B: (c) => {
      for (let i = 0; i < 16; i++) {
        const j = i + c.sa;
        D.ub[i] = j < 16 ? B.ub[j] : A.ub[j - 16];
      }
    },
  };

  const MMI2 = {
    0x02: vshift((v, s) => v << s),
    0x03: vshift((v, s) => v >>> s),
    0x0A: pick('h', 'b0 a4 b1 a5 b2 a6 b3 a7'),
    0x0E: pick('w', 'b0 b1 a0 a1'),
    0x12: lanes('uw', (a, b) => a & b),
    0x13: lanes('uw', (a, b) => a ^ b),
    0x1A: pick('h', 'b2 b1 b0 b3 b6 b5 b4 b7'),
    0x1B: pick('h', 'b3 b2 b1 b0 b7 b6 b5 b4'),
    0x1E: pick('w', 'b2 b1 b0 b3'),
    0x1F: pick('w', 'b1 b2 b0 b3'),
  };

  const MMI3 = {
    0x03: vshift((v, s) => v >> s),
    0x0A: pick('h', 'b0 a0 b2 a2 b4 a4 b6 a6'),
    0x0E: pick('w', 'a2 a3 b2 b3'),
    0x12: lanes('uw', (a, b) => a | b),
    0x13: lanes('uw', (a, b) => ~(a | b)),
    0x1A: pick('h', 'b0 b2 b1 b3 b4 b6 b5 b7'),
    0x1B: pick('h', 'b0 b0 b0 b0 b4 b4 b4 b4'),
    0x1E: pick('w', 'b0 b2 b1 b3'),
  };

  const GROUPS = { 0x08: MMI0, 0x28: MMI1, 0x09: MMI2, 0x29: MMI3 };
  const SHIFTS = {
    0x34: ['uh', (v, s) => v << (s & 15)],
    0x36: ['uh', (v, s) => v >>> (s & 15)],
    0x37: ['h', (v, s) => v >> (s & 15)],
    0x3C: ['uw', (v, s) => v << s],
    0x3E: ['uw', (v, s) => v >>> s],
    0x3F: ['w', (v, s) => v >> s],
  };

  // ── 4. Multiplicación y división (n = '' → HI/LO, '1' → HI1/LO1) ──
  const mult = (c, n, x, y, accumulate = false) => {
    const prev = accumulate ? (BigInt(c['hi' + n]) << 32n) | BigInt(c['lo' + n] >>> 0) : 0n;
    const r = prev + BigInt(x) * BigInt(y);
    c['lo' + n] = Number(BigInt.asIntN(32, r));
    c['hi' + n] = Number(BigInt.asIntN(32, r >> 32n));
    return c['lo' + n];
  };

  const div1 = (c, x, y) => {
    if (y === 0) {
      c.lo1 = x < 0 ? 1 : -1;
      c.hi1 = x | 0;
    } else {
      c.lo1 = (x / y) | 0;
      c.hi1 = (x % y) | 0;
    }
  };

  // ── 5. Opcode 0x1C (SPECIAL2) ──
  P.special2 = function (ins, pc, rd, sh, a, b) {
    const fn = ins & 63, rs = (ins >>> 21) & 31, rt = (ins >>> 16) & 31;
    const group = GROUPS[fn], shift = SHIFTS[fn];

    if ((group || shift) && !(fn === 0x09 && (sh === 8 || sh === 9))) {
      load(this, A, rs);
      load(this, B, rt);
      if (shift) {
        const [t, f] = shift;
        for (let i = 0; i < D[t].length; i++) D[t][i] = f(B[t][i], sh);
      } else if (group[sh]) {
        group[sh](this);
      } else {
        return this.unimplemented(ins, pc);
      }
      return store(this, rd);
    }

    // PMFHL.LW/UW (sa 0/1), PMFHI, PMFLO
    const q =
      fn === 0x30 && sh < 2 ? [this.lo, this.hi, this.lo1, this.hi1].map((v) => (sh ? v >> 31 : v))
      : fn === 0x09 && sh === 8 ? [this.hi, this.hi >> 31, this.hi1, this.hi1 >> 31]
      : fn === 0x09 && sh === 9 ? [this.lo, this.lo >> 31, this.lo1, this.lo1 >> 31]
      : null;

    if (q) {
      if (rd) this.gpr.set(q, rd * 4);
      return;
    }

    switch (fn) {
      case 0x00: this.set(rd, mult(this, '', a, b, true)); break;
      case 0x01: this.set(rd, mult(this, '', a >>> 0, b >>> 0, true)); break;
      case 0x04: { // PLZCW
        const n = [0, 1].map((i) => {
          const v = this.gpr[rs * 4 + i] | 0;
          return Math.clz32(v ^ (v >> 31)) - 1;
        });
        if (rd) {
          this.gpr[rd * 4] = n[0];
          this.gpr[rd * 4 + 1] = n[1];
        }
        break;
      }
      case 0x10: this.set(rd, this.hi1); break;
      case 0x11: this.hi1 = a; break;
      case 0x12: this.set(rd, this.lo1); break;
      case 0x13: this.lo1 = a; break;
      case 0x18: this.set(rd, mult(this, '1', a, b, false)); break;
      case 0x19: this.set(rd, mult(this, '1', a >>> 0, b >>> 0, false)); break;
      case 0x1A: div1(this, a, b); break;
      case 0x1B: div1(this, a >>> 0, b >>> 0); if (!b) this.lo1 = -1; break;
      case 0x20: this.set(rd, mult(this, '1', a, b, true)); break;
      case 0x21: this.set(rd, mult(this, '1', a >>> 0, b >>> 0, true)); break;
      default: this.unimplemented(ins, pc);
    }
  };

  // ── Trampas: TGE, TGEU, TLT, TLTU, TEQ, TNE (solo detienen si se cumple) ──
  const trap = (c, k, rs, y, pc, code) => {
    const x = BigInt.asIntN(64, c.get64(rs));
    const ux = BigInt.asUintN(64, x);
    const uy = BigInt.asUintN(64, y);
    const hit = [x >= y, ux >= uy, x < y, ux < uy, x === y, false, x !== y][k];
    if (!hit) return;
    c.pc = pc >>> 0;
    throw new Error('Trampa activada en PC 0x' + hex(pc) + (code === 7 ? ' (división por cero)' : ' (código ' + code + ')'));
  };

  // ── 6. MTSAB / MTSAH (SA se guarda en bytes) ──
  const regimm = P.regimm;
  P.regimm = function (ins, pc, rt, a, tgt) {
    if (rt >= 0x08 && rt <= 0x0E && rt !== 0x0D) {
      trap(this, rt - 8, (ins >>> 21) & 31, BigInt((ins << 16) >> 16), pc, 0);
    } else if (rt === 0x18) {
      this.sa = (a ^ ins) & 15;
    } else if (rt === 0x19) {
      this.sa = ((a ^ ins) & 7) << 1;
    } else {
      regimm.call(this, ins, pc, rt, a, tgt);
    }
  };

  // ── DI / EI: bit 16 (EIE) del registro Status ──
  const cop0 = P.cop0Op;
  P.cop0Op = function (ins, pc, rs, rt, rd, sh) {
    if (rs === 0x10 && (ins & 63) === 0x39) this.cop0[12] &= ~0x10000;
    else if (rs === 0x10 && (ins & 63) === 0x38) this.cop0[12] |= 0x10000;
    else cop0.call(this, ins, pc, rs, rt, rd, sh);
  };

  // ── 7. Traps SPECIAL, MFSA, MTSA, LQC2, SQC2 ──
  const fail = P.unimplemented;
  P.unimplemented = function (ins, pc) {
    const op = ins >>> 26, rs = (ins >>> 21) & 31, rt = (ins >>> 16) & 31;
    const fn = ins & 63;

    if (op === 0 && fn >= 0x30 && fn <= 0x36 && fn !== 0x35) {
      return trap(this, fn - 0x30, rs, BigInt.asIntN(64, this.get64(rt)), pc, (ins >>> 6) & 0x3FF);
    }
    if (op === 0 && fn === 0x28) return this.set((ins >>> 11) & 31, this.sa);
    if (op === 0 && fn === 0x29) {
      this.sa = this.get(rs) & 15;
      return;
    }
    if ((op === 0x36 || op === 0x3E) && typeof VU0 !== 'undefined') {
      const ea = (this.get(rs) + ((ins << 16) >> 16)) & ~15;
      const vf = new Uint32Array(VU0.vf.buffer, rt * 16, 4);
      for (let i = 0; i < 4; i++) {
        if (op === 0x3E) this.write32(ea + 4 * i, vf[i]);
        else if (rt) vf[i] = this.read32(ea + 4 * i);
      }
      return;
    }
    fail.call(this, ins, pc);
  };
})();
