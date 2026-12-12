// Kernel del EE emulado por software (HLE): hace el papel del BIOS sin necesitar ningún archivo.
// Hito 4: un solo hilo (el principal), semáforos básicos y registro de cada syscall.
// Números y nombres según la documentación pública de PS2Tek (BIOS EE Syscalls).
const SYSCALL_NAMES = {
  0x01: 'ResetEE', 0x02: 'SetGsCrt', 0x04: 'Exit', 0x06: 'LoadExecPS2', 0x07: 'ExecPS2',
  0x10: 'AddIntcHandler', 0x11: 'RemoveIntcHandler', 0x12: 'AddDmacHandler', 0x13: 'RemoveDmacHandler',
  0x14: 'EnableIntc', 0x15: 'DisableIntc', 0x16: 'EnableDmac', 0x17: 'DisableDmac',
  0x20: 'CreateThread', 0x21: 'DeleteThread', 0x22: 'StartThread', 0x23: 'ExitThread', 0x24: 'ExitDeleteThread',
  0x25: 'TerminateThread', 0x29: 'ChangeThreadPriority', 0x2B: 'RotateThreadReadyQueue', 0x2F: 'GetThreadId',
  0x30: 'ReferThreadStatus', 0x32: 'SleepThread', 0x33: 'WakeupThread', 0x35: 'CancelWakeupThread',
  0x37: 'SuspendThread', 0x39: 'ResumeThread', 0x3B: 'JoinThread', 0x3C: 'InitMainThread', 0x3D: 'InitHeap',
  0x3E: 'EndOfHeap', 0x40: 'CreateSema', 0x41: 'DeleteSema', 0x42: 'SignalSema', 0x43: 'iSignalSema',
  0x44: 'WaitSema', 0x45: 'PollSema', 0x46: 'iPollSema', 0x64: 'FlushCache', 0x70: 'GsGetIMR', 0x71: 'GsPutIMR',
  0x73: 'SetVSyncFlag', 0x74: 'SetSyscall', 0x76: 'SifDmaStat', 0x77: 'SifSetDma', 0x78: 'SifSetDChain',
  0x7B: 'ExecOSD', 0x7E: 'MachineType', 0x7F: 'GetMemorySize',
};

function createKernel(cpu, log) {
  const k = { sp: 0, heapEnd: 0, imr: 0n, nextId: 1, semas: new Map(), threads: new Map() };
  const arg = (i) => cpu.get(4 + i);
  const ret = (v) => cpu.set(2, v);
  const hx = (v) => '0x' + hex(v);
  const word = (addr) => cpu.dv.getInt32(cpu.phys(addr, 4), true);

  const H = {
    0x02: () => {},                                                  // SetGsCrt: todavía sin gráficos
    0x04: () => { cpu.halted = true; },                              // Exit
    0x10: () => ret(k.nextId++), 0x12: () => ret(k.nextId++),        // Add*Handler: se registran pero aún no se llaman
    0x11: () => ret(0), 0x13: () => ret(0),
    0x14: () => ret(1), 0x15: () => ret(1), 0x16: () => ret(1), 0x17: () => ret(1),
    0x20: () => {                                                    // CreateThread: solo se anota
      const p = arg(0), id = k.nextId++;
      const t = { func: word(p + 4), stack: word(p + 8), size: word(p + 12), prio: word(p + 20) };
      k.threads.set(id, t);
      log('  hilo ' + id + ': func=' + hx(t.func) + ' stack=' + hx(t.stack) + ' tamaño=' + hx(t.size) + ' prioridad=' + t.prio);
      ret(id);
    },
    0x22: () => { throw new Error('StartThread: aún no hay planificador de hilos (hilo ' + arg(0) + ')'); },
    0x23: () => { cpu.halted = true; },                              // ExitThread: con un solo hilo, termina el programa
    0x24: () => { cpu.halted = true; },
    0x2F: () => ret(0),                                              // GetThreadId: valor provisional
    0x32: () => { throw new Error('SleepThread: con un solo hilo nadie podría despertarlo (interbloqueo)'); },
    0x33: () => ret(0),
    0x3C: () => {                                                    // InitMainThread(gp, stack, stack_size, args, root)
      const stack = arg(1), size = arg(2);
      k.sp = stack === -1 ? RAM_SIZE - size : stack + size;
      ret(k.sp);
    },
    0x3D: () => { k.heapEnd = arg(0) === -1 ? k.sp : arg(0) + arg(1); ret(k.heapEnd); },   // InitHeap
    0x3E: () => ret(k.heapEnd),                                      // EndOfHeap
    0x40: () => {                                                    // CreateSema: max_count en +4, init_count en +8
      const p = arg(0), id = k.nextId++;
      k.semas.set(id, { count: word(p + 8), max: word(p + 4) });
      ret(id);
    },
    0x41: () => { k.semas.delete(arg(0)); ret(arg(0)); },
    0x42: () => { const s = k.semas.get(arg(0)); if (!s) return ret(-1); if (s.count < s.max) s.count++; ret(arg(0)); },
    0x43: () => H[0x42](),
    0x44: () => {
      const s = k.semas.get(arg(0)); if (!s) return ret(-1);
      if (s.count <= 0) throw new Error('WaitSema: el semáforo ' + arg(0) + ' está a 0 y no hay otro hilo que lo señale (interbloqueo)');
      s.count--; ret(arg(0));
    },
    0x45: () => { const s = k.semas.get(arg(0)); if (s && s.count > 0) { s.count--; ret(arg(0)); } else ret(-1); },
    0x46: () => H[0x45](),
    0x64: () => {},                                                  // FlushCache: aún no hay cachés emuladas
    0x70: () => cpu.set64(2, k.imr),                                 // GsGetIMR
    0x71: () => { k.imr = cpu.get64(4); },                           // GsPutIMR
    0x73: () => {},                                                  // SetVSyncFlag
    0x74: () => {},                                                  // SetSyscall: se ignora por ahora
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
    reset() { Object.assign(k, { sp: 0, heapEnd: 0, imr: 0n, nextId: 1 }); k.semas.clear(); k.threads.clear(); },
  };
}
