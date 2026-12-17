// Rasterizer GS v12.1 — CLUT PSM4/PSM8, scissor, alpha test, XYOFFSET fixed point
const GS = {
  framebuffer: null,
  fbv: 0, fbw: 0, fbh: 0, fbp: 0,
  dbv: 0, dbw: 0, dbh: 0, dbp: 0,
  dispfb: 0,
  scissorX1: 0, scissorY1: 0, scissorX2: 2047, scissorY2: 2047,
  offsetX: 0, offsetY: 0,
  ctx: null, canvas: null, width: 640, height: 448,
  rgb: [[0x80, 0x80, 0x80], [0x80, 0x80, 0x80], [0x80, 0x80, 0x80]],
  curColor: [0x80, 0x80, 0x80],
  curUV: [0, 0],
  pendingUV: null,
  primType: 0, primCount: 0,
  queue: [], vtxCount: 0,
  frameReady: false, log: null,
  pendingRegs: [],
  tex0: null, tex1: null, tex2: null, clut: null,
  tex: null, texW: 0, texH: 0, texReady: false,
  texPSM: 0, texTBW: 0,
  alpha: 0, test: 0, fba: 0, fogcol: 0, prmod: 0,
  iip: 0, tme: 0,
  verbose: false,

  init(canvas, log) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.width = canvas.width;
    this.height = canvas.height;
    this.framebuffer = new Uint32Array(this.width * this.height);
    this.framebuffer.fill(0xFF000000);
    this.log = log || (() => {});
    this.resetState();
  },

  resetState() {
    this.fbv = 0; this.fbw = 0; this.fbh = 0; this.fbp = 0;
    this.dbv = 0; this.dbw = 0; this.dbh = 0; this.dbp = 0;
    this.dispfb = 0;
    this.scissorX1 = 0; this.scissorY1 = 0; this.scissorX2 = 2047; this.scissorY2 = 2047;
    this.offsetX = 0; this.offsetY = 0;
    this.primType = 0; this.primCount = 0; this.vtxCount = 0;
    this.queue.length = 0;
    this.curColor = [0x80, 0x80, 0x80];
    this.rgb = [[0x80, 0x80, 0x80], [0x80, 0x80, 0x80], [0x80, 0x80, 0x80]];
    this.curUV = [0, 0];
    this.pendingUV = null;
    this.frameReady = false;
    this.qw = []; this.gif = null; this.gifDone = true;
    (this.vram ||= new Uint32Array(1 << 20)).fill(0);
    this.tex0 = null; this.tex1 = null; this.tex2 = null; this.clut = null;
    this.tex = null; this.texW = 0; this.texH = 0; this.texReady = false;
    this.texPSM = 0; this.texTBW = 0;
    this.alpha = 0; this.test = 0; this.fba = 0; this.fogcol = 0; this.prmod = 0;
    this.iip = 0; this.tme = 0;
    this.blt = null; this.px = 0; this.rw = 0; this.rh = 0; this.dx = 0; this.dy = 0;
    this.imr = 0; this.csr = 0;
  },

  writePriv(off, v) {
    switch (off) {
      case 0x00: this.pmode = v; break;
      case 0x10: this.smode1 = v; break;
      case 0x20: this.smode2 = v; break;
      case 0x30: this.srfsm = v; break;
      case 0x40: this.csr = v; break;
      case 0x60: this.siglbl = v; break;
      case 0x70: this.dispfb1 = v; this.dispfb = v & 0x1F; break;
      case 0x80: this.display1 = v; break;
      case 0x90: this.dispfb2 = v; break;
      case 0xA0: this.display2 = v; break;
      case 0xE0: this.bgcolor = v; break;
      case 0x100: this.imr = v; break;
      case 0x110: this.busdir = v; break;
    }
  },

  readPriv(off) {
    switch (off) {
      case 0x40: return this.csr || 0;
      case 0x100: return this.imr || 0;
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
      else if (r === 1) this.reg(1, (a & 255) | ((b & 255) << 8) | ((c & 255) << 16) | ((d & 255) << 24), 0);
      else if (r === 3) this.reg(3, (a & 0x3FFF) | ((b & 0x3FFF) << 16), 0);
      else if (r === 4 || r === 5) { if (!(d & 0x8000)) this.reg(5, (a & 0xFFFF) | ((b & 0xFFFF) << 16), 0); }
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
        this.queue.length = 0;
        break;
      case 0x01: this.curColor = [lo & 255, (lo >>> 8) & 255, (lo >>> 16) & 255]; break;
      case 0x03: this.curUV = [(lo & 0x3FFF) / 16, ((lo >>> 16) & 0x3FFF) / 16]; break;
      case 0x04: case 0x05:
        this.pushVertex((lo & 0xFFFF), (lo >>> 16));
        break;
      case 0x06: {
        this.tex0 = {
          tbp: lo & 0x3FFF, tbw: (lo >>> 14) & 0x3F,
          psm: (lo >>> 20) & 0x3F,
          tw: (lo >>> 26) & 15, th: (lo >>> 30) & 15,
        };
        this.texPSM = this.tex0.psm;
        this.texW = 1 << this.tex0.tw;
        this.texH = 1 << this.tex0.th;
        this.texReady = true;
        break;
      }
      case 0x07: {
        this.tex1 = {
          lcm: lo & 1, mxl: (lo >>> 2) & 7, mmag: (lo >>> 5) & 1,
          mmin: (lo >>> 6) & 7, k: (lo >>> 5) & 0xFFF,
        };
        break;
      }
      case 0x08: {
        this.clut = {
          cbp: (hi & 0x3F) << 6,
          cpsm: (hi >>> 18) & 0x3F,
          csa: (hi >>> 24) & 0x1F,
          csv: (hi >>> 30) & 1,
        };
        break;
      }
      case 0x18: this.offsetX = lo & 0xFFFF; this.offsetY = hi & 0xFFFF; break;
      case 0x50: this.blt = { bp: hi & 0x3FFF, bw: (hi >>> 16) & 0x3F, psm: (hi >>> 24) & 0x3F }; break;
      case 0x51: this.dx = hi & 0x7FF; this.dy = (hi >>> 16) & 0x7FF; break;
      case 0x52: this.rw = lo & 0xFFF; this.rh = hi & 0xFFF; break;
      case 0x53: this.px = (lo & 3) === 0 ? 0 : -1; break;
    }
  },

  image(words) {
    const t = this.blt;
    if (!t || t.psm !== 0 || this.px < 0) return;
    for (const w of words) {
      if (this.px >= this.rw * this.rh) return;
      const x = this.dx + this.px % this.rw, y = this.dy + (this.px / this.rw | 0);
      this.vram[(t.bp * 64 + y * t.bw * 64 + x) & 0xFFFFF] = w;
      this.px++;
    }
  },

  // [A] sampleTex con soporte CLUT PSM4/PSM8 y PSMCT16
  sampleTex(u, v) {
    const x = Math.floor(u) & (this.texW - 1);
    const y = Math.floor(v) & (this.texH - 1);
    const tbp = this.tex0.tbp, tbw = this.tex0.tbw;
    const psm = this.texPSM;

    if (psm === 0) { // PSMCT32
      const raw = this.vram[(tbp * 64 + y * tbw * 64 + x) & 0xFFFFF];
      return (raw | 0xFF000000) >>> 0;
    }
    if (psm === 1) { // PSMCT16
      const addr = (tbp * 64 + y * tbw * 64 + x) & 0xFFFFF;
      const w = this.vram[addr >> 1];
      const h = (addr & 1) ? (w >>> 16) : (w & 0xFFFF);
      const r = (h & 0x1F) << 3;
      const g = ((h >>> 5) & 0x1F) << 3;
      const b = ((h >>> 10) & 0x1F) << 3;
      return (0xFF000000 | (b << 16) | (g << 8) | r) >>> 0;
    }
    if (psm === 2 || psm === 19) { // PSMT8 / PSMT8H
      const addr = (tbp * 64 + y * tbw * 64 + (x >> 2)) & 0xFFFFF;
      const w = this.vram[addr];
      const byte = (w >>> ((x & 3) * 8)) & 0xFF;
      if (this.clut) {
        const caddr = (this.clut.cbp * 64 + byte) & 0xFFFFF;
        return ((this.vram[caddr] | 0xFF000000) >>> 0);
      }
      return (0xFF000000 | (byte << 16) | (byte << 8) | byte) >>> 0;
    }
    if (psm === 3 || psm === 20) { // PSMT4 / PSMT4HL
      const addr = (tbp * 64 + y * tbw * 64 + (x >> 3)) & 0xFFFFF;
      const w = this.vram[addr];
      const nib = (w >>> ((x & 7) * 4)) & 0xF;
      if (this.clut) {
        const caddr = (this.clut.cbp * 64 + nib) & 0xFFFFF;
        return ((this.vram[caddr] | 0xFF000000) >>> 0);
      }
      const g = nib * 17;
      return (0xFF000000 | (g << 16) | (g << 8) | g) >>> 0;
    }
    // Fallback
    return this.vram[(tbp * 64 + y * tbw * 64 + x) & 0xFFFFF] | 0xFF000000;
  },

  // [A] pushVertex con offset en fixed point 12.4
  pushVertex(rawX, rawY) {
    const x = (rawX - this.offsetX) >> 4;
    const y = (rawY - this.offsetY) >> 4;
    const q = this.queue, p = this.primType;
    q.push({ x, y, u: this.curUV[0], v: this.curUV[1], color: this.curColor });
    if (p === 6 && q.length === 2) { this.drawSprite(q[0], q[1]); q.length = 0; }
    else if (p >= 3 && p <= 5 && q.length === 3) {
      this.drawTriangle(q[0], q[1], q[2]);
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

  flushPacket() {
    this.queue.length = 0;
    this.vtxCount = 0;
  },

  // [A] fillTriangle con scissor + alpha test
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
    if (area === 0) { if (this.log) this.log('  área=0, no se dibuja'); return; }
    const sign = area > 0 ? 1 : -1;
    const colA = a.color, colB = b.color, colC = c.color;
    const doTest = (this.test & 1) !== 0;
    let drawn = 0;
    let redsDrawn = 0, whitesDrawn = 0;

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
            if (r > 200 && g < 50 && bl < 50) redsDrawn++;
            else if (r > 200 && g > 200 && bl > 200) whitesDrawn++;
          } else if (useGouraud) {
            r = (colA[0] * l0 + colB[0] * l1 + colC[0] * l2) | 0;
            g = (colA[1] * l0 + colB[1] * l1 + colC[1] * l2) | 0;
            bl = (colA[2] * l0 + colB[2] * l1 + colC[2] * l2) | 0;
          } else {
            r = colA[0]; g = colA[1]; bl = colA[2];
          }
          if (doTest && al < 0x20) continue;
          fb[y * W + x] = (al << 24) | (bl << 16) | (g << 8) | r;
          drawn++;
        }
      }
    }
    if (this.verbose && this.log) {
      this.log('  píxeles dibujados: ' + drawn +
        (useTex ? ' (' + redsDrawn + ' rojos, ' + whitesDrawn + ' blancos)' : ''));
    }
  },

  fillSprite(x, y, w, h, a, b) {
    const fb = this.framebuffer, W = this.width, H = this.height;
    const xs = Math.max(this.scissorX1, x | 0);
    const ys = Math.max(this.scissorY1, y | 0);
    const xe = Math.min(this.scissorX2, (x + w) | 0, W);
    const ye = Math.min(this.scissorY2, (y + h) | 0, H);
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
        fb[row + xx] = (al << 24) | (bl << 16) | (g << 8) | r;
      }
    }
  },

  present() {
    if (!this.ctx) return;
    const fb = this.framebuffer;
    if (this.verbose && this.log) {
      let found = null;
      for (let y = 0; y < this.height && !found; y++) {
        for (let x = 0; x < this.width; x++) {
          const v = fb[y * this.width + x];
          if (v !== 0xFF000000) { found = { x, y, v }; break; }
        }
      }
      if (found) {
        this.log('present() pixel no negro en (' + found.x + ',' + found.y + ') = 0x' + found.v.toString(16));
      } else {
        this.log('present() framebuffer TODO NEGRO');
      }
    }
    const img = this.ctx.createImageData(this.width, this.height);
    const d = img.data;
    for (let i = 0, j = 0; i < fb.length; i++, j += 4) {
      const v = fb[i];
      d[j + 0] = v & 0xFF;
      d[j + 1] = (v >>> 8) & 0xFF;
      d[j + 2] = (v >>> 16) & 0xFF;
      d[j + 3] = (v >>> 24) & 0xFF;
    }
    this.ctx.putImageData(img, 0, 0);
  },
};
