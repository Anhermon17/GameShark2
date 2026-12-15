// Subsistemas de hardware de PS2: GS (Gouraud + texturas en Canvas), GIF, DMAC, INTC, Timers y PAD.
class PS2Hardware {
  constructor(cpu, canvas, log) {
    this.cpu = cpu;
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.log = log;

    // Estado GS
    this.gsPriv = new Map();
    this.gsRegs = new Map();
    this.prim = 0;
    this.gouraud = false;
    this.rgba = { r: 255, g: 255, b: 255, a: 255 };
    this.vtxQueue = [];
    this.fbOffset = { x: 0, y: 0 };

    // Estado de transferencia de textura (BITBLTBUF / TRXPOS / TRXREG / TRXDIR)
    this.texTransfer = {
      srcWidth: 1, srcPsm: 0,
      dstWidth: 1, dstPsm: 0,
      dstX: 0, dstY: 0, width: 0, height: 0,
      active: false, pxIdx: 0,
    };

    // Estado INTC & Timers
    this.intcStat = 0;
    this.intcMask = 0;
    this.timers = [
      { count: 0, mode: 0, comp: 0, hold: 0 },
      { count: 0, mode: 0, comp: 0, hold: 0 },
      { count: 0, mode: 0, comp: 0, hold: 0 },
      { count: 0, mode: 0, comp: 0, hold: 0 },
    ];

    // Estado DMAC, GIF y PAD (táctil + teclado + Gamepad API)
    this.dmac = new Map();
    this._gifBuf = null;
    this.gifState = null;
    this.touchButtons = new Set();
    this.keysDown = new Set();
    this.lastKeyLabel = '';
    this._onInputChange = null;
    this._bindKeyboard();
    this.clearScreen('#050814');
  }

  _bindKeyboard() {
    if (typeof window === 'undefined' || this._kbBound) return;
    this._kbBound = true;

    window.addEventListener('keydown', (e) => {
      if (e.code) this.keysDown.add(e.code);
      if (e.key) this.keysDown.add(e.key.toLowerCase());
      this.lastKeyLabel = e.key || e.code || '';
      if (this._onInputChange) this._onInputChange();
    });

    window.addEventListener('keyup', (e) => {
      if (e.code) this.keysDown.delete(e.code);
      if (e.key) this.keysDown.delete(e.key.toLowerCase());
      if (this._onInputChange) this._onInputChange();
    });

    window.addEventListener('blur', () => {
      this.keysDown.clear();
      if (this._onInputChange) this._onInputChange();
    });
  }

  // Máscara de 16 bits activa en bajo (0 = pulsado, 1 = suelto)
  getPadButtonsMask() {
    let pressed = 0;

    const t = this.touchButtons;
    if (t.has('UP')) pressed |= (1 << 4);
    if (t.has('RIGHT')) pressed |= (1 << 5);
    if (t.has('DOWN')) pressed |= (1 << 6);
    if (t.has('LEFT')) pressed |= (1 << 7);
    if (t.has('CROSS')) pressed |= (1 << 14);
    if (t.has('CIRCLE')) pressed |= (1 << 13);
    if (t.has('SQUARE')) pressed |= (1 << 15);
    if (t.has('TRIANGLE')) pressed |= (1 << 12);
    if (t.has('SELECT')) pressed |= (1 << 0);
    if (t.has('START')) pressed |= (1 << 3);

    const k = this.keysDown;
    if (k.has('ArrowUp') || k.has('KeyW') || k.has('arrowup') || k.has('w')) pressed |= (1 << 4);
    if (k.has('ArrowRight') || k.has('KeyD') || k.has('arrowright') || k.has('d')) pressed |= (1 << 5);
    if (k.has('ArrowDown') || k.has('KeyS') || k.has('arrowdown') || k.has('s')) pressed |= (1 << 6);
    if (k.has('ArrowLeft') || k.has('KeyA') || k.has('arrowleft') || k.has('a')) pressed |= (1 << 7);
    if (k.has('KeyX') || k.has('Space') || k.has('x') || k.has(' ')) pressed |= (1 << 14);
    if (k.has('KeyZ') || k.has('Enter') || k.has('z') || k.has('enter')) pressed |= (1 << 13);
    if (k.has('KeyC') || k.has('c')) pressed |= (1 << 15);
    if (k.has('KeyV') || k.has('v')) pressed |= (1 << 12);
    if (k.has('ShiftLeft') || k.has('ShiftRight') || k.has('shift')) pressed |= (1 << 0);
    if (k.has('Escape') || k.has('KeyP') || k.has('escape') || k.has('p')) pressed |= (1 << 3);

    if (typeof navigator !== 'undefined' && navigator.getGamepads) {
      const pads = navigator.getGamepads();
      const gp = pads && (pads[0] || pads[1] || pads[2] || pads[3]);
      if (gp) {
        if (gp.axes[1] < -0.5 || gp.buttons[12]?.pressed) pressed |= (1 << 4);
        if (gp.axes[0] > 0.5  || gp.buttons[15]?.pressed) pressed |= (1 << 5);
        if (gp.axes[1] > 0.5  || gp.buttons[13]?.pressed) pressed |= (1 << 6);
        if (gp.axes[0] < -0.5 || gp.buttons[14]?.pressed) pressed |= (1 << 7);
        if (gp.buttons[0]?.pressed) pressed |= (1 << 14);
        if (gp.buttons[1]?.pressed) pressed |= (1 << 13);
        if (gp.buttons[2]?.pressed) pressed |= (1 << 15);
        if (gp.buttons[3]?.pressed) pressed |= (1 << 12);
        if (gp.buttons[8]?.pressed) pressed |= (1 << 0);
        if (gp.buttons[9]?.pressed) pressed |= (1 << 3);
      }
    }
    return (~pressed) & 0xFFFF;
  }

