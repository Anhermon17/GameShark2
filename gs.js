// Rasterizer GS con texturas y UVs por vértice.
// UV es el registro 0x03 del GIF (no 0x16). RGBAQ es el 0x01.
const GS = {
  framebuffer: null,
  fbv: 0, fbw: 0, fbh: 0, fbp: 0,
  dbv: 0, dbw: 0, dbh: 0, dbp: 0,
  dispfb: 0,
  scissorX1: 0, scissorY1: 0, scissorX2: 2047, scissorY2: 2047,
  offsetX: 0, offsetY: 0,
  ctx: null, canvas: null, width: 640, height: 448,
  rgb: [[0x80,0x80,0x80],[0x80,0x80,0x80],[0x80,0x80,0x80]],
  curColor: [0x80,0x80,0x80],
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
  verbose: true,

  init(canvas, log) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.width = canvas.width; this.height = canvas.height;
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
    this.curColor = [0x80,0x80,0x80];
    this.rgb = [[0x80,0x80,0x80],[0x80,0x80,0x80],[0x80,0x80,0x80]];
    this.curUV = [0, 0];
    this.pendingUV = null;
    this.frameReady = false;
    this.pendingRegs.length = 0;
    this.tex0 = null; this.tex1 = null; this.tex2 = null; this.clut = null;
    this.tex = null; this.texW = 0; this.texH = 0; this.texReady = false;
    this.texPSM = 0; this.texTBW = 0;
    this.alpha = 0; this.test = 0; this.fba = 0; this.fogcol = 0; this.prmod = 0;
    this.iip = 0; this.tme = 0;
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
    if (this.verbose && this.log) {
      this.log('GS_DATA 0x' + (v>>>0).toString(16).padStart(8,'0') +
               ' pending=' + this.pendingRegs.length + ' primType=' + this.primType + ' q=' + this.queue.length);
    }
    if (this.pendingRegs.length > 0) {
      const reg = this.pendingRegs.shift();
      this.processGifReg(reg, v);
      return;
    }
    const nreg = v & 7;
    const regs = (v >>> 3) & 0xFFF;
    const eop = (v >>> 15) & 1;
    for (let i = 0; i < nreg; i++) {
      const reg = (regs >>> (i * 4)) & 0xF;
      this.pendingRegs.push(reg);
    }
    if (nreg === 0) {
      this.pendingRegs.length = 0;
      this.flushPacket();
    }
  },

  processGifReg(reg, v) {
    switch (reg) {
      case 0x00: {
        // PRIM
        this.rgb[0] = [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF];
        this.primType = (v >>> 27) & 7;
        this.iip = (v >>> 30) & 1;
        this.tme = (v >>> 31) & 1;
        this.queue.length = 0;
        this.vtxCount = 0;
        break;
      }
      case 0x01: {
        // RGBAQ: color + Q (usamos los 3 bytes bajos como color)
        this.curColor = [v & 0xFF, (v >>> 8) & 0xFF, (v >>> 16) & 0xFF];
        break;
      }
      case 0x02: break; // ST (coordenadas de textura alternativas)
      case 0x03: {
        // UV: U en bits 0..13, V en bits 16..29. Punto fijo con 4 bits frac.
        const u = v & 0x3FFF, vv = (v >>> 16) & 0x3FFF;
        this.curUV = [u / 16, vv / 16];
        // Si el siguiente registro pendiente es XYZ2/XYZ3, guardamos el UV
        // para que se use en el siguiente vértice.
        if (this.pendingRegs.length > 0) {
          const next = this.pendingRegs[0];
          if (next === 0x05 || next === 0x06) {
            this.pendingUV = this.curUV.slice();
          }
        }
        break;
      }
      case 0x04: {
        // XYZF2
        const x = v & 0xFFFF, y = (v >>> 16) & 0xFFFF;
        this.pushVertex((x & 0x7FF) << 4, (y & 0x7FF) << 4, this.curUV[0], this.curUV[1]);
        break;
      }
      case 0x05: {
        // XYZ2: X en bits 0-15, Y en bits 16-31
        const x = v & 0xFFFF, y = (v >>> 16) & 0xFFFF;
        this.pushVertex((x & 0x7FF) << 4, (y & 0x7FF) << 4, this.curUV[0], this.curUV[1]);
        break;
      }
      case 0x06: {
        // TEX0_1
        const tbp = v & 0x3FFF;
        const tbw = (v >>> 14) & 0x3F;
        const psm = (v >>> 20) & 0x3F;
        const tw = (v >>> 26) & 0xF;
        const th = (v >>> 30) & 0xF;
        this.tex0 = { tbp, tbw, psm, tw: 1 << tw, th: 1 << th };
        this.texW = 1 << tw; this.texH = 1 << th;
        this.texPSM = psm; this.texTBW = tbw;
        this.uploadTexture();
        break;
      }
      case 0x07: break; // TEX0_2
      case 0x08: break; // CLAMP_1
      case 0x09: break; // CLAMP_2
      case 0x0A: this.fogcol = v; break; // FOG
      case 0x0B: break; // XYZF3
      case 0x0C: {
        // XYZ3
        const x = v & 0xFFFF, y = (v >>> 16) & 0xFFFF;
        this.pushVertex(x << 4, y << 4, this.curUV[0], this.curUV[1]);
        break;
      }
      case 0x0D: break; // TEX1_1
      case 0x0E: break; // TEX1_2
      case 0x0F: break; // TEX2_1
      case 0x10: break; // TEX2_2
      case 0x11: {
        // XYOFFSET_1
        this.offsetX = v & 0xFFFF;
        this.offsetY = (v >>> 16) & 0xFFFF;
        break;
      }
      case 0x12: break; // XYOFFSET_2
      case 0x13: this.prmod = v; break; // PRMOD
      case 0x14: {
        // PRMODE
        break;
      }
      case 0x15: break; // PRMOD / PRMODE
      case 0x16: break; // PRMODE
      case 0x17: break; // PRMODE
      case 0x18: {
        // SCISSOR_1: X1 en bits 0-15, Y1 en bits 16-31
        this.scissorX1 = (v & 0x7FF) << 4;
        this.scissorY1 = ((v >>> 16) & 0x7FF) << 4;
        break;
      }
      case 0x19: break; // SCISSOR_2
      case 0x1A: {
        // SCISSOR_2
        this.scissorX2 = (v & 0x7FF) << 4;
        this.scissorY2 = ((v >>> 16) & 0x7FF) << 4;
        break;
      }
      case 0x1B: {
        // ALPHA_1
        this.alpha = v;
        break;
      }
      case 0x1C: break; // ALPHA_2
      case 0x1D: {
        // DTEST_1 (TEST)
        this.test = v;
        break;
      }
      case 0x1E: break; // DTEST_2
      case 0x1F: {
        // DTHE (FBA)
        this.fba = v;
        break;
      }
      case 0x20: break; // COLCLAMP
      case 0x21: break; // FRAME_1
      case 0x22: {
        // FRAME_2
        this.fbw = (v & 0x3F) * 64;
        this.fbh = ((v >>> 6) & 0x3FF) * 2;
        this.fbp = (v >>> 16) & 0x1FFF;
        break;
      }
      case 0x23: {
        // ZBUF_1
        break;
      }
      case 0x24: {
        // ZBUF_2
        break;
      }
      case 0x25: break; // BITBLTBUF
      case 0x26: break; // TRXPOS
      case 0x27: break; // TRXREG
      case 0x28: break; // TRXDIR
      case 0x29: this.flushPacket(); break; // EOP / REND (a veces 0x15)
      case 0x2A: break;
      case 0x30: break; // MASK
      case 0x31: break;
      case 0x32: break;
      case 0x35: break;
      case 0x36: break;
      case 0x3F: break;
      default: break;
    }
  },

  uploadTexture() {
    if (!this.tex0 || !this.texW || !this.texH) return;
    if (typeof cpu === 'undefined') return;
    const { tbp, tw, th, psm, tbw } = this.tex0;
    const base = (tbp & 0x3FFF) * 256;
    if (!this.tex || this.tex.length !== tw * th) this.tex = new Uint16Array(tw * th);
    const W = tw, H = th;
    const ram = cpu.ram;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        let rgba = 0xFFFFFFFF;
        if (psm === 0) {
          const off = base + ((y * tbw + x) * 4);
          if (off + 4 > ram.length) continue;
          const r = ram[off], g = ram[off + 1], b = ram[off + 2], a = ram[off + 3];
          rgba = ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
        } else if (psm === 2) {
          const off = base + ((y * tbw + x) * 2);
          if (off + 2 > ram.length) continue;
          const v = ram[off] | (ram[off + 1] << 8);
          const r = (v & 0x1F) << 3, g = ((v >>> 5) & 0x1F) << 3, b = ((v >>> 10) & 0x1F) << 3;
          const a = (v >>> 15) ? 0xFF : 0;
          rgba = ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
        } else if (psm === 0x13) {
          const off = base + (y * tbw + x);
          if (off >= ram.length) continue;
          const idx = ram[off];
          const clutBase = ((this.clut || 0) & 0x3FFF) * 64;
          const cOff = clutBase + idx * 4;
          if (cOff + 4 > ram.length) continue;
          const r = ram[cOff], g = ram[cOff + 1], b = ram[cOff + 2], a = ram[cOff + 3];
          rgba = ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
        } else if (psm === 0x14) {
          const off = base + ((y * tbw + x) >> 1);
          if (off >= ram.length) continue;
          const byte = ram[off];
          const idx = (x & 1) ? (byte >>> 4) : (byte & 0xF);
          const clutBase = ((this.clut || 0) & 0x3FFF) * 64;
          const cOff = clutBase + idx * 4;
          if (cOff + 4 > ram.length) continue;
          const r = ram[cOff], g = ram[cOff + 1], b = ram[cOff + 2], a = ram[cOff + 3];
          rgba = ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
        }
        const rr = (rgba & 0xFF) >> 3;
        const gg = ((rgba >>> 8) & 0xFF) >> 3;
        const bb = ((rgba >>> 16) & 0xFF) >> 3;
        this.tex[y * W + x] = (bb << 10) | (gg << 5) | rr;
      }
    }
    this.texReady = true;
    if (this.verbose && this.log) this.log('uploadTexture: ' + W + 'x' + H + ' psm=' + psm);
  },

  sampleTex(u, v) {
    if (!this.tex || !this.texW || !this.texH) return 0xFFFFFFFF;
    const W = this.texW, H = this.texH;
    const x = ((Math.floor(u) % W) + W) % W;
    const y = ((Math.floor(v) % H) + H) % H;
    const rgba16 = this.tex[y * W + x];
    const r = (rgba16 & 0x1F) << 3, g = ((rgba16 >>> 5) & 0x1F) << 3, b = ((rgba16 >>> 10) & 0x1F) << 3;
    return ((0xFF << 24) | (b << 16) | (g << 8) | r) >>> 0;
  },

  pushVertex(x, y, u, v) {
    let uu = u, vv = v;
    if (this.pendingUV) {
      uu = this.pendingUV[0];
      vv = this.pendingUV[1];
      this.pendingUV = null;
    }
    this.queue.push({ x, y, u: uu, v: vv, color: this.curColor.slice() });
    this.vtxCount++;
    if (this.primType === 2 && this.queue.length >= 3) {
      const [a, b, c] = this.queue.splice(0, 3);
      this.drawTriangle(a, b, c);
    } else if (this.primType === 3 && this.queue.length >= 3) {
      const [a, b, c] = this.queue.splice(0, 3);
      this.drawTriangle(a, b, c);
      this.queue.unshift(b, c);
    } else if (this.primType === 4 && this.queue.length >= 3) {
      const [a, b, c] = this.queue.splice(0, 3);
      this.drawTriangle(a, b, c);
      this.queue.unshift(a, c);
    } else if (this.primType === 0 && this.queue.length >= 2) {
      const [a, b] = this.queue.splice(0, 2);
      this.drawSprite(a, b);
    }
  },

  drawTriangle(a, b, c) {
    this.fillTriangle(a, b, c);
    this.frameReady = true;
  },

  drawSprite(a, b) {
    const x1 = a.x >>> 4, y1 = a.y >>> 4, x2 = b.x >>> 4, y2 = b.y >>> 4;
    const [xs, xe] = x1 < x2 ? [x1, x2] : [x2, x1];
    const [ys, ye] = y1 < y2 ? [y1, y2] : [y2, y1];
    this.fillSprite(xs, ys, xe - xs, ye - ys, a, b);
    this.frameReady = true;
  },

  flushPacket() {
    this.queue.length = 0;
    this.vtxCount = 0;
  },

  fillTriangle(a, b, c) {
    const x1 = a.x >>> 4, y1 = a.y >>> 4;
    const x2 = b.x >>> 4, y2 = b.y >>> 4;
    const x3 = c.x >>> 4, y3 = c.y >>> 4;
    const useTex = this.tme && this.tex0 && this.texReady;
    const useGouraud = this.iip === 1;
    if (this.verbose && this.log) {
      this.log('fillTri (' + x1 + ',' + y1 + ') (' + x2 + ',' + y2 + ') (' + x3 + ',' + y3 +
               ') color=' + JSON.stringify(a.color) + ' tex=' + useTex + ' gouraud=' + useGouraud +
               ' uv=' + JSON.stringify([a.u, a.v]) + ' ' + JSON.stringify([b.u, b.v]) + ' ' + JSON.stringify([c.u, c.v]));
    }
    const fb = this.framebuffer, W = this.width, H = this.height;
    const minX = Math.max(0, Math.min(x1, x2, x3) | 0);
    const maxX = Math.min(W - 1, Math.max(x1, x2, x3) | 0);
    const minY = Math.max(0, Math.min(y1, y2, y3) | 0);
    const maxY = Math.min(H - 1, Math.max(y1, y2, y3) | 0);
    const area = (x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1);
    if (area === 0) { if (this.log) this.log('  área=0, no se dibuja'); return; }
    const sign = area > 0 ? 1 : -1;
    const colA = a.color, colB = b.color, colC = c.color;
    let drawn = 0;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1)) * sign;
        const w1 = ((x3 - x2) * (y - y2) - (y3 - y2) * (x - x2)) * sign;
        const w2 = ((x1 - x3) * (y - y3) - (y1 - y3) * (x - x3)) * sign;
        if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
          const sum = w0 + w1 + w2;
          const l0 = w1 / sum, l1 = w2 / sum, l2 = w0 / sum;
          let r, g, bl;
          if (useTex) {
            const u = a.u * l0 + b.u * l1 + c.u * l2;
            const v = a.v * l0 + b.v * l1 + c.v * l2;
            const tx = this.sampleTex(u, v);
            r = tx & 0xFF; g = (tx >>> 8) & 0xFF; bl = (tx >>> 16) & 0xFF;
          } else if (useGouraud) {
            r = (colA[0] * l0 + colB[0] * l1 + colC[0] * l2) | 0;
            g = (colA[1] * l0 + colB[1] * l1 + colC[1] * l2) | 0;
            bl = (colA[2] * l0 + colB[2] * l1 + colC[2] * l2) | 0;
          } else {
            r = colA[0]; g = colA[1]; bl = colA[2];
          }
          fb[y * W + x] = (0xFF << 24) | (bl << 16) | (g << 8) | r;
          drawn++;
        }
      }
    }
    if (this.verbose && this.log) this.log('  píxeles dibujados: ' + drawn);
  },

  fillSprite(x, y, w, h, a, b) {
    const fb = this.framebuffer, W = this.width, H = this.height;
    const xs = Math.max(0, x | 0), ys = Math.max(0, y | 0);
    const xe = Math.min(W, (x + w) | 0), ye = Math.min(H, (y + h) | 0);
    const useTex = this.tme && this.tex0 && this.texReady;
    const col = a.color;
    for (let yy = ys; yy < ye; yy++) {
      const row = yy * W;
      for (let xx = xs; xx < xe; xx++) {
        let r, g, bl;
        if (useTex) {
          const u = a.u + (b.u - a.u) * (xx - xs) / Math.max(1, xe - xs);
          const v = a.v + (b.v - a.v) * (yy - ys) / Math.max(1, ye - ys);
          const tx = this.sampleTex(u, v);
          r = tx & 0xFF; g = (tx >>> 8) & 0xFF; bl = (tx >>> 16) & 0xFF;
        } else {
          r = col[0]; g = col[1]; bl = col[2];
        }
        fb[row + xx] = (0xFF << 24) | (bl << 16) | (g << 8) | r;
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
