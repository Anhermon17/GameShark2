// Kernel del EE emulado por software (HLE): BIOS EE Syscalls + Planificador de hilos + SIF básico.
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
  const k = {
    sp: 0, heapEnd: 0, imr: 0n, nextId: 1,
    semas: new Map(), threads: new Map(),
    currentTid: 0, intcHandlers: [], dmacHandlers: [],
  };

  const arg = (i) => cpu.get(4 + i);
  const ret = (v) => cpu.set(2, v);
  const hx = (v) => '0x' + hex(v);
  const word = (addr) => cpu.read32(addr);

  function saveContext(tid) {
    const t = k.threads.get(tid);
    if (!t) return;
    t.gpr = new Uint32Array(cpu.gpr);
    t.pc = cpu.pc;
    t.npc = cpu.npc;
    t.hi = cpu.hi;
    t.lo = cpu.lo;
  }

  function restoreContext(tid) {
    const t = k.threads.get(tid);
    if (!t) return;
    cpu.gpr.set(t.gpr);
    cpu.pc = t.pc;
    cpu.npc = t.npc;
    cpu.hi = t.hi;
    cpu.lo = t.lo;
    k.currentTid = tid;
  }

  function scheduleNext() {
    for (const [id, t] of k.threads) {
      if (id !== k.currentTid && t.status === 'READY') {
        saveContext(k.currentTid);
        restoreContext(id);
        return true;
      }
    }
    return false;
  }

  // Asegura que el hilo principal (TID 0) exista en la tabla
  function ensureMainThread() {
    if (!k.threads.has(0)) {
      k.threads.set(0, {
        id: 0, status: 'READY', prio: 64,
        gpr: new Uint32Array(cpu.gpr), pc: cpu.pc, npc: cpu.npc, hi: 0, lo: 0,
      });
    }
  }

  const H = {
    0x01: () => {}, // ResetEE
    0x02: () => {   // SetGsCrt(interlace, mode, field)
      const mode = arg(1);
      if (cpu.hw && cpu.hw.canvas) {
        cpu.hw.canvas.width = 640;
        cpu.hw.canvas.height = (mode === 3) ? 512 : 448; // PAL vs NTSC
        cpu.hw.clearScreen('#050814');
      }
    },
    0x04: () => { cpu.halted = true; }, // Exit
    0x10: () => { // AddIntcHandler(cause, handler, next, arg)
      const id = k.nextId++;
      k.intcHandlers.push({ id, cause: arg(0), func: arg(1), arg: arg(3), enabled: false });
      ret(id);
    },
    0x11: () => { k.intcHandlers = k.intcHandlers.filter(h => h.id !== arg(0)); ret(0); },
    0x12: () => { const id = k.nextId++; k.dmacHandlers.push({ id, ch: arg(0), func: arg(1) }); ret(id); },
    0x13: () => { k.dmacHandlers = k.dmacHandlers.filter(h => h.id !== arg(0)); ret(0); },
    0x14: () => { const h = k.intcHandlers.find(x => x.cause === arg(0)); if (h) h.enabled = true; ret(1); },
    0x15: () => { const h = k.intcHandlers.find(x => x.cause === arg(0)); if (h) h.enabled = false; ret(1); },
    0x16: () => ret(1),
    0x17: () => ret(1),
    0x20: () => { // CreateThread(ee_thread_t*)
      ensureMainThread();
      const p = arg(0), id = k.nextId++;
      const func = word(p + 4), stack = word(p + 8), size = word(p + 12), gp = word(p + 16), prio = word(p + 20);
      const gpr = new Uint32Array(32 * 4);
      gpr[28 * 4] = gp >>> 0;                 // $gp
      gpr[29 * 4] = (stack + size) >>> 0;     // $sp
      k.threads.set(id, { id, func, stack, size, gp, prio, status: 'DORMANT', gpr, pc: func >>> 0, npc: (func + 4) >>> 0, hi: 0, lo: 0 });
      ret(id);
    },
    0x21: () => { k.threads.delete(arg(0)); ret(arg(0)); },
    0x22: () => { // StartThread(tid, arg)
      ensureMainThread();
      const tid = arg(0), tArg = arg(1);
      const t = k.threads.get(tid);
      if (!t) return ret(-1);
      t.status = 'READY';
      t.gpr[4 * 4] = tArg >>> 0;              // $a0 = arg
      t.pc = t.func >>> 0;
      t.npc = (t.func + 4) >>> 0;
      ret(tid);
      if (t.prio < (k.threads.get(k.currentTid)?.prio ?? 64)) scheduleNext();
    },
    0x23: () => { // ExitThread
      const cur = k.threads.get(k.currentTid);
      if (cur) cur.status = 'DORMANT';
      if (!scheduleNext()) cpu.halted = true;
    },
    0x24: () => { // ExitDeleteThread
      k.threads.delete(k.currentTid);
      if (!scheduleNext()) cpu.halted = true;
    },
    0x29: () => { const t = k.threads.get(arg(0)); if (t) t.prio = arg(1); ret(arg(0)); },
    0x2B: () => { scheduleNext(); ret(0); },  // RotateThreadReadyQueue
    0x2F: () => ret(k.currentTid),            // GetThreadId
    0x32: () => {                             // SleepThread
      ensureMainThread();
      const cur = k.threads.get(k.currentTid);
      if (cur) cur.status = 'WAIT';
      if (!scheduleNext()) {
        // Si ningún otro hilo está listo, reactivamos para evitar bloqueo total en demos de un hilo
        if (cur) cur.status = 'READY';
      }
    },
    0x33: () => {                             // WakeupThread
      const t = k.threads.get(arg(0));
      if (t && t.status === 'WAIT') t.status = 'READY';
      ret(arg(0));
    },
    0x3C: () => {                             // InitMainThread
      const stack = arg(1), size = arg(2);
      k.sp = stack === -1 ? RAM_SIZE - size : stack + size;
      ensureMainThread();
      ret(k.sp);
    },
    0x3D: () => { k.heapEnd = arg(0) === -1 ? k.sp : arg(0) + arg(1); ret(k.heapEnd); },
    0x3E: () => ret(k.heapEnd),
    0x40: () => {
      const p = arg(0), id = k.nextId++;
      k.semas.set(id, { count: word(p + 8), max: word(p + 4), waiters: [] });
      ret(id);
    },
    0x41: () => { k.semas.delete(arg(0)); ret(arg(0)); },
    0x42: () => {
      const s = k.semas.get(arg(0)); if (!s) return ret(-1);
      if (s.waiters.length > 0) {
        const tid = s.waiters.shift();
        const t = k.threads.get(tid);
        if (t) t.status = 'READY';
      } else if (s.count < s.max) s.count++;
      ret(arg(0));
    },
    0x43: () => H[0x42](),
    0x44: () => {
      const s = k.semas.get(arg(0)); if (!s) return ret(-1);
      if (s.count > 0) { s.count--; return ret(arg(0)); }
      ensureMainThread();
      const cur = k.threads.get(k.currentTid);
      if (cur) { cur.status = 'WAIT'; s.waiters.push(k.currentTid); }
      ret(arg(0));
      if (!scheduleNext() && cur) { cur.status = 'READY'; }
    },
    0x45: () => { const s = k.semas.get(arg(0)); if (s && s.count > 0) { s.count--; ret(arg(0)); } else ret(-1); },
    0x46: () => H[0x45](),
    0x64: () => {},                           // FlushCache
    0x70: () => cpu.set64(2, k.imr),          // GsGetIMR
    0x71: () => { k.imr = cpu.get64(4); },    // GsPutIMR
    0x73: () => {},                           // SetVSyncFlag
    0x74: () => {},                           // SetSyscall
    0x76: () => ret(-1),                      // SifDmaStat: -1 = transferencia completada
    0x77: () => ret(k.nextId++),              // SifSetDma: retorna ID de transferencia simulada
    0x78: () => ret(1),                       // SifSetDChain
    0x7E: () => ret(0),                       // MachineType
    0x7F: () => ret(RAM_SIZE),                // GetMemorySize
  };

  function handler(c) {
    let n = c.get(3), irq = false;
    if (n < 0) { n = -n; irq = true; }
    const name = (SYSCALL_NAMES[n] || '?') + (irq ? ' (variante i)' : '');
    const args = [0, 1, 2, 3].map((i) => hx(arg(i))).join(' ');
    const f = H[n];
    if (!f) throw new Error('Syscall sin implementar: 0x' + n.toString(16) + ' ' + name + ' (a0..a3 = ' + args + ')');
    f();
    log('[syscall 0x' + n.toString(16) + ' ' + name + '] -> v0 = ' + hx(c.get(2)));
  }

  return {
    handler,
    reset() {
      Object.assign(k, { sp: 0, heapEnd: 0, imr: 0n, nextId: 1, currentTid: 0 });
      k.semas.clear(); k.threads.clear(); k.intcHandlers = []; k.dmacHandlers = [];
    },
  };
}
