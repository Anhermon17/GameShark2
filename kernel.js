// Kernel HLE básico para syscalls del Emotion Engine (PS2)
function createKernel(cpu, log) {
  const state = {
    heapBase: 0x01d05d5f,
    heapEnd: 0x01fe0000,
    mainThreadId: 0
  };

  function reset() {
    state.heapBase = 0x01d05d5f;
    state.heapEnd = 0x01fe0000;
    state.mainThreadId = 0;
  }

  function handler(cp) {
    // En MIPS/PS2 el código de syscall suele venir en $v1 (reg 3) o $a0 (reg 4) según el stub.
    const rawV1 = cp.get(3) | 0;
    const rawA0 = cp.get(4) | 0;
    const code = (rawV1 < 0) ? rawV1 : rawV1;

    switch (code) {
      case 0x07: { // ExecPS2(entry, gp, argc, argv)
        const entry = cp.get(4) >>> 0;
        const gp = cp.get(5);
        const argc = cp.get(6);
        const argv = cp.get(7);
        if (gp) cp.set(28, gp);
        cp.set(6, argc);
        cp.set(7, argv);
        cp.pc = entry;
        cp.npc = (entry + 4) >>> 0;
        cp.set(2, 0);
        if (log) log('[syscall 0x07 ExecPS2] -> entry = 0x' + hex(entry));
        break;
      }

      case 0x2f: { // GetThreadId
        cp.set(2, state.mainThreadId);
        if (log) log('[syscall 0x2f GetThreadId] -> v0 = 0x' + hex(state.mainThreadId));
        break;
      }

      case 0x32: { // SleepThread
        cp.set(2, 0x00000002);
        if (log) log('[syscall 0x32 SleepThread] -> v0 = 0x00000002');
        break;
      }

      case 0x3c: { // InitMainThread(gp, stack, stack_size, args, root)
        cp.set(2, 0x01fe0000);
        if (log) log('[syscall 0x3c InitMainThread] -> v0 = 0x01fe0000');
        break;
      }

      case 0x3d: { // InitHeap(heap_start, heap_size)
        const start = cp.get(4) >>> 0;
        const size = cp.get(5) >>> 0;
        if (start) state.heapBase = start;
        if (size) state.heapEnd = (state.heapBase + size) >>> 0;
        cp.set(2, state.heapBase);
        if (log) log('[syscall 0x3d InitHeap] -> v0 = 0x' + hex(state.heapBase));
        break;
      }

      case 0x3e: { // EndOfHeap()
        cp.set(2, state.heapBase);
        if (log) log('[syscall 0x3e EndOfHeap] -> v0 = 0x' + hex(state.heapBase));
        break;
      }

      case 0x42: { // SignalSema(sema_id)
        cp.set(2, 0xffffffff);
        if (log) log('[syscall 0x42 SignalSema] -> v0 = 0xffffffff');
        break;
      }

      case 0x44: { // WaitSema(sema_id)
        cp.set(2, 0xffffffff);
        if (log) log('[syscall 0x44 WaitSema] -> v0 = 0xffffffff');
        break;
      }

      case 0x64: { // FlushCache(mode)
        cp.set(2, state.heapBase);
        if (log) log('[syscall 0x64 FlushCache] -> v0 = 0x' + hex(state.heapBase));
        break;
      }

      default: {
        const a0 = hex(cp.get(4));
        const a1 = hex(cp.get(5));
        const a2 = hex(cp.get(6));
        const a3 = hex(cp.get(7));
        const hexCode = '0x' + (code >>> 0).toString(16);
        throw new Error(
          'Syscall sin implementar: ' + hexCode +
          ' (a0..a3 = 0x' + a0 + ' 0x' + a1 + ' 0x' + a2 + ' 0x' + a3 + ')'
        );
      }
    }
  }

  return { handler, reset, state };
}
