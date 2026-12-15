// Kernel HLE para syscalls del Emotion Engine (PS2) con diagnóstico en ExecPS2 y stack seguro.
function createKernel(cpu, log) {
  const state = {
    heapBase: 0x01d05d60,
    heapEnd: 0x01fe0000,
    mainThreadId: 0,
    gsCrt: null
  };

  function reset() {
    state.gsCrt = null;
    state.heapBase = 0x01d05d60;
    state.heapEnd = 0x01fe0000;
    state.mainThreadId = 0;
  }

  function resolveSyscallCode(cp) {
    const v1 = cp.get(3) | 0;
    const a0 = cp.get(4) | 0;
    const raw = v1 !== 0 ? v1 : a0;
    if (raw < 0) return (-raw) & 0xFF;
    return raw & 0xFF;
  }

  function dumpEntryWords(cp, entry) {
    if (!log) return;
    const basePhys = cp.phys(entry);
    if (basePhys + 32 > RAM_SIZE) {
      log('[ExecPS2 code @0x' + hex(entry) + ']: fuera de RAM');
      return;
    }
    const words = [];
    let nonZero = 0;
    for (let i = 0; i < 8; i++) {
      const w = cp.dv.getUint32(basePhys + i * 4, true) >>> 0;
      if (w !== 0) nonZero++;
      words.push('0x' + hex(w));
    }
    log('[ExecPS2 code @0x' + hex(entry) + ']: ' + words.join(' '));
    if (nonZero === 0) {
      log('[AVISO ExecPS2] El destino 0x' + hex(entry) + ' contiene solo ceros; el ELF puede requerir descompresión o un segmento adicional.');
    }
  }

  function handler(cp) {
    const code = resolveSyscallCode(cp);

    switch (code) {
      case 0x02: { // SetGsCrt(interlace, mode, ffmd)
        state.gsCrt = { interlace: cp.get(4), mode: cp.get(5), ffmd: cp.get(6) };
        cp.set(2, 0);
        if (log) log('[syscall 0x02 SetGsCrt] interlace=' + cp.get(4) + ' mode=' + cp.get(5) + ' ffmd=' + cp.get(6));
        break;
      }

      case 0x04: { // Exit(status)
        cp.halted = true;
        cp.haltReason = 'Exit(' + cp.get(4) + ')';
        if (log) log('[syscall 0x04 Exit] status=' + cp.get(4));
        break;
      }

      case 0x07: { // ExecPS2(entry, gp, argc, argv)
        const entry = cp.get(4) >>> 0;
        const gp = cp.get(5);
        const argc = cp.get(6);
        const argv = cp.get(7);

        if (gp) cp.set(28, gp);
        cp.set(6, argc);
        cp.set(7, argv);

        const spPhys = cp.phys(cp.get(29));
        if (!cp.get(29) || spPhys >= RAM_SIZE || spPhys < 0x00100000) {
          cp.set(29, 0x01ff0000);
        }

        if (!cp.get(31)) {
          cp.set(31, entry);
        }

        cp.pc = entry;
        cp.npc = (entry + 4) >>> 0;
        cp.set(2, 0);
        if (log) log('[syscall 0x07 ExecPS2] -> entry = 0x' + hex(entry));
        dumpEntryWords(cp, entry);
        break;
      }

      case 0x2f: { // GetThreadId()
        cp.set(2, state.mainThreadId);
        if (log) log('[syscall 0x2f GetThreadId] -> v0 = 0x' + hex(state.mainThreadId));
        break;
      }

      case 0x32: { // SleepThread()
        cp.set(2, 0x00000002);
        if (log) log('[syscall 0x32 SleepThread] -> v0 = 0x00000002');
        break;
      }

      case 0x3c: { // InitMainThread(gp, stack, stack_size, args, root)
        const stack = cp.get(5) >>> 0;
        const stackSize = cp.get(6) >>> 0;
        if (stack && stackSize) {
          const top = (stack + stackSize) & ~0xF;
          if (cp.phys(top) < RAM_SIZE) cp.set(29, top);
        }
        cp.set(2, 0x01fe0000);
        if (log) log('[syscall 0x3c InitMainThread] -> v0 = 0x01fe0000');
        break;
      }

      case 0x3d: { // InitHeap(heap_start, heap_size)
        const start = cp.get(4) >>> 0;
        const size = cp.get(5) >>> 0;
        if (start) state.heapBase = (start + 0xF) & ~0xF;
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
