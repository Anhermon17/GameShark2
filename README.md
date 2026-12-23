# GameShark2 — emulador de PS2 en JavaScript

Subir todos los archivos a la misma carpeta del repositorio (no hace falta compilar).

- `index.html` — página principal (carga los scripts en este orden: r5900, ps2_mmi, vu_v12, kernel_v12, gs, hardware, iop_hle)
- `r5900.js` — CPU (EE) · `ps2_mmi.js` — MMI de 128 bits, MULT1/DIV1, trampas, DI/EI, LQC2/SQC2
- `vu_v12.js` — VU0/VU1 · `gs.js` — Graphics Synthesizer · `hardware.js` — memoria y registros
- `kernel_v12.js` — kernel simulado (hilos, semáforos, syscalls) · `iop_hle.js` — IOP simulado (SIF RPC)
- `tests.html` — pruebas de CPU (deben dar 15 de 15)
- `test_hilos.elf` / `test_vsync.elf` — ELF de prueba (hilos+semáforos / interrupción VBLANK): triángulo verde = todo bien, rojo = algo falla · `gen_elf.py` y `gen_vsync.py` — sus generadores
- VSync: el kernel genera uno cada `kernel.stepsPerVSync` instrucciones (200000 por defecto; súbelo para programas más pesados)
- `input.js` — mando unificado: teclado (flechas = cruceta, Z/X/A/S = ✕ ○ □ △, Q/E = L1/R1, 1/2 = L2/R2, Enter = Start, Shift = Select), botones en pantalla (se muestran en pantallas táctiles y se ocultan al pulsar una tecla o conectar un mando; botón «Mando en pantalla» para alternarlos) y mandos USB-C/Bluetooth (Gamepad API; pulsa un botón del mando para que el navegador lo detecte)
- Buzón del mando en RAM (0x400 cuadro, 0x404 botones con los bits de libpad, 0x408 ejes) · `juego_demo.elf` / `gen_juego.py` — minijuego de prueba (cuadrado que se mueve con la cruceta)
