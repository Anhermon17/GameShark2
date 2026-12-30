# GameShark2 v12.11

- Añade inspección automática de la función llamada por JAL cuando se detecta un hotloop en su delay-slot.
- Registra destino de llamada, argumentos a0-a3 y código alrededor del callee.
- Corrige el formato del argumento de RESET_CMD en el log HLE.
- Mantiene el comportamiento HLE experimental; no incorpora todavía ejecución real de BIOS/IRX ni un IOP R3000A.
