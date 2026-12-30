# GameShark2 v12.14

## Diagnóstico de Spider-Man / SIF
- Lecturas y escrituras de `0x0059B8C0–0x0059B8FF` ahora incluyen PC, RA y argumentos a0–a3.
- Se registra el valor anterior en escrituras de 8, 16 y 32 bits.
- Trazado acotado de syscalls SIF 0x77–0x7A, con argumentos y PC.
- Trazado de comandos RPC posteriores a RESET_CMD para saber si el EE vuelve a enlazar o llamar servicios.
- Sin cambios artificiales en memoria del juego ni respuestas RPC inventadas.

## Pruebas
- `node --check` en los módulos JavaScript y script inline.
- `node tests_node.js`.
