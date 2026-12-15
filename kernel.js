// Kernel HLE del EE con scheduler cooperativo y hardware simulado.
const SYSCALL_NAMES = {
  0x01: 'ResetEE', 0x02: 'SetGsCrt', 0x04: 'Exit', 0x06: 'LoadExecPS2', 0x07: 'ExecPS2',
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

const HW = {
  T0_COUNT: 0x00000, T0_MODE: 0x00010, T0_COMP: 0x00020, T0_HOLD: 0x00030,
  T1_COUNT: 0x00800, T1_MODE: 0x00810, T1_COMP: 0x00820, T1_HOLD: 0x00830,
  T2_COUNT: 0x01000, T2_MODE: 0x01010, T2_COMP: 0x01020, T2_HOLD: 0x01030,
  T3_COUNT: 0x01800, T3_MODE: 0x01810, T3_COMP: 0x01820, T3_HOLD: 0x01830,
  INTC_STAT: 0x0F000, INTC_MASK: 0x0F010,
  DMAC_CTRL: 0x10000, DMAC_STAT: 0x10010, DMAC_PCR: 0x10020, DMAC_SQWC: 0x10030,
  DMAC_RBSR: 0x10040, DMAC_RBOR: 0x10050, DMAC_STADR: 0x10060,
  DMAC_CH0: 0x10080,
  VIF0_STAT: 0x03800, VIF1_STAT: 0x03C00,
  GIF_STAT: 0x03000, GIF_TAG0: 0x03010, GIF_TAG1: 0x03020, GIF_CNT: 0x03030, GIF_P3CNT: 0x03040,
  GS_PMODE: 0x12000, GS_SMODE1: 0x12010, GS_SMODE2: 0x12020, GS_SRFSM: 0x12030,
  GS_DISPFB1: 0x12070, GS_DISPLAY1: 0x12080, GS_DISPFB2: 0x12090, GS_DISPLAY2: 0x120A0,
  GS_BGCOLOR: 0x120E0, GS_CSR: 0x12040, GS_IMR: 0x12100,
  SIF_REG: 0x0F200, SIF_MSCOM: 0x0F200, SIF_SMCOM: 0x0F210, SIF_MSFLG: 0x0F220,
  SIF_SMFLG: 0x0F230, SIF_CTRL: 0x0F240, SIF_BD6: 0x0F260,
  SPU2_BASE: 0x1A0000,
  CDVD_BASE: 0x1F4000,
};

function createKernel(cpu, log) {
  const k = {
    sp: 0, heapEnd: 0, imr: 0n, nextId: 1, semas: new Map(), threads: new Map(),
    mainThreadId: 1, currentThread: 1,
    intr: 0, intrMask: 0,
    timers: [{count:0,mode:0,comp:0,hold:0},{count:0,mode:0,comp:0,hold:0},
             {count:0,mode:0,comp:0,hold:0},{count:0,mode:0,comp:0,hold:0}],
    dmacCh: Array.from({length:10}, () => ({madr:0,bcr:0,chcr:0,qwc:0})),
    dmacStat: 0, dmacCtrl: 0,
    gsPmode: 0, gsSmode1: 0, gsSmode2: 0, gsBgcolor: 0, gsCsr: 0, gsImr: 0,
    vif0Stat: 0, vif1Stat: 0, gifStat: 0,
    sifMscom: 0, sifSmcom: 0, sifMsflg: 0, sifSmflg: 0, sifCtrl: 0,
    vsync: 0, onVSync: null,
  };
  const SCHED = { slice: 5000, threads: [], current: null };
  const arg = (i) => cpu.get(4 + i);
  const ret = (v) => cpu.set(2, v);
  const hx = (v) => '0x' + hex(v);
  const word = (addr) => cpu.dv.getInt32(cpu.phys(addr, 4), true);
  const uword = (addr) => cpu.dv.getUint32(cpu.phys(addr, 4), true);

  const hwRead = (off) => cpu.hwDv.getUint32(off & (HW_SIZE - 1), true);
  const hwWrite = (off, v) => cpu.hwDv.setUint32(off & (HW_SIZE - 1), v >>> 0, true);

  function onHwWrite(off, v) {
    off &= (HW_SIZE - 1);
    if (off === HW.INTC_STAT) k.intr &= ~v;
    else if (off === HW.INTC
