// Rasterizer GS v12.2 — VRAM 4MB con layout PS2, transferencias, blending, TEX1, CLUT
const GS = {
  // === Framebuffer (output al canvas 640x448) ===
  framebuffer: null,
  ctx: null, canvas: null, width: 640, height: 448,

  // === VRAM real de 4MB (1M words de 32 bits) ===
  vram: null,
  VRAM_SIZE: 1 << 20,

  // === Registros de estado ===
  fbv: 0, fbw: 0, fbh: 0, fbp: 0,
  dbv: 0, dbw: 0, dbh: 0, dbp: 0,
  dispfb: 0,
  scissorX1: 0, scissorY1: 0, scissorX2: 2047, scissorY2: 2047,
  offsetX: 0, offsetY: 0,
  primType: 0, iip: 0, tme: 0,
  curColor: [0x80, 0x80, 0x80, 0x80],
  curUV: [0, 0],
  tex0: null, tex1: null, tex2: null, clut: null,
  texW: 0, texH: 0, texReady: false, texPSM: 0,
  test: 0, alpha: 0, fba: 0, fogcol: 0, prmod: 0,
  queue: [], frameReady: false, verbose: false, log: null,

  // === Transfer state ===
  blt: { bp: 0, bw: 0, psm: 0, x: 0, y: 0, w: 0, h: 0, dir: -1, active: false, pxIdx: 0 },

  init(canvas, log) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.width = canvas.width;
    this.height = canvas.height;
    this.framebuffer = new Uint32Array(this.width * this.height);
    this.framebuffer.fill(0xFF000000);
    if (!this.vram) this.vram = new Uint32Array(this.VRAM_SIZE);
    this.log = log || (() => {});
    this.resetState();
  },

  resetState() {
    this.fbv = 0; this.fbw = 0; this.fbh = 0; this.fbp = 0;
    this.dbv = 0; this.dbw = 0; this.dbh = 0; this.dbp = 0;
    this.dispfb = 0;
    this.scissorX1 = 0; this.scissorY1 = 0; this.scissorX2 = 2047; this.scissorY2 = 2047;
    this.offsetX = 0; this.offsetY = 0;
    this.primType = 0; this.iip = 0; this.tme = 0; this.abe = 0; this.fst = 1; this.q = 0; this.stq = null;
    this.curColor = [0x80, 0x80, 0x80, 0x80];
    this.curUV = [0, 0];
    this.queue.length = 0;
    this.tex0 = null; this.tex1 = null; this.tex2 = null; this.clut = null;
    this.texW = 0; this.texH = 0; this.texReady = false; this.texPSM = 0;
    this.test = 0; this.alpha = 0; this.fba = 0; this.fogcol = 0; this.prmod = 0;
    this.frameReady = false;
    this.qw = []; this.gif = null; this.gifDone = true;
    this.blt = { bp: 0, bw: 0, psm: 0, x: 0, y: 0, w: 0, h: 0, dir: -1, active: false, pxIdx: 0 };
    this.imr = 0; this.csr = 0;
  },

  writePriv(off, v) {
    switch (off) {
      case 0x00: this.pmode = v; break;
      case 0x10: this.smode1 = v; break;
      case 0x20: this.smode2 = v; break;
      case 0x30: this.srfsm = v; break;
      case 0x1000: this.csr &= ~(v & 0x1F); break; // se borra escribiendo 1
      case 0x60: this.siglbl = v; break;
      case 0x70: this.dispfb1 = v; this.dispfb = v & 0x1F; break;
      case 0x80: this.display1 = v; break;
      case 0x90: this.dispfb2 = v; break;
      case 0xA0: this.display2 = v; break;
      case 0xE0: this.bgcolor = v; break;
      case 0x1010: this.imr = v; break;
      case 0x1040: this.busdir = v; break;
    }
  },

  readPriv(off) {
    switch (off) {
      case 0x1000: return this.csr || 0;
      case 0x1010: return this.imr || 0;
      default: return 0;
    }
  },

  writeGif(off, v) {
    switch (off) {
      case 0x10: this.gifTag0 = v; break;
      case 0x20: this.gifTag1 = v; break;
      case 0x30: this.gifCnt = v; break;
      case 0x40: this.gifP3Cnt = v; break;
      case 0x50: this.gifP3Tag = v; break;
      case 0x60: this.processGifData(v); break;
    }
  },

  processGifData(v) {
    this.qw.push(v >>> 0);
    if (this.qw.length < 4) return;
    const [a, b, c, d] = this.qw.splice(0), g = this.gif;
    if (!g) {
      const nloop = a & 0x7FFF, flg = (b >>> 26) & 3, nreg = (b >>> 28) || 16;
      this.eop = (a >>> 15) & 1;
      if (nloop && flg === 0 && (b & 0x4000)) this.reg(0, (b >>> 15) & 0x7FF, 0);
      this.gifDone = !nloop && !!this.eop;
      if (nloop) this.gif = { left: flg >= 2 ? nloop : nloop * nreg, flg, nreg, i: 0, regs: [c, d] };
      return;
    }
    const next = () => {
      const r = (g.regs[g.i >> 3] >>> ((g.i & 7) * 4)) & 15;
      g.i = (g.i + 1) % g.nreg;
      g.left--;
      return r;
    };
    if (g.flg >= 2) { this.image([a, b, c, d]); g.left--; }
    else if (g.flg === 1) {
      this.reg(next(), a, b);
      if (g.left) this.reg(next(), c, d);
    } else {
      const r = next();
      if (r === 0x0E) this.reg(c & 0xFF, a, b);
      else if (r === 1) this.reg(1, ((a & 255) | ((b & 255) << 8) | ((c & 255) << 16) | ((d & 255) << 24)) >>> 0, 0);   // RGBAQ PACKED
      else if (r === 3) this.reg(3, (a & 0x3FFF) | ((b & 0x3FFF) << 16), 0);
      else if (r === 4 || r === 5) this.reg(d & 0x8000 ? 0x0D : 5, (a & 0xFFFF) | ((b & 0xFFFF) << 16), 0);
      else if (r === 2) { this.q = c; this.reg(2, a, b); }
      else if (r !== 0x0F) this.reg(r, a, b);
    }
    if (!g.left) { this.gif = null; this.gifDone = !!this.eop; }
  },

  reg(r, lo, hi) {
    switch (r) {
      case 0x00:
        this.primType = lo & 7;
        this.iip = (lo >>> 3) & 1;
        this.tme = (lo >>> 4) & 1;
        this.abe = (lo >>> 6) & 1;
        this.fst = (lo >>> 8) & 1;
        this.queue.length = 0;
        break;
      case 0x01: if (hi) this.q = hi; this.curColor = [lo & 255, (lo >>> 8) & 255, (lo >>> 16) & 255, (lo >>> 24) & 255]; break;
      case 0x02: this.stq = { s: lo, t: hi }; break;
      case 0x03: this.curUV = [(lo & 0x3FFF) / 16, ((lo >>> 16) & 0x3FFF) / 16]; break;
      case 0x04: case 0x05:
        this.pushVertex((lo & 0xFFFF), (lo >>> 16));
        break;
      case 0x0C: case 0x0D: // vértice sin dibujar (XYZF3/XYZ3)
        this.pushVertex((lo & 0xFFFF), (lo >>> 16), true);
        break;
      case 0x06: {
        this.tex0 = {
          tbp: lo & 0x3FFF, tbw: (lo >>> 14) & 0x3F,
          psm: (lo >>> 20) & 0x3F,
          tw: (lo >>> 26) & 15, th: ((lo >>> 30) | ((hi & 3) << 2)) & 15,
        };
        this.texPSM = this.tex0.psm;
        this.texW = 1 << this.tex0.tw;
        this.texH = 1 << this.tex0.th;
        this.texReady = true;
        const cpsm = (hi >>> 19) & 15, psm = this.tex0.psm;
        this.clut = (psm === 0x13 || psm === 0x14)
          ? { cbp: (hi >>> 5) & 0x3FFF, cpsm, csa: (hi >>> 24) & 31 } : null;
        break;
      }
      case 0x14: {
        this.tex1 = {
          lcm: lo & 1,
          mxl: (lo >>> 2) & 7,
          mmag: (lo >>> 5) & 1,
          mmin: (lo >>> 6) & 7,
          k: (lo >>> 5) & 0xFFF,
        };
        break;
      }
      case 0x18: this.offsetX = lo & 0xFFFF; this.offsetY = hi & 0xFFFF; break;
      case 0x50: {
        this.blt.bp = hi & 0x3FFF;
        this.blt.bw = (hi >>> 16) & 0x3F;
        this.blt.psm = (hi >>> 24) & 0x3F;
        break;
      }
      case 0x51: {
        this.blt.x = (hi >>> 0) & 0x7FF;
        this.blt.y = (hi >>> 16) & 0x7FF;
        break;
      }
      case 0x52: {
        this.blt.w = lo & 0xFFF;
        this.blt.h = hi & 0xFFF;
        break;
      }
      case 0x53: {
        this.blt.dir = lo & 3;
        this.blt.active = (this.blt.dir === 0); // 0 = del EE al GS
        this.blt.pxIdx = 0;
        break;
      }
      case 0x40: // SCISSOR_1
        this.scissorX1 = lo & 0x7FF; this.scissorX2 = (lo >>> 16) & 0x7FF;
        this.scissorY1 = hi & 0x7FF; this.scissorY2 = (hi >>> 16) & 0x7FF;
        break;
      case 0x42: this.alpha = lo; break; // ALPHA_1
      case 0x47: this.test = lo >>> 0; break; // TEST_1
      case 0x4C: // FRAME_1
        this.fbp = lo & 0x1FF;
        this.fbw = (lo >>> 16) & 0x3F;
        break;
    }
  },

  // Subida EE -> GS. Formatos: CT32, CT24, CT16, CT16S, T8 y T4.
  image(words) {
    const t = this.blt;
    if (!t.active) return;
    const bits = { 0: 32, 1: 24, 2: 16, 10: 16, 19: 8, 20: 4 }[t.psm] || 32;
    for (const w of words) {
      for (let k = 0; k < 32; k += 8) {
        if (bits === 4) { this.putTexel((w >>> k) & 15); this.putTexel((w >>> (k + 4)) & 15); continue; }
        t.acc = ((t.acc | 0) | (((w >>> k) & 255) << (t.nbits | 0))) >>> 0;
        t.nbits = (t.nbits | 0) + 8;
        if (t.nbits >= bits) { this.putTexel(t.acc); t.acc = 0; t.nbits = 0; }
      }
    }
  },

  putTexel(val) {
    const t = this.blt;
    if (t.pxIdx >= t.w * t.h) { t.active = false; return; }
    this.vramWritePixel(t.bp, t.bw, t.psm, t.x + (t.pxIdx % t.w), t.y + Math.floor(t.pxIdx / t.w), val);
    t.pxIdx++;
  },

  // Disposición lineal (no imita el swizzle real), coherente entre subida y lectura
  vramAddr(tbp, tbw, psm, x, y) {
    const shift = psm === 2 || psm === 10 ? 1 : psm === 19 ? 2 : psm === 20 ? 3 : 0;
    const stride = (tbw * 64) >> shift;
    return (tbp * 64 + y * stride + (x >> shift)) & 0xFFFFF;
  },

  vramReadPixel(tbp, tbw, psm, x, y) {
    const w = this.vram[this.vramAddr(tbp, tbw, psm, x, y)];
    if (psm === 2 || psm === 10) return (w >>> ((x & 1) * 16)) & 0xFFFF;
    if (psm === 19) return (w >>> ((x & 3) * 8)) & 0xFF;
    if (psm === 20) return (w >>> ((x & 7) * 4)) & 0xF;
    return w;
  },

  vramWritePixel(tbp, tbw, psm, x, y, val) {
    const addr = this.vramAddr(tbp, tbw, psm, x, y);
    const [bits, n] = psm === 2 || psm === 10 ? [16, 2] : psm === 19 ? [8, 4] : psm === 20 ? [4, 8] : [32, 1];
    if (bits === 32) { this.vram[addr] = val >>> 0; return; }
    const sh = (x % n) * bits, mask = (1 << bits) - 1;
    this.vram[addr] = ((this.vram[addr] & ~(mask << sh)) | ((val & mask) << sh)) >>> 0;
  },

  rgb16(h) {
    return (0x80000000 | (((h >>> 10) & 31) << 19) | (((h >>> 5) & 31) << 11) | ((h & 31) << 3)) >>> 0;
  },

  sampleTex(u, v) {
    if (!this.texReady || !this.tex0) return 0xFF000000;
    const psm = this.texPSM;
    const tbp = this.tex0.tbp, tbw = this.tex0.tbw;
    if (this.tex1 && this.tex1.mmag === 1) {
      const u0 = Math.floor(u), v0 = Math.floor(v);
      const fu = u - u0, fv = v - v0;
      const c00 = this.sampleTexRaw(tbp, tbw, psm, u0 & (this.texW - 1), v0 & (this.texH - 1));
      const c10 = this.sampleTexRaw(tbp, tbw, psm, (u0 + 1) & (this.texW - 1), v0 & (this.texH - 1));
      const c01 = this.sampleTexRaw(tbp, tbw, psm, u0 & (this.texW - 1), (v0 + 1) & (this.texH - 1));
      const c11 = this.sampleTexRaw(tbp, tbw, psm, (u0 + 1) & (this.texW - 1), (v0 + 1) & (this.texH - 1));
      return this.bilinear(c00, c10, c01, c11, fu, fv);
    }
    return this.sampleTexRaw(tbp, tbw, psm, u & (this.texW - 1), v & (this.texH - 1));
  },

  sampleTexRaw(tbp, tbw, psm, x, y) {
    const p = this.vramReadPixel(tbp, tbw, psm, x, y);
    if (psm === 0) return p >>> 0;
    if (psm === 1) return ((p & 0xFFFFFF) | 0x80000000) >>> 0;
    if (psm === 2 || psm === 10) return this.rgb16(p);
    if (psm !== 19 && psm !== 20) return 0xFF000000;
    const c = this.clut;
    if (!c) return 0x80808080;
    let i = p + (psm === 20 ? c.csa * 16 : 0);
    if (psm === 19) i = (i & ~0x18) | ((i & 8) << 1) | ((i & 16) >> 1); // orden CSM1
    const cw = psm === 19 ? 16 : (c.cpsm === 0 ? 8 : 16);
    const cx = (psm === 19 ? i : p) % cw, cy = Math.floor((psm === 19 ? i : p) / cw);
    const col = this.vramReadPixel(c.cbp, 1, c.cpsm, cx, cy);
    return c.cpsm === 0 ? col >>> 0 : this.rgb16(col);
  },

  bilinear(c00, c10, c01, c11, fu, fv) {
    const r00 = c00 & 0xFF, g00 = (c00 >>> 8) & 0xFF, b00 = (c00 >>> 16) & 0xFF, a00 = (c00 >>> 24) & 0xFF;
    const r10 = c10 & 0xFF, g10 = (c10 >>> 8) & 0xFF, b10 = (c10 >>> 16) & 0xFF, a10 = (c10 >>> 24) & 0xFF;
    const r01 = c01 & 0xFF, g01 = (c01 >>> 8) & 0xFF, b01 = (c01 >>> 16) & 0xFF, a01 = (c01 >>> 24) & 0xFF;
    const r11 = c11 & 0xFF, g11 = (c11 >>> 8) & 0xFF, b11 = (c11 >>> 16) & 0xFF, a11 = (c11 >>> 24) & 0xFF;
    const w00 = (1 - fu) * (1 - fv), w10 = fu * (1 - fv), w01 = (1 - fu) * fv, w11 = fu * fv;
    const r = (r00 * w00 + r10 * w10 + r01 * w01 + r11 * w11) | 0;
    const g = (g00 * w00 + g10 * w10 + g01 * w01 + g11 * w11) | 0;
    const b = (b00 * w00 + b10 * w10 + b01 * w01 + b11 * w11) | 0;
    const a = (a00 * w00 + a10 * w10 + a01 * w01 + a11 * w11) | 0;
    return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
  },

  alphaPass(al) {
    if (!(this.test & 1)) return true;
    const m = (this.test >>> 1) & 7, ref = (this.test >>> 4) & 255;
    return [false, true, al < ref, al <= ref, al === ref, al >= ref, al > ref, al !== ref][m];
  },

  pushVertex(rawX, rawY, noDraw) {
    const x = (rawX - this.offsetX) >> 4;
    const y = (rawY - this.offsetY) >> 4;
    const q = this.queue, p = this.primType;
    let u = this.curUV[0], v = this.curUV[1];
    if (this.tme && !this.fst && this.stq) { // coordenadas STQ
      const f = (b) => bitsToFloat(b), qv = this.q ? f(this.q) : 1;
      u = f(this.stq.s) / (qv || 1) * this.texW;
      v = f(this.stq.t) / (qv || 1) * this.texH;
    }
    q.push({ x, y, u, v, color: this.curColor.slice(0, 3) });
    if (p === 6 && q.length === 2) { if (!noDraw) this.drawSprite(q[0], q[1]); q.length = 0; }
    else if (p >= 3 && p <= 5 && q.length === 3) {
      if (!noDraw) this.drawTriangle(q[0], q[1], q[2]);
      if (p === 3) q.length = 0;
      else q.splice(p === 4 ? 0 : 1, 1);
    }
  },

  drawTriangle(a, b, c) {
    this.fillTriangle(a, b, c);
    this.frameReady = true;
  },

  drawSprite(a, b) {
    const x1 = a.x, y1 = a.y, x2 = b.x, y2 = b.y;
    const [xs, xe] = x1 < x2 ? [x1, x2] : [x2, x1];
    const [ys, ye] = y1 < y2 ? [y1, y2] : [y2, y1];
    this.fillSprite(xs, ys, xe - xs, ye - ys, a, b);
    this.frameReady = true;
  },

  fillTriangle(a, b, c) {
    const x1 = a.x, y1 = a.y, x2 = b.x, y2 = b.y, x3 = c.x, y3 = c.y;
    const useTex = this.tme && this.tex0 && this.texReady;
    const useGouraud = this.iip === 1;
    const fb = this.framebuffer, W = this.width, H = this.height;
    const minX = Math.max(this.scissorX1, Math.min(x1, x2, x3) | 0);
    const maxX = Math.min(this.scissorX2, Math.max(x1, x2, x3) | 0, W - 1);
    const minY = Math.max(this.scissorY1, Math.min(y1, y2, y3) | 0);
    const maxY = Math.min(this.scissorY2, Math.max(y1, y2, y3) | 0, H - 1);
    const area = (x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1);
    if (area === 0) return;
    const sign = area > 0 ? 1 : -1;
    const colA = a.color, colB = b.color, colC = c.color;
    const blend = this.abe === 1;
    let drawn = 0;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1)) * sign;
        const w1 = ((x3 - x2) * (y - y2) - (y3 - y2) * (x - x2)) * sign;
        const w2 = ((x1 - x3) * (y - y3) - (y1 - y3) * (x - x3)) * sign;
        if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
          const sum = w0 + w1 + w2;
          const l0 = w1 / sum, l1 = w2 / sum, l2 = w0 / sum;
          let r, g, bl, al = 0x80;
          if (useTex) {
            const u = a.u * l0 + b.u * l1 + c.u * l2;
            const v = a.v * l0 + b.v * l1 + c.v * l2;
            const tx = this.sampleTex(u, v);
            r = tx & 0xFF; g = (tx >>> 8) & 0xFF; bl = (tx >>> 16) & 0xFF; al = (tx >>> 24) & 0xFF;
          } else if (useGouraud) {
            r = (colA[0] * l0 + colB[0] * l1 + colC[0] * l2) | 0;
            g = (colA[1] * l0 + colB[1] * l1 + colC[1] * l2) | 0;
            bl = (colA[2] * l0 + colB[2] * l1 + colC[2] * l2) | 0;
          } else {
            r = colA[0]; g = colA[1]; bl = colA[2];
          }
          if (!this.alphaPass(al)) continue;
          const dstIdx = y * W + x;
          if (blend) {
            const dst = fb[dstIdx];
            const dr = dst & 0xFF, dg = (dst >>> 8) & 0xFF, db = (dst >>> 16) & 0xFF;
            const sa = al / 128;
            r = (r * sa + dr * (1 - sa)) | 0;
            g = (g * sa + dg * (1 - sa)) | 0;
            bl = (bl * sa + db * (1 - sa)) | 0;
          }
          fb[dstIdx] = (al << 24) | (bl << 16) | (g << 8) | r;
          drawn++;
        }
      }
    }
    if (this.verbose && this.log) this.log('  píxeles dibujados: ' + drawn);
  },

  fillSprite(x, y, w, h, a, b) {
    const fb = this.framebuffer, W = this.width, H = this.height;
    const xs = Math.max(this.scissorX1, x | 0);
    const ys = Math.max(this.scissorY1, y | 0);
    const xe = Math.min(this.scissorX2 + 1, (x + w) | 0, W);
    const ye = Math.min(this.scissorY2 + 1, (y + h) | 0, H);
    const useTex = this.tme && this.tex0 && this.texReady;
    const col = a.color;
    for (let yy = ys; yy < ye; yy++) {
      const row = yy * W;
      for (let xx = xs; xx < xe; xx++) {
        let r, g, bl, al = 0x80;
        if (useTex) {
          const u = a.u + (b.u - a.u) * (xx - xs) / Math.max(1, xe - xs);
          const v = a.v + (b.v - a.v) * (yy - ys) / Math.max(1, ye - ys);
          const tx = this.sampleTex(u, v);
          r = tx & 0xFF; g = (tx >>> 8) & 0xFF; bl = (tx >>> 16) & 0xFF; al = (tx >>> 24) & 0xFF;
        } else {
          r = col[0]; g = col[1]; bl = col[2];
        }
        if (!this.alphaPass(al)) continue;
        if (this.abe === 1) {
          const dst = fb[row + xx], sa = Math.min(1, al / 128);
          r = (r * sa + (dst & 255) * (1 - sa)) | 0;
          g = (g * sa + ((dst >>> 8) & 255) * (1 - sa)) | 0;
          bl = (bl * sa + ((dst >>> 16) & 255) * (1 - sa)) | 0;
        }
        fb[row + xx] = (al << 24) | (bl << 16) | (g << 8) | r;
      }
    }
  },

  present() {
    if (!this.ctx) return;
    const fb = this.framebuffer;
    const img = this.ctx.createImageData(this.width, this.height);
    const d = img.data;
    for (let i = 0, j = 0; i < fb.length; i++, j += 4) {
      const v = fb[i];
      d[j + 0] = v & 0xFF;
      d[j + 1] = (v >>> 8) & 0xFF;
      d[j + 2] = (v >>> 16) & 0xFF;
      d[j + 3] = 255;   // el alfa del GS no es transparencia del canvas
    }
    this.ctx.putImageData(img, 0, 0);
  },
};