  triggerVBlank() {
    this.intcStat |= (1 << 2);
    const csr = (this.gsPriv.get(0x12001000) || 0n) | 8n;
    this.gsPriv.set(0x12001000, csr);
    for (const t of this.timers) {
      t.count = (t.count + 262) & 0xFFFF;
    }
  }

  reset() {
    this.gsPriv.clear();
    this.gsRegs.clear();
    this.prim = 0;
    this.gouraud = false;
    this.rgba = { r: 255, g: 255, b: 255, a: 255 };
    this.vtxQueue = [];
    this.fbOffset = { x: 0, y: 0 };
    this.texTransfer.active = false;
    this.texTransfer.pxIdx = 0;
    this.intcStat = 0;
    this.intcMask = 0;
    for (const t of this.timers) { t.count = 0; t.mode = 0; t.comp = 0; t.hold = 0; }
    this.dmac.clear();
    this.touchButtons.clear();
    this.keysDown.clear();
    this._gifBuf = null;
    this.gifState = null;
    this.clearScreen('#050814');
  }

  clearScreen(color = '#000000') {
    this.ctx.fillStyle = color;
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  read(p, size) {
    if (p >= 0x10000000 && p < 0x10002000) {
      const idx = (p >> 11) & 3;
      const reg = p & 0xFF;
      const t = this.timers[idx];
      if (reg === 0x00) { t.count = (t.count + 16) & 0xFFFF; return t.count; }
      if (reg === 0x10) return t.mode;
      if (reg === 0x20) return t.comp;
      return 0;
    }
    if (p === 0x1000F000) return this.intcStat;
    if (p === 0x1000F010) return this.intcMask;
    if (p === 0x1F801040) return this.getPadButtonsMask();
    if (p === 0x1F801044) return 0x0007;
    if (p >= 0x10008000 && p < 0x1000F000) return this.dmac.get(p) || 0;
    return 0;
  }

  read64(p) {
    if (p === 0x12001000) {
      const csr = (this.gsPriv.get(p) || 0n) ^ 8n;
      this.gsPriv.set(p, csr);
      return csr;
    }
    return this.gsPriv.get(p) || 0n;
  }

  write(p, v, size) {
    if (p >= 0x10000000 && p < 0x10002000) {
      const idx = (p >> 11) & 3;
      const reg = p & 0xFF;
      const t = this.timers[idx];
      if (reg === 0x00) t.count = v & 0xFFFF;
      else if (reg === 0x10) t.mode = v;
      else if (reg === 0x20) t.comp = v & 0xFFFF;
      return;
    }
    if (p === 0x1000F000) { this.intcStat &= ~v; return; }
    if (p === 0x1000F010) { this.intcMask ^= v; return; }

    if (p >= 0x10008000 && p < 0x1000F000) {
      this.dmac.set(p, v);
      if (p === 0x1000A000 && (v & 0x100)) {
        const madr = (this.dmac.get(0x1000A010) || 0) & 0x1FFFFFFF;
        const qwc = this.dmac.get(0x1000A020) || 0;
        const mode = (v >> 2) & 3;
        const tadr = (this.dmac.get(0x1000A030) || 0) & 0x1FFFFFFF;
        this.transferGifDma(mode === 1 ? tadr : madr, qwc & 0xFFFF, mode);   // en cadena se parte de TADR, no de MADR
        this.dmac.set(0x1000A000, v & ~0x100);
      }
    }
  }

  write64(p, v) {
    if (p >= 0x12000000 && p < 0x12002000) {
      this.gsPriv.set(p, v);
      if (p === 0x12001000 && (v & 8n)) this.intcStat &= ~(1 << 2);
      return;
    }
    if (p === 0x10006000 || p === 0x10006008) {
      if (!this._gifBuf) this._gifBuf = [0n, 0n];
      this._gifBuf[(p & 8) >> 3] = v;
      if (p === 0x10006008) this.processGifPacket(this._gifBuf[0], this._gifBuf[1]);
    }
  }

  transferGifDma(madr, qwc, mode) {
    let addr = madr;
    if (mode === 0) {
      for (let i = 0; i < qwc; i++) {
        const lo = this.cpu.dv.getBigUint64(addr, true);
        const hi = this.cpu.dv.getBigUint64(addr + 8, true);
        this.processGifPacket(lo, hi);
        addr += 16;
      }
    } else if (mode === 1) {
      let end = false, safety = 0;
      const stack = [];
      while (!end && safety++ < 65536) {
        const tagLo = this.cpu.dv.getBigUint64(addr, true);
        const count = Number(tagLo & 0xFFFFn);
        const id = Number((tagLo >> 28n) & 7n);
        const nextAddr = Number((tagLo >> 32n) & 0x7FFFFFFFn);
        addr += 16;

        let src = (id === 0 || id === 3 || id === 4) ? nextAddr : addr;   // refe/ref/refs: los datos están en ADDR
        for (let i = 0; i < count; i++) {
          const lo = this.cpu.dv.getBigUint64(src, true);
          const hi = this.cpu.dv.getBigUint64(src + 8, true);
          this.processGifPacket(lo, hi);
          src += 16;
        }
        if (id === 1) addr = src;                    // cnt: el siguiente tag sigue a los datos
        else if (id === 2) addr = nextAddr;          // next
        else if (id === 5) { stack.push(src); addr = nextAddr; }          // call
        else if (id === 6) { if (stack.length) addr = stack.pop(); else end = true; }   // ret
        else if (id === 7 || id === 0) end = true;   // end / refe
        // ref (3) y refs (4): el siguiente tag está justo tras este tag
      }
    }
    this.dmac.set(0x1000E010, ((this.dmac.get(0x1000E010) || 0) | (1 << 2)) >>> 0);   // D_STAT.CIS2: canal GIF terminó
  }

  processGifPacket(lo, hi) {
    if (!this.gifState || this.gifState.rem === 0) {
      const nloop = Number(lo & 0x7FFFn);
      const eop = Number((lo >> 15n) & 1n);
      const pre = Number((lo >> 46n) & 1n);
      const primVal = Number((lo >> 47n) & 0x7FFn);
      const flg = Number((lo >> 58n) & 3n);
      const nreg = Number((lo >> 60n) & 0xFn) || 16;
      if (pre) this.writeGsInternal(0x00, BigInt(primVal));
      this.gifState = { rem: flg >= 2 ? nloop : nloop * nreg, nreg, regIdx: 0, regs: hi, flg, eop };   // IMAGE: NLOOP qwords
      return;
    }

    const st = this.gifState;
    if (st.flg >= 2) {                       // IMAGE (2) y deshabilitado (3, se comporta como IMAGE)
      this.consumeImageQword(lo, hi);
      st.rem--;
      return;
    }

    if (st.flg === 0) {                      // PACKED: un registro por qword
      const regId = Number((st.regs >> BigInt(st.regIdx * 4)) & 0xFn);
      this.handlePackedReg(regId, lo, hi);
      st.regIdx = (st.regIdx + 1) % st.nreg;
      st.rem--;
      return;
    }

    // REGLIST: dos registros por qword (el último puede ser relleno si el total es impar)
    const regId0 = Number((st.regs >> BigInt(st.regIdx * 4)) & 0xFn);
    this.writeGsInternal(regId0, lo);
    st.regIdx = (st.regIdx + 1) % st.nreg;
    st.rem--;
    if (st.rem > 0) {
      const regId1 = Number((st.regs >> BigInt(st.regIdx * 4)) & 0xFn);
      this.writeGsInternal(regId1, hi);
      st.regIdx = (st.regIdx + 1) % st.nreg;
      st.rem--;
    }
  }

  consumeImageQword(lo, hi) {
    const t = this.texTransfer;
    if (!t.active || t.width <= 0 || t.height <= 0) return;
    const words = [
      Number(lo & 0xFFFFFFFFn),
      Number((lo >> 32n) & 0xFFFFFFFFn),
      Number(hi & 0xFFFFFFFFn),
      Number((hi >> 32n) & 0xFFFFFFFFn),
    ];
    for (const w of words) {
      const totalPx = t.width * t.height;
      if (t.pxIdx >= totalPx) { t.active = false; break; }
      const lx = t.pxIdx % t.width;
      const ly = Math.floor(t.pxIdx / t.width);
      t.pxIdx++;
      const r = w & 0xFF;
      const g = (w >> 8) & 0xFF;
      const b = (w >> 16) & 0xFF;
      const a = Math.max(0, Math.min(1, ((w >>> 24) & 0xFF) / 128)).toFixed(2);
      this.ctx.fillStyle = `rgba(${r}, ${g}, ${b}, ${a})`;
      this.ctx.fillRect(t.dstX + lx, t.dstY + ly, 1, 1);
    }
  }

  handlePackedReg(regId, lo, hi) {
    if (regId === 0x0E) {
      const addr = Number(hi & 0xFFn);
      this.writeGsInternal(addr, lo);
    } else if (regId === 0x00) {
      this.writeGsInternal(0x00, lo & 0x7FFn);
    } else if (regId === 0x01) {
      const r = Number(lo & 0xFFn);
      const g = Number((lo >> 32n) & 0xFFn);
      const b = Number(hi & 0xFFn);
      const a = Number((hi >> 32n) & 0xFFn);
      this.rgba = { r, g, b, a };
    } else if (regId === 0x04 || regId === 0x05) {
      const x = Number(lo & 0xFFFFn);
      const y = Number((lo >> 32n) & 0xFFFFn);
      this.pushVertex(x, y);
    }
  }

  writeGsInternal(addr, data) {
    this.gsRegs.set(addr, data);
    if (addr === 0x00) {
      this.prim = Number(data & 7n);
      this.gouraud = Boolean((data >> 3n) & 1n);
      this.vtxQueue = [];
    } else if (addr === 0x01) {
      this.rgba = {
        r: Number(data & 0xFFn),
        g: Number((data >> 8n) & 0xFFn),
        b: Number((data >> 16n) & 0xFFn),
        a: Number((data >> 24n) & 0xFFn),
      };
    } else if (addr === 0x04 || addr === 0x05) {
      const x = Number(data & 0xFFFFn);
      const y = Number((data >> 16n) & 0xFFFFn);
      this.pushVertex(x, y);
    } else if (addr === 0x18 || addr === 0x19) {
      this.fbOffset = {
        x: Number(data & 0xFFFFn) >> 4,
        y: Number((data >> 32n) & 0xFFFFn) >> 4,
      };
    } else if (addr === 0x50) {
      this.texTransfer.srcWidth = Number((data >> 16n) & 0x3Fn) || 1;
      this.texTransfer.srcPsm = Number((data >> 24n) & 0x3Fn);
      this.texTransfer.dstWidth = Number((data >> 48n) & 0x3Fn) || 1;
      this.texTransfer.dstPsm = Number((data >> 56n) & 0x3Fn);
    } else if (addr === 0x51) {
      this.texTransfer.dstX = Number((data >> 32n) & 0x7FFn);
      this.texTransfer.dstY = Number((data >> 48n) & 0x7FFn);
    } else if (addr === 0x52) {
      this.texTransfer.width = Number(data & 0xFFFn);
      this.texTransfer.height = Number((data >> 32n) & 0xFFFn);
    } else if (addr === 0x53) {
      const dir = Number(data & 3n);
      this.texTransfer.active = (dir === 0);
      this.texTransfer.pxIdx = 0;
    }
  }

  _rgbaCss(c) {
    const alpha = Math.max(0, Math.min(1, c.a / 128)).toFixed(2);
    return `rgba(${c.r}, ${c.g}, ${c.b}, ${alpha})`;
  }

  _drawGouraudTriangle(v0, v1, v2) {
    const minX = Math.max(0, Math.floor(Math.min(v0.x, v1.x, v2.x)));
    const maxX = Math.min(this.canvas.width - 1, Math.ceil(Math.max(v0.x, v1.x, v2.x)));
    const minY = Math.max(0, Math.floor(Math.min(v0.y, v1.y, v2.y)));
    const maxY = Math.min(this.canvas.height - 1, Math.ceil(Math.max(v0.y, v1.y, v2.y)));
    const denom = ((v1.y - v2.y) * (v0.x - v2.x) + (v2.x - v1.x) * (v0.y - v2.y)) || 1;

    for (let y = minY; y <= maxY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const w0 = ((v1.y - v2.y) * (x - v2.x) + (v2.x - v1.x) * (y - v2.y)) / denom;
        const w1 = ((v2.y - v0.y) * (x - v2.x) + (v0.x - v2.x) * (y - v2.y)) / denom;
        const w2 = 1 - w0 - w1;
        if (w0 >= -0.001 && w1 >= -0.001 && w2 >= -0.001) {
          const r = Math.round(w0 * v0.c.r + w1 * v1.c.r + w2 * v2.c.r);
          const g = Math.round(w0 * v0.c.g + w1 * v1.c.g + w2 * v2.c.g);
          const b = Math.round(w0 * v0.c.b + w1 * v1.c.b + w2 * v2.c.b);
          const a = Math.round(w0 * v0.c.a + w1 * v1.c.a + w2 * v2.c.a);
          this.ctx.fillStyle = this._rgbaCss({ r, g, b, a });
          this.ctx.fillRect(x, y, 1, 1);
        }
      }
    }
  }

