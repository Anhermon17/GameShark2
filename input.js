// input.js — mando unificado para el emulador: teclado + botones en pantalla + mandos USB-C/Bluetooth (Gamepad API).
const Input = (() => {
  const BTN = {
    SELECT: 1, L3: 2, R3: 4, START: 8, UP: 0x10, RIGHT: 0x20, DOWN: 0x40, LEFT: 0x80,
    L2: 0x100, R2: 0x200, L1: 0x400, R1: 0x800, TRIANGLE: 0x1000, CIRCLE: 0x2000, CROSS: 0x4000, SQUARE: 0x8000,
  };
  const KEYS = {
    ArrowUp: 'UP', ArrowDown: 'DOWN', ArrowLeft: 'LEFT', ArrowRight: 'RIGHT',
    KeyZ: 'CROSS', KeyX: 'CIRCLE', KeyA: 'SQUARE', KeyS: 'TRIANGLE',
    KeyQ: 'L1', KeyE: 'R1', Digit1: 'L2', Digit2: 'R2',
    Enter: 'START', ShiftLeft: 'SELECT', ShiftRight: 'SELECT',
  };
  const PADMAP = [
    'CROSS', 'CIRCLE', 'SQUARE', 'TRIANGLE', 'L1', 'R1', 'L2', 'R2',
    'SELECT', 'START', 'L3', 'R3', 'UP', 'DOWN', 'LEFT', 'RIGHT',
  ];
  const keys = new Set(), virt = new Set();
  let overlay = null, say = () => {}, keyboardSeen = false, hwRef = null;

  const api = {
    BTN,
    getPads: () => (typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : []),
    setKey(code, down) {
      if (down) keys.add(code);
      else keys.delete(code);
    },
    setVirtual(name, down) {
      if (down) virt.add(name);
      else virt.delete(name);
      if (hwRef && typeof hwRef.setVirtualButton === 'function') {
        hwRef.setVirtualButton(name, down);
      }
    },
    read() {
      let b = 0;
      const ax = [128, 128, 128, 128];
      keys.forEach((c) => { if (KEYS[c]) b |= BTN[KEYS[c]]; });
      virt.forEach((n) => { b |= BTN[n]; });
      for (const g of api.getPads()) {
        if (!g || !g.connected) continue;
        PADMAP.forEach((n, i) => {
          const x = g.buttons[i];
          if (x && (x.pressed || x.value > 0.5)) b |= BTN[n];
        });
        g.axes.slice(0, 4).forEach((v, i) => {
          const x = Math.round(128 + v * 127);
          if (Math.abs(v) > 0.15 && Math.abs(x - 128) > Math.abs(ax[i] - 128)) ax[i] = x;
        });
      }
      return { buttons: b, axes: (ax[0] | (ax[1] << 8) | (ax[2] << 16) | (ax[3] << 24)) >>> 0 };
    },
    toggleOverlay(show) {
      if (!overlay) return;
      const next = (show !== undefined) ? show : (overlay.style.display === 'none');
      overlay.style.display = next ? 'block' : 'none';
    },
    attach({ log, hardware = null, doc = document, win = window } = {}) {
      say = log || say;
      hwRef = hardware;
      win.addEventListener('keydown', (e) => {
        if (!KEYS[e.code]) return;
        e.preventDefault();
        api.setKey(e.code, true);
        if (!keyboardSeen) {
          keyboardSeen = true;
          api.toggleOverlay(false);
          say('Teclado detectado: botones en pantalla ocultos (botón «Mando en pantalla» para mostrarlos).');
        }
      });
      win.addEventListener('keyup', (e) => api.setKey(e.code, false));
      win.addEventListener('blur', () => {
        keys.clear();
        virt.clear();
        if (hwRef && typeof hwRef.reset === 'function') hwRef.reset();
      });
      win.addEventListener('gamepadconnected', (e) => {
        say('Mando conectado: ' + e.gamepad.id);
        api.toggleOverlay(false);
      });
      win.addEventListener('gamepaddisconnected', (e) => {
        say('Mando desconectado: ' + e.gamepad.id);
      });

      if (!doc.getElementById('mando-style')) {
        const css = doc.createElement('style');
        css.id = 'mando-style';
        css.textContent =
          '#mando{position:fixed;left:0;right:0;bottom:0;height:190px;z-index:50;opacity:.72;touch-action:none;user-select:none;-webkit-user-select:none;pointer-events:none}' +
          '#mando button{position:absolute;width:52px;height:52px;border-radius:50%;border:2px solid #888;background:#222;color:#fff;font:600 18px system-ui;touch-action:none;pointer-events:auto}' +
          '#mando button.sm{width:60px;height:34px;border-radius:17px;font-size:12px}#mando button.on{background:#4a9}';
        doc.head.appendChild(css);
      }

      overlay = doc.getElementById('mando');
      if (!overlay) {
        overlay = doc.createElement('div');
        overlay.id = 'mando';
        doc.body.appendChild(overlay);
      } else {
        overlay.innerHTML = '';
      }

      const add = (name, label, left, bottom, cls) => {
        const el = doc.createElement('button');
        el.textContent = label;
        if (cls) el.className = cls;
        el.style.cssText = (left < 0 ? 'right:' + -left : 'left:' + left) + 'px;bottom:' + bottom + 'px';
        const set = (v) => (e) => {
          e.preventDefault();
          api.setVirtual(name, v);
          el.classList.toggle('on', v);
        };
        el.addEventListener('pointerdown', set(true));
        ['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => el.addEventListener(t, set(false)));
        overlay.appendChild(el);
      };

      [['UP', '▲', 62, 100], ['DOWN', '▼', 62, 10], ['LEFT', '◀', 8, 55], ['RIGHT', '▶', 116, 55]].forEach((a) => add(...a));
      [['TRIANGLE', '△', -62, 100], ['CROSS', '✕', -62, 10], ['SQUARE', '□', -116, 55], ['CIRCLE', '○', -8, 55]].forEach((a) => add(...a));
      [['L1', 'L1', 8, 160, 'sm'], ['L2', 'L2', 74, 160, 'sm'], ['R2', 'R2', -74, 160, 'sm'], ['R1', 'R1', -8, 160, 'sm']].forEach((a) => add(...a));
      add('SELECT', 'Select', 150, 10, 'sm');
      add('START', 'Start', -150, 10, 'sm');

      const touch = (win.navigator && win.navigator.maxTouchPoints > 0) || 'ontouchstart' in win;
      api.toggleOverlay(touch);
      if (touch) say('Pantalla táctil detectada: botones en pantalla activados.');
    },
  };
  return api;
})();
