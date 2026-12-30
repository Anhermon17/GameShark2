# GameShark2 v12.12

Diagnóstico dirigido al bucle de Spider-Man observado en `0x004BF754`. La instrucción del delay slot `0x0000202D` pone `a0=0`; el helper `0x004BEF30` calcula `0x0059B8C0` y carga el valor de esa dirección. La nueva telemetría muestra ese slot, 16 palabras contiguas, el contexto del caller y escrituras dirigidas al rango global. No se fuerza el valor ni se simula una señal de finalización.
