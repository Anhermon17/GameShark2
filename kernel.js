// Kernel del EE emulado por software (HLE): hace el papel del BIOS sin necesitar ningún archivo.
// Hito 4: un solo hilo (el principal), semáforos básicos y registro de cada syscall.
// Números y nombres según la documentación pública de PS2Tek (BIOS EE Syscalls).
const SYSCALL_NAMES = {
  0x01: 'ResetEE', 0x02: 'SetGsCrt', 0x03: 'SetGsCrt2', 0x04: 'Exit', 0x06: 'LoadExecPS2', 0x07: 'ExecPS2',
  0x10: 'AddIntcHandler', 0x11: 'RemoveIntcHandler', 0x12: 'AddDmacHandler', 0x13: 'RemoveDmacHandler',
  0x14: 'EnableIntc', 0x15: 'DisableIntc', 0x16: 'EnableDmac', 0x17: 'DisableDmac',
  0x18: 'ReferIntcHandler', 0x19: 'ReferDmacHandler',
  0x20: 'CreateThread', 0x21: 'DeleteThread', 0x22: 'StartThread', 0x23: 'ExitThread', 0x24: 'ExitDeleteThread',
  0x25: 'TerminateThread', 0x29: 'ChangeThreadPriority', 0x2B: 'RotateThreadReadyQueue', 0x2F: 'GetThreadId',
  0x30: 'ReferThreadStatus', 0x31: 'iReferThreadStatus', 0x32: 'SleepThread', 0x33: 'WakeupThread',
  0x35: 'CancelWakeupThread', 0x37: 'SuspendThread', 0x39: 'ResumeThread', 0x3B: 'JoinThread',
  0x3C: 'InitMainThread', 0x3D: 'InitHeap', 0x3E: 'EndOfHeap',
  0x40: 'CreateSema', 0x41: 'DeleteSema', 0x42: 'SignalSema', 0x43: 'iSignalSema',
  0x44: 'WaitSema', 0x45: 'PollSema', 0x46: 'iPollSema',
  0x64: 'FlushCache', 0x70: 'GsGetIMR', 0x71: 'GsPutIMR', 0x73: 'SetVSyncFlag', 0x74: 'SetSyscall',
  0x76: 'SifDmaStat', 0x77: 'SifSetDma', 0x78: 'SifSetDChain',
  0x7B: 'ExecOSD', 0x7E: 'MachineType', 0x7F: 'GetMemorySize',
};

