// Rasterizer GS v12.3 + VU0/VU1 instanciados
const GS = {
  framebuffer: null, imgData: null,
  ctx: null, canvas: null, width: 640, height: 448,
  vram: null, VRAM_SIZE: 1 << 20,
  fbv: 0, fbw: 0, fbh: 0, fbp: 0,
  dbv: 0, dbw: 0, dbh: 0, dbp: 0,
  dispfb: 0, dispfb1: 0, display1: 0, dispfb2: 0, display2: 0, bgcolor: 0,
  pmode: 0, smode1: 0, smode2: 0, srfsm: 0, siglbl: 0, busdir: 0,
  gifTag0: 0, gifTag1: 0, gifCnt: 0, gifP3Cnt: 0, gifP3Tag: 0,
  scissorX1: 0, scissorY1: 0, scissorX2: 2047, scissorY2: 2047,
  offsetX: 0, offsetY: 0,
  primType: 0, iip: 0, tme: 0, abe: 0, fst: 1, q: 0, stq: null,
  curColor: [0x80, 0x80, 0x80, 0x80], curUV: [0, 0],
  tex0: null, tex1: null, tex2: null, clut: null,
  texW: 0, texH: 0, texReady: false, texPSM: 0,
  test: 0, alpha: 0, fba: 0, fogcol: 0, prmod: 0,
  queue: [], qw: [], gif: null, gifDone: true, eop: 0,
  frameReady: false, primCount: 0, verbose: false, log: null,
  imr: 0, csr: 0,
  blt: { bp: 0, bw: 0, psm: 0, x: 0, y: 0, w: 0, h: 0, dir: -1, active: false, pxIdx: 0, acc: 0, nbits: 0 },

  init(canvas, log) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.width = canvas.width;
    this.height = canvas.height;
    this.framebuffer = new Uint32Array(this.width * this.height);
    this.framebuffer.fill(0xFF000000);
    this.imgData = this.ctx ? this.ctx.createImageData(this.width, this.height) : null;
    if (!this.vram) this.vram = new Uint32Array(this.VRAM_SIZE);
    this.log = log || (() => {});
    this.resetState();
  },

  resetState() {
    this.fbv = this.fbw = this.fbh = this.fbp = 0;
    this.dbv = this.dbw = this.dbh = this.dbp = 0;
    this.dispfb = this.dispfb1 = this.display1 = this.dispfb2 = this.display2 = this.bgcolor = 0;
    this.scissorX1 = this.scissorY1 = 0; this.scissorX2 = this.scissorY2 = 2047;
    this.offsetX = this.offsetY = 0;
    this.primType = this.iip = this.tme = this.abe = 0; this.fst = 1; this.q = 0; this.stq = null;
    this.curColor = [0x80, 0x80, 0x80, 0x80]; this.curUV = [0, 0];
    this.queue.length = 0; this.qw.length = 0;
    this.tex0 = this.tex1 = this.tex2 = this.clut = null;
    this.texW = this.texH = this.texPSM = 0; this.texReady = false;
    this.test = this.alpha = this.fba = this.fogcol = this.prmod = 0;
    this.frameReady = false; this.primCount = 0;
    this.gif = null; this.gifDone = true; this.eop = 0;
    this.blt = { bp: 0, bw: 0, psm: 0, x: 0, y: 0, w: 0, h: 0, dir: -1, active: false, pxIdx: 0, acc: 0, nbits: 0 };
    this.imr = this.csr = 0;
  },

  writePriv(off, v) {
    switch (off) {
      case 0x00: this.pmode = v; break;
      case 0x10: this.smode1 = v; break;
      case 0x20: this.smode2 = v; break;
      case 0x30: this.srfsm = v; break;
      case 0x60: this.siglbl = v; break;
      case 0x70: this.dispfb1 = v; this.dispfb = v & 0x1F; break;
      case 0x80: this.display1 = v; break;
      case 0x90: this.dispfb2 = v; break;
      case 0xA0: this.display2 = v; break;
      case 0xE0: this.bgcolor = v; break;
      case 0x1000: this.csr &= ~(v & 0x1F); break;
      case 0x1010: this.imr = v; break;
      case 0x1040: this.busdir = v; break;
    }
  },

  readPriv(off) {
    if (off === 0x1000) return this.csr || 0;
    if (off === 0x1010) return this.imr || 0;
    return 0;
  },

  writeGif(off, v) {
    if (off === 0x10) this.gifTag0 = v;
    else if (off === 0x20) this.gifTag1 = v;
    else if (off === 0x30) this.gifCnt = v;
    else if (off === 0x40) this.gifP3Cnt = v;
    else if (off === 0x50) this.gifP3Tag = v;
    else if (off === 0x60) this.processGifData(v);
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
      else if (r === 1) this.reg(1, ((a & 255) | ((b & 255) << 8) | ((c & 255) << 16) | ((d & 255) << 24)) >>> 0, 0);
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
        this.primType = lo & 7; this.iip = (lo >>> 3) & 1; this.tme = (lo >>> 4) & 1;
        this.abe = (lo >>> 6) & 1; this.fst = (lo >>> 8) & 1; this.queue.length = 0; break;
      case 0x01:
        if (hi) this.q = hi;
        this.curColor = [lo & 255, (lo >>> 8) & 255, (lo >>> 16) & 255, (lo >>> 24) & 255]; break;
      case 0x02: this.stq = { s: lo, t: hi }; break;
      case 0x03: this.curUV = [(lo & 0x3FFF) / 16, ((lo >>> 16) & 0x3FFF) / 16]; break;
      case 0x04: case 0x05: this.pushVertex(lo & 0xFFFF, lo >>> 16, false); break;
      case 0x0C: case 0x0D: this.pushVertex(lo & 0xFFFF, lo >>> 16, true); break;
      case 0x06: {
        this.tex0 = {
          tbp: lo & 0x3FFF, tbw: (lo >>> 14) & 0x3F, psm: (lo >>> 20) & 0x3F,
          tw: (lo >>> 26) & 15, th: ((lo >>> 30) | ((hi & 3) << 2)) & 15,
        };
        this.texPSM = this.tex0.psm;
        this.texW = 1 << Math.min(this.tex0.tw, 10);
        this.texH = 1 << Math.min(this.tex0.th, 10);
        this.texReady = true;
        const cpsm = (hi >>> 19) & 15, psm = this.tex0.psm;
        this.clut = (psm === 0x13 || psm === 0x14)
          ? { cbp: (hi >>> 5) & 0x3FFF, cpsm, csa: (hi >>> 24) & 31 } : null;
        break;
      }
      case 0x14:
        this.tex1 = { lcm: lo & 1, mxl: (lo >>> 2) & 7, mmag: (lo >>> 5) & 1, mmin: (lo >>> 6) & 7, k: (lo >>> 5) & 0xFFF };
        break;
      case 0x18: this.offsetX = lo & 0xFFFF; this.offsetY = hi & 0xFFFF; break;
      case 0x40:
        this.scissorX1 = lo & 0x7FF; this.scissorX2 = (lo >>> 16) & 0x7FF;
        this.scissorY1 = hi & 0x7FF; this.scissorY2 = (hi >>> 16) & 0x7FF; break;
      case 0x42: this.alpha = lo; break;
      case 0x47: this.test = lo >>> 0; break;
      case 0x4C: this.fbp = lo & 0x1FF; this.fbw = (lo >>> 16) & 0x3F; break;
      case 0x50: this.blt.bp = hi & 0x3FFF; this.blt.bw = (hi >>> 16) & 0x3F; this.blt.psm = (hi >>> 24) & 0x3F; break;
      case 0x51: this.blt.x = hi & 0x7FF; this.blt.y = (hi >>> 16) & 0x7FF; break;
      case 0x52: this.blt.w = lo & 0xFFF; this.blt.h = hi & 0xFFF; break;
      case 0x53: this.blt.dir = lo & 3; this.blt.active = (this.blt.dir === 0); this.blt.pxIdx = 0; this.blt.acc = 0; this.blt.nbits = 0; break;
    }
  },

  image(words) {
    const t = this.blt;
    if (!t.active) return;
    const bits = { 0: 32, 1: 24, 2: 16, 10: 16, 19: 8, 20: 4 }[t.psm] || 32;
    for (const w of words) {
      for (let k = 0; k < 32; k += 8) {
        if (bits === 4) { this.putTexel((w >>> k) & 15); this.putTexel((w >>> (k + 4)) & 15); continue; }
        t.acc = (t.acc | (((w >>> k) & 255) << t.nbits)) >>> 0;
        t.nbits += 8;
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

  vramAddr(tbp, tbw, psm, x, y) {
    const shift = psm === 2 || psm === 10 ? 1 : psm === 19 ? 2 : psm === 20 ? 3 : 0;
    const stride = Math.max(1, (tbw * 64) >> shift);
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
  rgb16(h) { return (0x80000000 | (((h >>> 10) & 31) << 19) | (((h >>> 5) & 31) << 11) | ((h & 31) << 3)) >>> 0; },

  sampleTex(u, v) {
    if (!this.texReady || !this.tex0) return 0xFF000000;
    const psm = this.texPSM, tbp = this.tex0.tbp, tbw = this.tex0.tbw;
    const mx = this.texW - 1, my = this.texH - 1;
    if (this.tex1 && this.tex1.mmag === 1) {
      const u0 = Math.floor(u), v0 = Math.floor(v);
      return this.bilinear(
        this.sampleTexRaw(tbp, tbw, psm, u0 & mx, v0 & my),
        this.sampleTexRaw(tbp, tbw, psm, (u0 + 1) & mx, v0 & my),
        this.sampleTexRaw(tbp, tbw, psm, u0 & mx, (v0 + 1) & my),
        this.sampleTexRaw(tbp, tbw, psm, (u0 + 1) & mx, (v0 + 1) & my),
        u - u0, v - v0
      );
    }
    return this.sampleTexRaw(tbp, tbw, psm, (u | 0) & mx, (v | 0) & my);
  },

  sampleTexRaw(tbp, tbw, psm, x, y) {
    const p = this.vramReadPixel(tbp, tbw, psm, x, y);
    if (psm === 0) return p >>> 0;
    if (psm === 1) return ((p & 0xFFFFFF) | 0x80000000) >>> 0;
    if (psm === 2 || psm === 10) return this.rgb16(p);
    if (psm !== 19 && psm !== 20) return 0xFF000000;
    const c = this.clut; if (!c) return 0x80808080;
    let i = p + (psm === 20 ? c.csa * 16 : 0);
    if (psm === 19) i = (i & ~0x18) | ((i & 8) << 1) | ((i & 16) >> 1);
    const cw = psm === 19 ? 16 : (c.cpsm === 0 ? 8 : 16);
    const col = this.vramReadPixel(c.cbp, 1, c.cpsm, i % cw, Math.floor(i / cw));
    return c.cpsm === 0 ? col >>> 0 : this.rgb16(col);
  },

  bilinear(c00, c10, c01, c11, fu, fv) {
    const ch = (c, s) => (c >>> s) & 0xFF;
    const w00 = (1 - fu) * (1 - fv), w10 = fu * (1 - fv), w01 = (1 - fu) * fv, w11 = fu * fv;
    const mix = (s) => (ch(c00, s) * w00 + ch(c10, s) * w10 + ch(c01, s) * w01 + ch(c11, s) * w11) | 0;
    return ((mix(24) << 24) | (mix(16) << 16) | (mix(8) << 8) | mix(0)) >>> 0;
  },

  alphaPass(al) {
    if (!(this.test & 1)) return true;
    const m = (this.test >>> 1) & 7, ref = (this.test >>> 4) & 255;
    return [false, true, al < ref, al <= ref, al === ref, al >= ref, al > ref, al !== ref][m];
  },

  pushVertex(rawX, rawY, noDraw) {
    const x = (rawX - this.offsetX) >> 4, y = (rawY - this.offsetY) >> 4;
    const q = this.queue, p = this.primType;
    let u = this.curUV[0], v = this.curUV[1];
    if (this.tme && !this.fst && this.stq) {
      const qv = this.q ? bitsToFloat(this.q) : 1;
      u = (bitsToFloat(this.stq.s) / (qv || 1)) * this.texW;
      v = (bitsToFloat(this.stq.t) / (qv || 1)) * this.texH;
    }
    q.push({ x, y, u, v, color: this.curColor.slice(0, 3) });
    if (p === 6 && q.length === 2) { if (!noDraw) this.drawSprite(q[0], q[1]); q.length = 0; }
    else if (p >= 3 && p <= 5 && q.length === 3) {
      if (!noDraw) this.drawTriangle(q[0], q[1], q[2]);
      if (p === 3) q.length = 0; else q.splice(p === 4 ? 0 : 1, 1);
    }
  },

  drawTriangle(a, b, c) { this.fillTriangle(a, b, c); this.frameReady = true; this.primCount++; },
  drawSprite(a, b) {
    const [xs, xe] = a.x < b.x ? [a.x, b.x] : [b.x, a.x];
    const [ys, ye] = a.y < b.y ? [a.y, b.y] : [b.y, a.y];
    this.fillSprite(xs, ys, xe - xs, ye - ys, a, b);
    this.frameReady = true; this.primCount++;
  },

  fillTriangle(a, b, c) {
    const { x: x1, y: y1 } = a, { x: x2, y: y2 } = b, { x: x3, y: y3 } = c;
    const area = (x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1);
    if (area === 0) return;
    const sign = area > 0 ? 1 : -1;
    const fb = this.framebuffer, W = this.width, H = this.height;
    const minX = Math.max(this.scissorX1, Math.min(x1, x2, x3) | 0);
    const maxX = Math.min(this.scissorX2, Math.max(x1, x2, x3) | 0, W - 1);
    const minY = Math.max(this.scissorY1, Math.min(y1, y2, y3) | 0);
    const maxY = Math.min(this.scissorY2, Math.max(y1, y2, y3) | 0, H - 1);
    const useTex = this.tme && this.tex0 && this.texReady, useGouraud = this.iip === 1, blend = this.abe === 1;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1)) * sign;
        const w1 = ((x3 - x2) * (y - y2) - (y3 - y2) * (x - x2)) * sign;
        const w2 = ((x1 - x3) * (y - y3) - (y1 - y3) * (x - x3)) * sign;
        if (w0 < 0 || w1 < 0 || w2 < 0) continue;
        const sum = w0 + w1 + w2 || 1, l0 = w1 / sum, l1 = w2 / sum, l2 = w0 / sum;
        let r, g, bl, al = 0x80;
        if (useTex) {
          const tx = this.sampleTex(a.u * l0 + b.u * l1 + c.u * l2, a.v * l0 + b.v * l1 + c.v * l2);
          r = tx & 255; g = (tx >>> 8) & 255; bl = (tx >>> 16) & 255; al = (tx >>> 24) & 255;
        } else if (useGouraud) {
          r = (a.color[0] * l0 + b.color[0] * l1 + c.color[0] * l2) | 0;
          g = (a.color[1] * l0 + b.color[1] * l1 + c.color[1] * l2) | 0;
          bl = (a.color[2] * l0 + b.color[2] * l1 + c.color[2] * l2) | 0;
        } else { [r, g, bl] = a.color; }
        if (!this.alphaPass(al)) continue;
        const idx = y * W + x;
        if (blend) {
          const dst = fb[idx], sa = Math.min(1, al / 128);
          r = (r * sa + (dst & 255) * (1 - sa)) | 0;
          g = (g * sa + ((dst >>> 8) & 255) * (1 - sa)) | 0;
          bl = (bl * sa + ((dst >>> 16) & 255) * (1 - sa)) | 0;
        }
        fb[idx] = (al << 24) | (bl << 16) | (g << 8) | r;
      }
    }
  },

  fillSprite(x, y, w, h, a, b) {
    const fb = this.framebuffer, W = this.width, H = this.height;
    const xs = Math.max(this.scissorX1, x | 0), ys = Math.max(this.scissorY1, y | 0);
    const xe = Math.min(this.scissorX2 + 1, (x + w) | 0, W), ye = Math.min(this.scissorY2 + 1, (y + h) | 0, H);
    const useTex = this.tme && this.tex0 && this.texReady;
    for (let yy = ys; yy < ye; yy++) {
      const row = yy * W;
      for (let xx = xs; xx < xe; xx++) {
        let r, g, bl, al = 0x80;
        if (useTex) {
          const tx = this.sampleTex(
            a.u + (b.u - a.u) * (xx - xs) / Math.max(1, xe - xs),
            a.v + (b.v - a.v) * (yy - ys) / Math.max(1, ye - ys)
          );
          r = tx & 255; g = (tx >>> 8) & 255; bl = (tx >>> 16) & 255; al = (tx >>> 24) & 255;
        } else { [r, g, bl] = a.color; }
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
    if (!this.ctx || !this.imgData) return;
    const fb = this.framebuffer, d = this.imgData.data;
    for (let i = 0, j = 0; i < fb.length; i++, j += 4) {
      const v = fb[i];
      d[j] = v & 255; d[j + 1] = (v >>> 8) & 255; d[j + 2] = (v >>> 16) & 255; d[j + 3] = 255;
    }
    this.ctx.putImageData(this.imgData, 0, 0);
  },
};

class VUUnit {
  constructor(isVU1) {
    this.isVU1 = isVU1;
    this.memSize = isVU1 ? 0x4000 : 0x1000;
    this.vf = new Float32Array(32 * 4);
    this.vfDv = new DataView(this.vf.buffer);
    this.vi = new Uint32Array(16);
    this.micro = new Uint8Array(this.memSize);
    this.microDv = new DataView(this.micro.buffer);
    this.mem = new Uint8Array(this.memSize);
    this.memDv = new DataView(this.mem.buffer);
    this.acc = [0, 0, 0, 0];
    this.log = () => {};
    this.onXGKick = null;
    this.reset();
  }
  init(isVU1, log) { this.isVU1 = isVU1; this.log = log || (() => {}); this.reset(); }
  reset() {
    this.vf.fill(0); this.vf[3] = 1; this.vi.fill(0); this.micro.fill(0); this.mem.fill(0);
    this.acc = [0, 0, 0, 0]; this.q = this.p = this.i = this.r = 0;
    this.status = this.mac = this.clip = this.rflag = this.pc = this.top = 0;
    this.running = false; this.branch = null;
  }
  memRead(addr, size) {
    addr &= (this.memSize - 1);
    return size === 4 ? this.memDv.getUint32(addr, true) : size === 2 ? this.memDv.getUint16(addr, true) : this.mem[addr];
  }
  memWrite(addr, v, size) {
    addr &= (this.memSize - 1);
    if (size === 4) this.memDv.setUint32(addr, v >>> 0, true);
    else if (size === 2) this.memDv.setUint16(addr, v & 0xFFFF, true);
    else this.mem[addr] = v & 0xFF;
  }
  mfc2(reg, word) { return this.vfDv.getUint32((reg * 4 + (word & 3)) * 4, true); }
  mtc2(reg, word, val) { if (reg) this.vfDv.setUint32((reg * 4 + (word & 3)) * 4, val >>> 0, true); }
  cfc2(reg) {
    if (reg < 16) return this.vi[reg];
    return [0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0, this.status, this.mac, this.clip, floatToBits(this.r), floatToBits(this.i), floatToBits(this.q), floatToBits(this.p)][reg] ?? (reg === 26 ? this.rflag : 0);
  }
  ctc2(reg, val) {
    if (reg < 16) { if (reg) this.vi[reg] = val & 0xFFFF; return; }
    if (reg === 16) this.status = val >>> 0; else if (reg === 17) this.mac = val >>> 0; else if (reg === 18) this.clip = val >>> 0;
    else if (reg === 19) this.r = bitsToFloat(val); else if (reg === 20) this.i = bitsToFloat(val);
    else if (reg === 21) this.q = bitsToFloat(val); else if (reg === 22) this.p = bitsToFloat(val);
    else if (reg === 26) this.rflag = val >>> 0;
  }
  loadMicro(pairs, at = 0) {
    pairs.forEach(([lo, up], i) => {
      this.microDv.setUint32((at + i) * 8, lo >>> 0, true);
      this.microDv.setUint32((at + i) * 8 + 4, up >>> 0, true);
    });
  }
  quad(q) { return (q * 16) & (this.memSize - 1); }
  setVI(r, v) { if (r) this.vi[r] = v & 0xFFFF; }
  loadQ(ft, dest, q) { for (let c = 0; c < 4; c++) if (dest & (8 >> c)) this.writeVF(ft, c, bitsToFloat(this.memRead(this.quad(q) + c * 4, 4))); }
  storeQ(fs, dest, q) { for (let c = 0; c < 4; c++) if (dest & (8 >> c)) this.memWrite(this.quad(q) + c * 4, floatToBits(this.vf[fs * 4 + c]), 4); }
  readVF(reg) { const off = reg * 4; return [this.vf[off], this.vf[off + 1], this.vf[off + 2], this.vf[off + 3]]; }
  writeVF(reg, comp, val) { if (reg) this.vf[reg * 4 + comp] = Math.fround(val); }
  execLower(ins) {
    ins >>>= 0;
    const op = ins >>> 25, dest = (ins >>> 21) & 15, it = (ins >>> 16) & 15, ft = (ins >>> 16) & 31;
    const is = (ins >>> 11) & 15, fs = (ins >>> 11) & 31, imm = (ins << 21) >> 21, imm15 = (dest << 11) | (ins & 0x7FF);
    const s = (r) => (this.vi[r] << 16) >> 16, jump = () => { this.branch = this.pc + 1 + imm; };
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
        const id = (ins >>> 6) & 15, f = ins & 63, x = ins & 0x7FF;
        if (f === 0x30) return this.setVI(id, this.vi[is] + this.vi[it]);
        if (f === 0x31) return this.setVI(id, this.vi[is] - this.vi[it]);
        if (f === 0x32) return this.setVI(it, this.vi[is] + ((ins << 21) >> 27));
        if (f === 0x34) return this.setVI(id, this.vi[is] & this.vi[it]);
        if (f === 0x35) return this.setVI(id, this.vi[is] | this.vi[it]);
        if (x === 0x33C) { if (ft) for (let c = 0; c < 4; c++) if (dest & (8 >> c)) this.vf[ft * 4 + c] = this.vf[fs * 4 + c]; return; }
        if (x === 0x37C) { this.loadQ(ft, dest, this.vi[is]); return this.setVI(is, this.vi[is] + 1); }
        if (x === 0x37D) { this.storeQ(fs, dest, this.vi[it]); return this.setVI(it, this.vi[it] + 1); }
        if (x === 0x6BC) return this.setVI(it, this.top || 0);
        if (x === 0x6FC) {
          const addr = this.quad(this.vi[is]);
          if (this.onXGKick) this.onXGKick(addr);
          return;
        }
      }
    }
    throw new Error('VU lower no implementada: 0x' + ins.toString(16));
  }
  upper(ins) {
    const dest = (ins >>> 21) & 15, ft = (ins >>> 16) & 31, fs = (ins >>> 11) & 31, fd = (ins >>> 6) & 31;
    const f = ins & 63, x = ins & 0x7FF, a = this.readVF(fs), b = this.readVF(ft);
    const put = (arr, v) => () => { for (let c = 0; c < 4; c++) if (dest & (8 >> c)) arr(c, v(c)); };
    const reg = (r) => (c, v) => this.writeVF(r, c, v), acc = (c, v) => { this.acc[c] = Math.fround(v); };
    if (x === 0x2FF) return () => {};
    if (x === 0x17C || x === 0x17D) { const k = x === 0x17D ? 16 : 1; return put((c, v) => { if (ft) new Int32Array(this.vf.buffer)[ft * 4 + c] = v; }, (c) => Math.trunc(a[c] * k)); }
    if (f >= 0x3C) {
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
  }
  run(startPC, maxSteps) {
    const total = this.micro.length / 8;
    this.pc = (startPC || 0) % total; this.branch = null;
    let steps = 0, ending = false;
    while (steps < (maxSteps || 1024)) {
      const lo = this.microDv.getUint32(this.pc * 8, true), up = this.microDv.getUint32(this.pc * 8 + 4, true);
      const target = this.branch; this.branch = null;
      const commit = this.upper(up);
      if (up >>> 31) this.i = bitsToFloat(lo); else this.execLower(lo);
      commit();
      steps++;
      this.pc = (target ?? this.pc + 1) % total;
      if (ending) break;
      ending = (up & 0x40000000) !== 0;
    }
    return this.pc;
  }
}

const VU0 = new VUUnit(false);
const VU1 = new VUUnit(true);

function bitsToFloat(v) { const b = new ArrayBuffer(4); new DataView(b).setUint32(0, v >>> 0, true); return new DataView(b).getFloat32(0, true); }
function floatToBits(v) { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, Math.fround(v), true); return new DataView(b).getUint32(0, true); }
