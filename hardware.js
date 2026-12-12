// Subsistemas de hardware de PS2: GS (renderizado en Canvas), GIF, DMAC, INTC y Timers.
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
    this.rgba = { r: 255, g: 255, b: 255, a: 255 };
    this.vtxQueue = [];
    this.fbOffset = { x: 2048, y: 2048 };     // offset típico de coordenadas GS (12.4 fixed-point)

    // Estado INTC & Timers
    this.intcStat = 0;
    this.intcMask = 0;
    this.timers = [
      { count: 0, mode: 0, comp: 0, hold: 0 },
      { count: 0, mode: 0, comp: 0, hold: 0 },
      { count: 0, mode: 0, comp: 0, hold: 0 },
      { count: 0, mode: 0, comp: 0, hold: 0 },
    ];

    // Estado DMAC
    this.dmac = new Map();
    this.clearScreen('#050814');
  }

  reset() {
    this.gsPriv.clear();
    this.gsRegs.clear();
    this.vtxQueue = [];
    this.intcStat = 0;
    this.intcMask = 0;
    this.dmac.clear();
    this.clearScreen('#050814');
  }

  clearScreen(color = '#000000') {
    this.ctx.fillStyle = color;
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  read(p, size) {
    // Timers (0x10000000 - 0x10001830)
    if (p >= 0x10000000 && p < 0x10002000) {
      const idx = (p >> 11) & 3;
      const reg = p & 0xFF;
      const t = this.timers[idx];
      if (reg === 0x00) { t.count = (t.count + 64) & 0xFFFF; return t.count; }
      if (reg === 0x10) return t.mode;
      if (reg === 0x20) return t.comp;
      return 0;
    }
    // INTC (0x1000F000 / 0x1000F010)
    if (p === 0x1000F000) return this.intcStat;
    if (p === 0x1000F010) return this.intcMask;
    // DMAC
    if (p >= 0x10008000 && p < 0x1000F000) return this.dmac.get(p) || 0;
    return 0;
  }

  read64(p) {
    // GS Privileged Registers (0x12000000 - 0x12001080)
    if (p === 0x12001000) {
      // GS_CSR: bit 3 = VSINT (VSync), alterna para evitar bucles infinitos de espera
      const csr = (this.gsPriv.get(p) || 0n) ^ 8n;
      this.gsPriv.set(p, csr);
      return csr;
    }
    return this.gsPriv.get(p) || 0n;
  }

  write(p, v, size) {
    // Timers
    if (p >= 0x10000000 && p < 0x10002000) {
      const idx = (p >> 11) & 3;
      const reg = p & 0xFF;
      const t = this.timers[idx];
      if (reg === 0x00) t.count = v & 0xFFFF;
      else if (reg === 0x10) t.mode = v;
      else if (reg === 0x20) t.comp = v & 0xFFFF;
      return;
    }
    // INTC_STAT (escribir 1 limpia bit) / INTC_MASK (escribir 1 invierte máscara)
    if (p === 0x1000F000) { this.intcStat &= ~v; return; }
    if (p === 0x1000F010) { this.intcMask ^= v; return; }

    // DMAC
    if (p >= 0x10008000 && p < 0x1000F000) {
      this.dmac.set(p, v);
      // Canal 2 = GIF (CHCR en 0x1000A000, MADR en 0x1000A010, QWC en 0x1000A020)
      if (p === 0x1000A000 && (v & 0x100)) {
        const madr = (this.dmac.get(0x1000A010) || 0) & 0x1FFFFFFF;
        const qwc = this.dmac.get(0x1000A020) || 0;
        const mode = (v >> 2) & 3;
        this.transferGifDma(madr, qwc, mode);
        this.dmac.set(0x1000A000, v & ~0x100); // limpia bit STR
      }
      return;
    }
  }

  write64(p, v) {
    if (p >= 0x12000000 && p < 0x12002000) {
      this.gsPriv.set(p, v);
      if (p === 0x12001000 && (v & 8n)) this.intcStat &= ~(1 << 2);
      return;
    }
    // Escritura directa al FIFO del GIF (0x10006000)
    if (p === 0x10006000 || p === 0x10006008) {
      // Buffer simple de 128 bits para GIF directo
      if (!this._gifBuf) this._gifBuf = [0n, 0n];
      this._gifBuf[(p & 8) >> 3] = v;
      if (p === 0x10006008) this.processGifPacket(this._gifBuf[0], this._gifBuf[1]);
    }
  }

  transferGifDma(madr, qwc, mode) {
    let addr = madr;
    if (mode === 0) { // Normal
      for (let i = 0; i < qwc; i++) {
        const lo = this.cpu.dv.getBigUint64(addr, true);
        const hi = this.cpu.dv.getBigUint64(addr + 8, true);
        this.processGifPacket(lo, hi);
        addr += 16;
      }
    } else if (mode === 1) { // Chain (DMAtag)
      let end = false, safety = 0;
      while (!end && safety++ < 4096) {
        const tagLo = this.cpu.dv.getBigUint64(addr, true);
        const tagHi = this.cpu.dv.getBigUint64(addr + 8, true);
        const count = Number(tagLo & 0xFFFFn);
        const id = Number((tagLo >> 28n) & 7n);
        const nextAddr = Number((tagLo >> 32n) & 0x7FFFFFFFn);
        addr += 16;

        let src = (id === 3 || id === 4) ? nextAddr : addr;
        for (let i = 0; i < count; i++) {
          const lo = this.cpu.dv.getBigUint64(src, true);
          const hi = this.cpu.dv.getBigUint64(src + 8, true);
          this.processGifPacket(lo, hi);
          src += 16;
        }
        if (id === 1) addr = src;             // CNT
        else if (id === 2) addr = nextAddr;   // NEXT
        else if (id === 3 || id === 4) addr += 0; // REF/REFS
        else if (id === 7 || id === 0) end = true; // END / REFE
      }
    }
  }

  processGifPacket(lo, hi) {
    // Parser de GIFtag PACKED (modo estándar en PS2)
    if (!this.gifState || this.gifState.rem === 0) {
      const nloop = Number(lo & 0x7FFFn);
      const eop = Number((lo >> 15n) & 1n);
      const pre = Number((lo >> 46n) & 1n);
      const primVal = Number((lo >> 47n) & 0x7FFn);
      const flg = Number((lo >> 58n) & 3n);
      const nreg = Number((lo >> 60n) & 0xFn) || 16;
      if (pre) this.writeGsInternal(0x00, BigInt(primVal));
      this.gifState = { rem: nloop * nreg, nreg, regIdx: 0, regs: hi, flg, eop };
      return;
    }

    const st = this.gifState;
    if (st.flg === 0) { // PACKED
      const regId = Number((st.regs >> BigInt(st.regIdx * 4)) & 0xFn);
      this.handlePackedReg(regId, lo, hi);
    } else if (st.flg === 1) { // REGLIST
      const regId0 = Number((st.regs >> BigInt(st.regIdx * 4)) & 0xFn);
      this.writeGsInternal(regId0, lo);
      st.regIdx = (st.regIdx + 1) % st.nreg;
      st.rem--;
      if (st.rem > 0) {
        const regId1 = Number((st.regs >> BigInt(st.regIdx * 4)) & 0xFn);
        this.writeGsInternal(regId1, hi);
      }
    }

    st.regIdx = (st.regIdx + 1) % st.nreg;
    st.rem--;
  }

  handlePackedReg(regId, lo, hi) {
    if (regId === 0x0E) { // A+D (Address + Data)
      const addr = Number(hi & 0xFFn);
      this.writeGsInternal(addr, lo);
    } else if (regId === 0x00) { // PRIM
      this.writeGsInternal(0x00, lo & 0x7FFn);
    } else if (regId === 0x01) { // RGBAQ
      const r = Number(lo & 0xFFn);
      const g = Number((lo >> 32n) & 0xFFn);
      const b = Number(hi & 0xFFn);
      const a = Number((hi >> 32n) & 0xFFn);
      this.rgba = { r, g, b, a };
    } else if (regId === 0x04 || regId === 0x05) { // XYZF2 / XYZ2
      const x = Number(lo & 0xFFFFn);
      const y = Number((lo >> 32n) & 0xFFFFn);
      this.pushVertex(x, y);
    }
  }

  writeGsInternal(addr, data) {
    this.gsRegs.set(addr, data);
    if (addr === 0x00) { // PRIM
      this.prim = Number(data & 7n);
      this.vtxQueue = [];
    } else if (addr === 0x01) { // RGBAQ
      this.rgba = {
        r: Number(data & 0xFFn),
        g: Number((data >> 8n) & 0xFFn),
        b: Number((data >> 16n) & 0xFFn),
        a: Number((data >> 24n) & 0xFFn),
      };
    } else if (addr === 0x04 || addr === 0x05) { // XYZF2 / XYZ2
      const x = Number(data & 0xFFFFn);
      const y = Number((data >> 16n) & 0xFFFFn);
      this.pushVertex(x, y);
    } else if (addr === 0x18 || addr === 0x19) { // XYOFFSET_1 / XYOFFSET_2
      this.fbOffset = {
        x: Number(data & 0xFFFFn) >> 4,
        y: Number((data >> 32n) & 0xFFFFn) >> 4,
      };
    }
  }

  pushVertex(rawX, rawY) {
    // Coordenadas GS en punto fijo 12.4 -> píxeles
    const x = (rawX / 16) - this.fbOffset.x;
    const y = (rawY / 16) - this.fbOffset.y;
    const color = `rgba(${this.rgba.r}, ${this.rgba.g}, ${this.rgba.b}, ${(this.rgba.a / 128).toFixed(2)})`;
    this.vtxQueue.push({ x, y, color });

    const ctx = this.ctx;
    if (this.prim === 0 && this.vtxQueue.length === 1) { // Point
      const v = this.vtxQueue.pop();
      ctx.fillStyle = v.color;
      ctx.fillRect(v.x, v.y, 2, 2);
    } else if (this.prim === 1 && this.vtxQueue.length === 2) { // Line
      const [v0, v1] = this.vtxQueue.splice(0, 2);
      ctx.strokeStyle = v1.color;
      ctx.beginPath(); ctx.moveTo(v0.x, v0.y); ctx.lineTo(v1.x, v1.y); ctx.stroke();
    } else if (this.prim === 3 && this.vtxQueue.length === 3) { // Triangle
      const [v0, v1, v2] = this.vtxQueue.splice(0, 3);
      ctx.fillStyle = v2.color;
      ctx.beginPath(); ctx.moveTo(v0.x, v0.y); ctx.lineTo(v1.x, v1.y); ctx.lineTo(v2.x, v2.y); ctx.closePath(); ctx.fill();
    } else if (this.prim === 6 && this.vtxQueue.length === 2) { // Sprite (rectángulo 2D)
      const [v0, v1] = this.vtxQueue.splice(0, 2);
      ctx.fillStyle = v1.color;
      ctx.fillRect(Math.min(v0.x, v1.x), Math.min(v0.y, v1.y), Math.abs(v1.x - v0.x), Math.abs(v1.y - v0.y));
    }
  }
}