function createKernel(cpu, log) {
  const k = { sp: 0, heapEnd: 0, imr: 0n, nextId: 1, semas: new Map(), threads: new Map(), mainThreadId: 1 };
  const arg = (i) => cpu.get(4 + i);
  const ret = (v) => cpu.set(2, v);
  const hx = (v) => '0x' + hex(v);
  const word = (addr) => cpu.dv.getInt32(cpu.phys(addr, 4), true);
  const uword = (addr) => cpu.dv.getUint32(cpu.phys(addr, 4), true);

  // Semáforo: si no hay nadie que lo señale, permitimos count negativo para no bloquear.
  // Es un hack documentado: en un juego real esto bloquearía el hilo, pero sin scheduler
  // lo único que podemos hacer es seguir y registrar el evento.
  const H = {
    0x01: () => {},                                                  // ResetEE
    0x02: () => {},                                                  // SetGsCrt
    0x03: () => {},                                                  // SetGsCrt (variante)
    0x04: () => { cpu.halted = true; },                              // Exit
    0x06: () => { throw new Error('LoadExecPS2: aún no se puede recargar otro ELF'); },
    0x07: () => { throw new Error('ExecPS2: aún no se puede lanzar otro ELF'); },

    // Interrupt handlers: se registran pero no se llaman (no hay interrupciones emuladas)
    0x10: () => ret(k.nextId++), 0x12: () => ret(k.nextId++),
    0x11: () => ret(0),          0x13: () => ret(0),
    0x14: () => ret(1), 0x15: () => ret(1), 0x16: () => ret(1), 0x17: () => ret(1),
    0x18: () => { throw new Error('ReferIntcHandler: no implementado (handler ' + arg(0) + ')'); },
    0x19: () => { throw new Error('ReferDmacHandler: no implementado (handler ' + arg(0) + ')'); },

    // Hilos
    0x20: () => {                                                    // CreateThread(ee_thread_t*)
      const p = arg(0), id = k.nextId++;
      const t = {
        func: uword(p + 4), stack: uword(p + 8), size: uword(p + 12),
        prio: word(p + 20), status: 0, waitSema: null,
      };
      k.threads.set(id, t);
      log('  hilo ' + id + ': func=' + hx(t.func) + ' stack=' + hx(t.stack) +
          ' tamaño=' + hx(t.size) + ' prioridad=' + t.prio);
      ret(id);
    },
    0x21: () => { k.threads.delete(arg(0)); ret(0); },               // DeleteThread
    0x22: () => {                                                    // StartThread
      const id = arg(0);
      const t = k.threads.get(id);
      if (!t) return ret(-1);
      // Sin scheduler: si es el hilo principal, no hacemos nada (ya está corriendo).
      // Si es otro hilo, lo marcamos como "listo" pero no lo ejecutamos.
      t.status = 1; // READY
      log('  StartThread(' + id + '): sin scheduler, el hilo no se ejecutará');
      ret(id);
    },
    0x23: () => {                                                    // ExitThread
      // Solo terminamos el programa si queda como mucho un hilo vivo.
      const vivos = [...k.threads.values()].filter(t => t.status !== 2).length;
      if (vivos <= 1) { cpu.halted = true; log('  ExitThread: último hilo, terminando'); }
      else log('  ExitThread: quedan ' + (vivos - 1) + ' hilos (sin scheduler no se continúa)');
    },
    0x24: () => { k.threads.delete(arg(0)); H[0x23](); },            // ExitDeleteThread
    0x25: () => {                                                    // TerminateThread
      const t = k.threads.get(arg(0));
      if (t) t.status = 2;
      ret(0);
    },
    0x29: () => {                                                    // ChangeThreadPriority
      const t = k.threads.get(arg(0));
      if (t) t.prio = arg(1);
      ret(0);
    },
    0x2B: () => ret(0),                                              // RotateThreadReadyQueue
    0x2F: () => ret(k.mainThreadId),                                 // GetThreadId (provisional)
    0x30: () => ret(0),                                              // ReferThreadStatus
    0x31: () => ret(0),                                              // iReferThreadStatus
    0x32: () => {                                                    // SleepThread
      // Sin scheduler, dormir = terminar. Mejor loguear y seguir para no crashear.
      log('  SleepThread: sin scheduler, ignorado');
      ret(0);
    },
    0x33: () => ret(0), 0x35: () => ret(0),                          // Wakeup / CancelWakeup
    0x37: () => ret(0), 0x39: () => ret(0),                          // Suspend / Resume
    0x3B: () => ret(0),                                              // JoinThread
    0x3C: () => {                                                    // InitMainThread
      // Según PS2Tek, InitMainThread devuelve el stack_id (normalmente 1),
      // y el SP se guarda internamente. El SP también se pasa en $sp por el cargador.
      const stack = arg(1), size = arg(2);
      k.sp = (stack === -1 || stack === 0xFFFFFFFF) ? RAM_SIZE - size : stack + size;
      k.mainThreadId = k.nextId++;
      log('  InitMainThread: stack_id=' + k.mainThreadId + ' sp=' + hx(k.sp));
      ret(k.mainThreadId);
    },
    0x3D: () => {                                                    // InitHeap
      const p = arg(0), size = arg(1);
      k.heapEnd = (p === 0xFFFFFFFF) ? k.sp : (p + size) >>> 0;
      ret(k.heapEnd);
    },
    0x3E: () => ret(k.heapEnd),                                      // EndOfHeap

    // Semáforos
    0x40: () => {                                                    // CreateSema(ee_sema_t*)
      const p = arg(0), id = k.nextId++;
      // ee_sema_t: +0 count, +4 max_count, +8 init_count, +12 wait_threads, +16 attr, +20 option
      const count = word(p + 0);
      const max = word(p + 4);
      const init = word(p + 8);
      const realInit = init !== 0 ? init : count;
      k.semas.set(id, { count: realInit, max: max || 1 });
      log('  CreateSema(' + id + '): count=' + realInit + ' max=' + (max || 1));
      ret(id);
    },
    0x41: () => { k.semas.delete(arg(0)); ret(arg(0)); },            // DeleteSema
    0x42: () => {                                                    // SignalSema
      const s = k.semas.get(arg(0));
      if (!s) return ret(-1);
      if (s.count < s.max) s.count++;
      ret(arg(0));
    },
    0x43: () => H[0x42](),                                           // iSignalSema
    0x44: () => {                                                    // WaitSema
      const s = k.semas.get(arg(0));
      if (!s) return ret(-1);
      if (s.count <= 0) {
        // Sin scheduler no podemos bloquear. Permitimos count negativo y seguimos.
        // El juego eventualmente hará SignalSema y volverá a 0.
        s.count--;
        log('  WaitSema(' + arg(0) + '): count<=0, bloqueo simulado (count=' + s.count + ')');
      } else {
        s.count--;
      }
      ret(arg(0));
    },
    0x45: () => {                                                    // PollSema
      const s = k.semas.get(arg(0));
      if (s && s.count > 0) { s.count--; ret(arg(0)); } else ret(-1);
    },
    0x46: () => H[0x45](),                                           // iPollSema

    0x64: () => {},                                                  // FlushCache
    0x70: () => cpu.set64(2, k.imr),                                 // GsGetIMR
    0x71: () => { k.imr = cpu.get64(4); },                           // GsPutIMR
    0x73: () => {},                                                  // SetVSyncFlag
    0x74: () => {},                                                  // SetSyscall

    // SIF: sin esto, cualquier juego muere en el boot. Stubs que loguean y devuelven 0.
    0x76: () => ret(0),                                              // SifDmaStat
    0x77: () => ret(0),                                              // SifSetDma
    0x78: () => ret(0),                                              // SifSetDChain

    0x7B: () => { cpu.halted = true; log('  ExecOSD: no implementado, terminando'); },
    0x7E: () => ret(0),                                              // MachineType
    0x7F: () => ret(RAM_SIZE),                                       // GetMemorySize
  };

  function handler(c) {
    let n = c.get(3), irq = false;
    if (n < 0) { n = -n; irq = true; }                               // negativo = variante para interrupciones
    const name = (SYSCALL_NAMES[n] || '?') + (irq ? ' (variante i)' : '');
    const args = [0, 1, 2, 3].map((i) => hx(arg(i))).join(' ');
    const f = H[n];
    if (!f) throw new Error('Syscall sin implementar: 0x' + n.toString(16) + ' ' + name + ' (a0..a3 = ' + args + ')');
    f();
    log('[syscall 0x' + n.toString(16) + ' ' + name + '] a0..a3 = ' + args + ' -> v0 = ' + hx(c.get(2)));
  }

  return {
    handler,
    reset() {
      Object.assign(k, { sp: 0, heapEnd: 0, imr: 0n, nextId: 1, mainThreadId: 1 });
      k.semas.clear();
      k.threads.clear();
    },
    state() { return k; }, // para inspección desde la consola
  };
}
