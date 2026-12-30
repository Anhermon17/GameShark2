# GameShark2 — emulador experimental de PlayStation 2 en JavaScript

Proyecto de emulación en navegador, sin compilación ni dependencias externas. Todos los archivos del runtime deben permanecer en la misma carpeta.

## Ejecución

Abre `index.html` desde un servidor local o publícalo en GitHub Pages. Para probar el núcleo desde Node.js:

```bash
node tests_node.js
```

La página `tests.html` conserva las 18 pruebas rápidas de CPU/MMI/entrada para navegador. Los parámetros `v=164` de los scripts fuerzan la recarga de esta revisión en GitHub Pages.

## Componentes

- `r5900.js` — CPU Emotion Engine R5900, memoria, cargador ELF/BIOS, instrucciones escalares y FPU.
- `ps2_mmi.js` — MMI de 128 bits, MULT1/DIV1, SA/QFSRV, trampas, DI/EI y LQC2/SQC2.
- `vu_v12.js` — ejecución básica VU0/VU1, microprogramas y acceso a memoria VU.
- `kernel_v12.js` — HLE del kernel, hilos, semáforos, interrupciones, VSync, VIF y DMAC.
- `gs.js` — Graphics Synthesizer simplificado: GIF, VRAM, texturas, rasterización y presentación.
- `hardware.js` / `input.js` — PAD por teclado, botones táctiles y mandos USB/Bluetooth.
- `iop_hle.js` — IOP simulado, SIF RPC y servicios CD/DVD.
- `cdvd.js` — lectura ISO9660 de imágenes ISO cocidas de 2048 bytes y BIN crudos de 2352 bytes (Mode 1 / Mode 2 Form 1).
- `index.html` — interfaz de ejecución, diagnóstico y pruebas de subsistemas.
- `tests_node.js` — pruebas de regresión que no requieren navegador ni paquetes externos.

## Mejoras integradas en esta revisión

- Corrección de lectura de sectores crudos de 2352 bytes: el desplazamiento de datos se aplica dentro de cada sector, no al principio de la imagen.
- Lecturas CDVD de hasta 8192 sectores por petición, evitando truncar transferencias SIF mayores a 2048 sectores.
- Validación completa de cabeceras y segmentos ELF antes de modificar RAM; rechaza tablas truncadas, tamaños incompatibles y segmentos fuera de memoria.
- Implementación de LL/SC y LLD/SCD con seguimiento e invalidación básica de reservas al escribir en la región reservada.
- Correcciones COP1: SQRT.S conserva NaN para entradas negativas y ROUND/TRUNC/CEIL/FLOOR escriben valores enteros correctamente, con desempate al par para ROUND.
- Reparación del comando VIF1 MPG: la región de microprogramas VU1 ahora tiene una vista de memoria válida y recibe los datos DMAC.
- Validación de direcciones, cantidades y rangos de memoria en transferencias DMAC normales y encadenadas; los paquetes inválidos se cancelan de forma controlada.
- Alpha por vértice en el GS para sombreado plano/Gouraud y reinicio más completo de registros GS.
- El PAD de hardware ahora comparte el mismo mapeo de teclas que la capa de entrada y combina mandos conectados.

## Estado y limitaciones

Este proyecto sigue siendo un emulador HLE en desarrollo, no una implementación completa ni todavía compatible con la mayoría de juegos comerciales. Siguen pendientes bloques importantes del hardware real: precisión de excepciones y temporización del EE, cobertura de instrucciones R5900/MMI/VU, DMA y cadenas DMAC completas, sincronización real de VIF/GIF, direccionamiento swizzled y formatos completos de VRAM GS, rasterización/blending conforme a especificación, CDVD/UDF y servicios IOP/kernel más amplios. Los ELF de prueba sirven para validar subsistemas concretos, no para demostrar compatibilidad general.

## Pruebas incluidas

