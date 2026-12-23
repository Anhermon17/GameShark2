GameShark2 — emulador de PS2 en JavaScript

Subir todos los archivos a la misma carpeta del repositorio (no hace falta compilar).

• index.html — página principal (carga los scripts en este orden: r5900, ps2_mmi, vu_v12, kernel_v12, gs, hardware, iop_hle)
• r5900.js — CPU (EE) · ps2_mmi.js — MMI de 128 bits, MULT1/DIV1, trampas, DI/EI, LQC2/SQC2
• vu_v12.js — VU0/VU1 · gs.js — Graphics Synthesizer · hardware.js — memoria y registros
• kernel_v12.js — kernel simulado (hilos, semáforos, syscalls) · iop_hle.js — IOP simulado (SIF RPC)
• tests.html — pruebas de CPU (deben dar 15 de 15)
• test_hilos.elf / test_vsync.elf — ELF de prueba (hilos+semáforos / interrupción VBLANK): triángulo verde = todo bien, rojo = algo falla · gen_elf.py y gen_vsync.py — sus generadores
• VSync: el kernel genera uno cada kernel.stepsPerVSync instrucciones (200000 por defecto; súbelo para programas más pesados)
