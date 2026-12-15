// Rasterizer GS mínimo: implementa PRIM, SPRITE, EOP y triangulos con color plano.
// Referencias: PS2Tek (GS User's Manual), PCSX2 GS.cpp (simplificado).
const GS = {
  // Estado del GS
  framebuffer: null,          // Uint32Array RGBA (0xAABBGGRR)
  fbv: 0, fbw: 0, fbh: 0, fbp: 0,      // frame buffer
  dbv: 0, dbw: 0, dbh: 0, dbp: 0,      // draw buffer
  dispfb: 0,                           // display buffer
  scissorX1: 0, scissorY1: 0, scissorX2: 0, scissorY2: 0,
  offsetX: 0, offsetY: 0,
  fba: 0,                              // frame buffer alpha
  ctx: null,                           // CanvasRenderingContext2D
  canvas: null,
  width: 640, height: 448,
  // Registros de color de "contexto" (los 3 que se usan en las primitivas)
  rgb: [[0x80,0x80,0x80], [0x80,0x80,0x80], [0x80,0x80,0x80]],
  curColor: [0x80,0x80,0x80],
  primType: 0, primCount: 0,
  queue: [],                           // vértices acumulados
  vtxCount: 0,
  frameReady: false,
  log: null,

  init(canvas, log) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.width = canvas.width;
    this.height = canvas.height;
    this.framebuffer = new Uint32Array(this.width * this.height);
    // Color inicial: negro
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
    this.rgb = [[0x80,0x80,0x80],[0x80,0x80,0x80],[0x80,0x80,0x80]];
    this.frameReady = false;
  },

  // Registros privilegiados (acceso desde 0x12000000+)
  writePriv(off, v) {
    switch (off) {
      case 0x00: this.pmode = v; break;                             // PMODE
      case 0x10: this.smode1 = v; break;
      case 0x20: this.smode2 = v; break;
      case 0x30: this.srfsm = v; break;
      case 0x40: this.csr = v; break;
      case 0x60: this.siglbl = v; break;                            // SIGLBLID
      case 0x70: this.dispfb1 = v; this.dispfb = v & 0x1F; break;   // DISPFB1
      case 0x80: this.display1 = v; break;                          // DISPLAY1
      case 0x90: this.dispfb2 = v; break;                           // DISPFB2
      case 0xA0: this.display2 = v; break;
      case 0xE0: this.bgcolor = v; break;                           // BGCOLOR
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

  // Registros de la cola de comandos (GIF)
  writeGif(off, v) {
    switch (off) {
      case 0x00: // GIF_STAT (read-only)
        break;
      case 0x10: this.gifTag0 = v; break;
      case 0x20: this.gifTag1 = v; break;
      case 0x30: this.gifCnt = v; break;
      case 0x40: this.gifP3Cnt = v; break;
      case 0x50: this.gifP3Tag = v; break;
      case 0x60: { // GIF_DATA: procesamos un registro de datos
        this.processGifData(v);
        break;
      }
      case 0x70: break;
    }
  },

  // La cola de datos del GIF es un stream de palabras que forman paquetes.
  // Aquí hacemos una simplificación: cada palabra es un "REG" o "DATA" según
  // el nibble bajo (formato A+D de PS2).
  processGifData(v) {
    // En el formato real, la palabra REG se identifica por NREG en bits 0-2.
    // Los juegos reales emiten paquetes A+D, A+L, etc. Implementamos el caso A+D
    // (el más común en homebrew): bits 0-2 = NREG, bits 3-14 = REGS, bit 15 = EOP.
    const nreg = v & 7;
    if (nreg > 0) {
      // Es una palabra REG: extraemos los NREG registros
      const regs = (v >>> 3) & 0xFFF;
      const eop = (v >>> 15) & 1;
      for (let i = 0; i < nreg; i++) {
        const reg = (regs >>> (i * 4)) & 0xF;
        this.currentReg = reg;
        this.pendingRegs = (this.pendingRegs || []).concat(reg);
      }
      if (eop) {
        // Procesamos el paquete: los datos venían antes
        this.flushPacket();
      }
    } else {
      // Es DATA
      this.processGifReg(this.currentReg, v);
    }
  },

  processGifReg(reg, v) {
    switch (reg) {
      case 0x00: this.rgb[0] = [(v >> 0) & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF]; break; // PRIM
      case 0x01: this.rgb[1] = [(v >> 0) & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF]; break; // PRIM
      case 0x02: this.rgb[2] = [(v >> 0) & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF]; break; // PRIM
      case 0x03: this.curColor = [(v >> 0) & 0xFF, (v >> 8) & 0xFF, (v >> 16) & 0xFF]; break; // COLOR
      case 0x04: break; // FOG
      case 0x05: { // XYZ2 (16-bit packed)
        const x = (v >> 0) & 0xFFFF;
        const y = (v >> 16) & 0xFFFF;
        this.pushVertex((x & 0x7FF) << 4, (y & 0x7FF) << 4);
        break;
      }
      case 0x06: { // XYZ3 (32-bit)
        const x = v & 0xFFFF;
        const y = (v >>> 16) & 0xFFFF;
        this.pushVertex(x << 4, y << 4);
        break;
      }
      case 0x07: { // TEX0
        const tbp = v & 0x3FFF;
        const tbw = (v >>> 14) & 0x3F;
        const psm = (v >>> 20) & 0x3F;
        this.tex0 = { tbp, tbw, psm };
        break;
      }
      case 0x08: break; // TEX1
      case 0x09: break; // TEX2
      case 0x0A: break; // TEXCLUT
      case 0x0B: break; // XYOFFSET
      case 0x0C: break; // PRMOD
      case 0x0D: { // SCISSOR
        this.scissorX1 = (v & 0x7FF) << 4;
        this.scissorY1 = ((v >>> 16) & 0x7FF) << 4;
        break;
      }
      case 0x0E: { // SCISSOR2
        this.scissorX2 = (v & 0x7FF) << 4;
        this.scissorY2 = ((v >>> 16) & 0x7FF) << 4;
        break;
      }
      case 0x0F: break; // ALPHA
      case 0x10: break; // TEST
      case 0x11: break; // FBA
      case 0x12: break; // FRAME (FBW)
      case 0x13: this.fbv = v; break; // FRAME1 (FBV)
      case 0x14: { // FRAME2
        this.fbw = (v & 0x3F) * 64;
        this.fbp = (v >>> 16) & 0x1FFF;
        break;
      }
      case 0x15: this.drawRect(); break;  // EOP / REND
      case 0x18: break; // MASK
      default: break;
    }
  },

  pushVertex(x, y) {
    this.queue.push({ x, y, color: this.curColor.slice() });
    this.vtxCount++;
    // Convertimos según el primType:
    // 0=Sprite, 1=Sprite2, 2=Tri, 3=TriStrip, 4=TriFan, 5=Line, 6=LineStrip
    if (this.primType === 2 && this.queue.length >= 3) {
      const [a, b, c] = this.queue.splice(0, 3);
      this.drawTriangle(a, b, c);
    } else if (this.primType === 3 && this.queue.length >= 3) {
      // TriStrip: añade un triángulo y deja el último par
      const [a, b, c] = this.queue.splice(0, 3);
      this.drawTriangle(a, b, c);
      this.queue.unshift(b, c);
    } else if (this.primType === 4 && this.queue.length >= 3) {
      const [a, b, c] = this.queue.splice(0, 3);
      this.drawTriangle(a, b, c);
      this.queue.unshift(a, c);
    } else if (this.primType === 0 && this.queue.length >= 2) {
      // Sprite: 2 vértices (top-left y bottom-right)
      const [a, b] = this.queue.splice(0, 2);
      this.drawSprite(a, b);
    }
  },

  drawTriangle(a, b, c) {
    // Color plano: usamos el color del primer vértice (simplificación).
    const col = a.color;
    this.fillTriangle(a, b, c, col);
    this.frameReady = true;
  },

  drawSprite(a, b) {
    const col = a.color;
    const x1 = a.x, y1 = a.y, x2 = b.x, y2 = b.y;
    const [xs, xe] = x1 < x2 ? [x1, x2] : [x2, x1];
    const [ys, ye] = y1 < y2 ? [y1, y2] : [y2, y1];
    this.fillRect(xs, ys, xe - xs, ye - ys, col);
    this.frameReady = true;
  },

  drawRect() {
    // EOP: flush
    this.flushPacket();
  },

  flushPacket() {
    this.queue.length = 0;
    this.vtxCount = 0;
  },

  fillTriangle(a, b, c, col) {
    const x1 = a.x >>> 4, y1 = a.y >>> 4;
    const x2 = b.x >>> 4, y2 = b.y >>> 4;
    const x3 = c.x >>> 4, y3 = c.y >>> 4;
    const fb = this.framebuffer, W = this.width, H = this.height;
    const minX = Math.max(0, Math.min(x1, x2, x3) | 0);
    const maxX = Math.min(W - 1, Math.max(x1, x2, x3) | 0);
    const minY = Math.max(0, Math.min(y1, y2, y3) | 0);
    const maxY = Math.min(H - 1, Math.max(y1, y2, y3) | 0);
    const r = col[0], g = col[1], bl = col[2];
    const rgba = (0xFF << 24) | (bl << 16) | (g << 8) | r;
    const area = (x2 - x1) * (y3 - y1) - (x3 - x1) * (y2 - y1);
    if (area === 0) return;
    const sign = area > 0 ? 1 : -1;
    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((x2 - x1) * (y - y1) - (y2 - y1) * (x - x1)) * sign;
        const w1 = ((x3 - x2) * (y - y2) - (y3 - y2) * (x - x2)) * sign;
        const w2 = ((x1 - x3) * (y - y3) - (y1 - y3) * (x - x3)) * sign;
        if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
          fb[y * W + x] = rgba;
        }
      }
    }
  },

  fillRect(x, y, w, h, col) {
    const fb = this.framebuffer, W = this.width, H = this.height;
    const xs = Math.max(0, x | 0), ys = Math.max(0, y | 0);
    const xe = Math.min(W, (x + w) | 0), ye = Math.min(H, (y + h) | 0);
    const r = col[0], g = col[1], bl = col[2];
    const rgba = (0xFF << 24) | (bl << 16) | (g << 8) | r;
    for (let yy = ys; yy < ye; yy++) {
      const row = yy * W;
      for (let xx = xs; xx < xe; xx++) fb[row + xx] = rgba;
    }
  },

  // Vuelca el framebuffer al canvas
  present() {
    if (!this.ctx) return;
    const img = this.ctx.createImageData(this.width, this.height);
    const d = img.data;
    const fb = this.framebuffer;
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