- `tests.html`: 18/18 pruebas existentes de MMI, carga VU0, traps e input.
- `tests_node.js`: 28 pruebas de ELF, LL/SC, LLD/SCD, COP1, GS/GIF, SIF DMA, comandos SIF HLE, DMAC/VIF1, ISO/BIN Mode 1 y Mode 2, y lecturas CDVD de gran tamaño.


## v12.9 — Diagnóstico real de hardware y SIF DMA

- Corrige la expectativa del autocontrol SLTU64: la comparación sin signo de los operandos del test debe producir 1.
- El monitor distingue `GS.primType` de `GS.primCount` y añade contadores de DMAC, VIF1, VU1 y GIF.
- Implementa `SifDmaStat` con la convención del SDK: devuelve un valor no negativo mientras el ID sigue ocupado y un valor negativo al completar.
- Implementa `SifStopDma` despejando STR en SIF0/DMAC canal 5; `SifSetDChain` configura el CHCR del canal 5 en `0x184` y deja constancia del estado. La transferencia de paquetes SIF0 completa sigue pendiente.
- Mapea registros SIF físicos y de software por separado.
- Identifica `0x80000003` como `SIF_CMD_RESET_CMD`; se registra y se marca BOOTEND, pero no se afirma que se haya reiniciado un IOP real.
- EndOfHeap ahora informa el PC/RA del sitio de llamada y el número de repeticiones, sin cambiar el valor legítimo devuelto por el kernel.


## v12.11 — SIF system-command HLE and hot-loop diagnostics

- `iop_hle.js` now recognizes SIF system commands `CHANGE_SADDR`, `SET_SREG`, `INIT_CMD` and `RESET_CMD` in EE SIF DMA packets.
- `RESET_CMD` resets HLE-side RPC/file/module bookkeeping and records a new IOP generation. It deliberately does **not** claim to boot the IOP BIOS or IRX modules; this package has no executable IOP core/BIOS boot pipeline.
- `INIT_CMD opt=0/1` records the two documented IOP-side SIFCMD initialization events. `opt=1` is tracked as SIF/RPC HLE initialization signaling, not as proof of a real IOP OS.
- The runtime emits a one-time hot-loop snapshot when the same EE PC is observed across consecutive telemetry samples: instruction word, nearby code, selected GPRs and SIF state.
- Cache-busting script query changed to `v=165`.

Validation: `node --check iop_hle.js`, `node tests_node.js`, and inline browser-script syntax check. These tests validate HLE protocol bookkeeping and diagnostics, not commercial-game compatibility.


## v12.11 — diagnóstico de la función consultada en el hotloop

Cuando el PC repetido coincide con el delay-slot de una instrucción JAL, la consola registra el destino calculado, los argumentos a0-a3 y un volcado de instrucciones alrededor de la función llamada. Esto permite identificar qué consulta devuelve cero en el bucle de espera sin asumir que sea un problema del renderizador. También se corrige el texto de diagnóstico del argumento de RESET_CMD.


## v12.12 — diagnóstico de global polled por Spider-Man

- Decodifica el helper observado en `0x004BEF30` como carga indexada de una tabla global.
- Registra el valor de `0x0059B8C0`, los primeros 16 slots y el contexto del caller.
- Añade un observador opcional de escrituras RAM en `0x0059B8C0–0x0059B8FC`; no altera memoria invitada.
- La instrumentación permite comprobar si el slot de sincronización permanece a cero y si algún componente intenta actualizarlo.


## v12.13 — seguimiento completo de la palabra global

- Añade observadores opcionales para escrituras EE de 8, 16 y 32 bits.
- Añade observador acotado de lecturas de 32 bits en `0x0059B8C0`, con un máximo de 12 mensajes.
- La telemetría de Spider-Man cubre ahora escrituras estrechas y lecturas del registro consultado por el hotloop, sin modificar la memoria invitada.
- Se incrementa el cache-busting de scripts a `v=168`.
