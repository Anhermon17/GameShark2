# GameShark2 v12.13

## Diagnóstico de memoria EE
- Añadidos callbacks opcionales `memoryWatch8`, `memoryWatch16` y `memoryReadWatch32` en R5900.
- La página registra escrituras de 8/16/32 bits dentro de `0x0059B8C0–0x0059B8FF`.
- Registra hasta 12 lecturas de `0x0059B8C0` con su valor actual.
- No se fuerza ningún valor ni se altera la ejecución del juego.
- Cache-busting actualizado a `v=168`.

## Alcance
Esta versión aporta observabilidad; no implementa BIOS/IRX ni afirma resolver el bloqueo de Spider-Man.
