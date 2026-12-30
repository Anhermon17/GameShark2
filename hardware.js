// hardware.js — Hito 16.2: PAD unificado con teclado, botones virtuales y Gamepad API
class PS2Hardware {
  constructor(log) {
    this.log = log || (() => {});
    this.touchButtons = new Set();
    this.keysDown = new Set();
    this.lastKeyLabel = '';
    this._onInputChange = null;
    this._kbBound = false;
    this._bindKeyboard();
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
      this.touchButtons.clear();
      if (this._onInputChange) this._onInputChange();
    });
  }

  setVirtualButton(name, down) {
    if (down) this.touchButtons.add(name);
    else this.touchButtons.delete(name);
    if (this._onInputChange) this._onInputChange();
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
    if (t.has('L1')) pressed |= (1 << 10);
    if (t.has('R1')) pressed |= (1 << 11);
    if (t.has('L2')) pressed |= (1 << 8);
    if (t.has('R2')) pressed |= (1 << 9);
    if (t.has('SELECT')) pressed |= (1 << 0);
    if (t.has('START')) pressed |= (1 << 3);

    const k = this.keysDown;
    if (k.has('ArrowUp') || k.has('KeyW') || k.has('arrowup') || k.has('w')) pressed |= (1 << 4);
    if (k.has('ArrowRight') || k.has('KeyD') || k.has('arrowright') || k.has('d')) pressed |= (1 << 5);
    if (k.has('ArrowDown') || k.has('KeyS') || k.has('arrowdown') || k.has('s')) pressed |= (1 << 6);
    if (k.has('ArrowLeft') || k.has('KeyA') || k.has('arrowleft') || k.has('a')) pressed |= (1 << 7);
    if (k.has('KeyZ') || k.has('KeyX') || k.has('Space') || k.has('z') || k.has('x') || k.has(' ')) pressed |= (1 << 14);
    if (k.has('KeyC') || k.has('c')) pressed |= (1 << 13);
    if (k.has('KeyV') || k.has('v')) pressed |= (1 << 15);
    if (k.has('ShiftLeft') || k.has('ShiftRight') || k.has('shift')) pressed |= (1 << 0);
    if (k.has('Enter') || k.has('Escape') || k.has('KeyP') || k.has('enter') || k.has('escape') || k.has('p')) pressed |= (1 << 3);

    if (typeof navigator !== 'undefined' && navigator.getGamepads) {
      const pads = navigator.getGamepads();
      const gp = pads && (pads[0] || pads[1] || pads[2] || pads[3]);
      if (gp) {
        if (gp.axes[1] < -0.5 || gp.buttons[12]?.pressed) pressed |= (1 << 4);
        if (gp.axes[0] > 0.5 || gp.buttons[15]?.pressed) pressed |= (1 << 5);
        if (gp.axes[1] > 0.5 || gp.buttons[13]?.pressed) pressed |= (1 << 6);
        if (gp.axes[0] < -0.5 || gp.buttons[14]?.pressed) pressed |= (1 << 7);
        if (gp.buttons[0]?.pressed) pressed |= (1 << 14);
        if (gp.buttons[1]?.pressed) pressed |= (1 << 13);
        if (gp.buttons[2]?.pressed) pressed |= (1 << 15);
        if (gp.buttons[3]?.pressed) pressed |= (1 << 12);
        if (gp.buttons[4]?.pressed) pressed |= (1 << 10);
        if (gp.buttons[5]?.pressed) pressed |= (1 << 11);
        if (gp.buttons[6]?.pressed) pressed |= (1 << 8);
        if (gp.buttons[7]?.pressed) pressed |= (1 << 9);
        if (gp.buttons[8]?.pressed) pressed |= (1 << 0);
        if (gp.buttons[9]?.pressed) pressed |= (1 << 3);
      }
    }
    return (~pressed) & 0xFFFF;
  }

  reset() {
    this.keysDown.clear();
    this.touchButtons.clear();
  }
}