  _drawTri(v0, v1, v2) {
    const ctx = this.ctx;
    if (this.gouraud) { this._drawGouraudTriangle(v0, v1, v2); return; }
    ctx.fillStyle = this._rgbaCss(v2.c);
    ctx.beginPath(); ctx.moveTo(v0.x, v0.y); ctx.lineTo(v1.x, v1.y); ctx.lineTo(v2.x, v2.y); ctx.closePath(); ctx.fill();
  }

  _drawLine(v0, v1) {
    const ctx = this.ctx;
    ctx.strokeStyle = this._rgbaCss(v1.c);
    ctx.beginPath(); ctx.moveTo(v0.x, v0.y); ctx.lineTo(v1.x, v1.y); ctx.stroke();
  }

  pushVertex(rawX, rawY) {
    const x = (rawX / 16) - this.fbOffset.x;
    const y = (rawY / 16) - this.fbOffset.y;
    const q = this.vtxQueue;
    q.push({ x, y, c: { ...this.rgba } });

    switch (this.prim) {
      case 0: { const v = q.pop(); this.ctx.fillStyle = this._rgbaCss(v.c); this.ctx.fillRect(v.x, v.y, 2, 2); break; }
      case 1: if (q.length === 2) { const [v0, v1] = q.splice(0, 2); this._drawLine(v0, v1); } break;
      case 2: if (q.length === 2) { this._drawLine(q[0], q[1]); q.shift(); } break;              // tira de líneas
      case 3: if (q.length === 3) { const [v0, v1, v2] = q.splice(0, 3); this._drawTri(v0, v1, v2); } break;
      case 4: if (q.length === 3) { this._drawTri(q[0], q[1], q[2]); q.shift(); } break;         // tira de triángulos
      case 5: if (q.length === 3) { this._drawTri(q[0], q[1], q[2]); q.splice(1, 1); } break;    // abanico de triángulos
      case 6: if (q.length === 2) {
        const [v0, v1] = q.splice(0, 2);
        this.ctx.fillStyle = this._rgbaCss(v1.c);
        this.ctx.fillRect(Math.min(v0.x, v1.x), Math.min(v0.y, v1.y), Math.abs(v1.x - v0.x), Math.abs(v1.y - v0.y));
      } break;
    }
  }
}
