// hardware.js — PAD unificado con teclado, botones virtuales y Gamepad API
const KEYS_BY_BUTTON = {
  UP:['ArrowUp'], RIGHT:['ArrowRight'], DOWN:['ArrowDown'], LEFT:['ArrowLeft'],
  CROSS:['KeyZ','z'], CIRCLE:['KeyX','x'], SQUARE:['KeyA','a'], TRIANGLE:['KeyS','s'],
  L1:['KeyQ','q'], R1:['KeyE','e'], L2:['Digit1','1'], R2:['Digit2','2'],
  SELECT:['ShiftLeft','ShiftRight','shift'], START:['Enter','enter'],
};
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
    const k = this.keysDown;
    const has = (...codes) => codes.some((code) => k.has(code));
    const press = (name, bit) => {
      if (t.has(name) || has(...(KEYS_BY_BUTTON[name] || []))) pressed |= (1 << bit);
    };

    press('UP', 4); press('RIGHT', 5); press('DOWN', 6); press('LEFT', 7);
    press('CROSS', 14); press('CIRCLE', 13); press('SQUARE', 15); press('TRIANGLE', 12);
    press('L1', 10); press('R1', 11); press('L2', 8); press('R2', 9);
    press('SELECT', 0); press('START', 3); press('L3', 1); press('R3', 2);

    if (typeof navigator !== 'undefined' && navigator.getGamepads) {
      const pads = navigator.getGamepads();
      for (const gp of pads || []) {
        if (!gp || !gp.connected) continue;
        const axes = gp.axes || [], buttons = gp.buttons || [];
        const down = (i) => !!buttons[i]?.pressed || (buttons[i]?.value || 0) > 0.5;
        if (axes[1] < -0.5 || down(12)) pressed |= (1 << 4);
        if (axes[0] > 0.5 || down(15)) pressed |= (1 << 5);
        if (axes[1] > 0.5 || down(13)) pressed |= (1 << 6);
        if (axes[0] < -0.5 || down(14)) pressed |= (1 << 7);
        if (down(0)) pressed |= (1 << 14);
        if (down(1)) pressed |= (1 << 13);
        if (down(2)) pressed |= (1 << 15);
        if (down(3)) pressed |= (1 << 12);
        if (down(4)) pressed |= (1 << 10);
        if (down(5)) pressed |= (1 << 11);
        if (down(6)) pressed |= (1 << 8);
        if (down(7)) pressed |= (1 << 9);
        if (down(8)) pressed |= (1 << 0);
        if (down(9)) pressed |= (1 << 3);
        if (down(10)) pressed |= (1 << 1);
        if (down(11)) pressed |= (1 << 2);
      }
    }
    return (~pressed) & 0xFFFF;
  }
  reset() {
    this.keysDown.clear();
    this.touchButtons.clear();
  }
}
