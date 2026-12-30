#!/usr/bin/env node
'use strict';

// Pruebas de integración sin dependencias: node tests_node.js
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const assert = require('node:assert/strict');

const root = __dirname;
const sandbox = vm.createContext({
  console,
  Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array,
  Float32Array, Float64Array, DataView, ArrayBuffer, BigInt, Math, Number,
  String, Object, Map, Set, Array, Promise, TextDecoder, TextEncoder,
  performance: { now: () => 0 },
  navigator: { getGamepads: () => [], maxTouchPoints: 0 },
  window: { addEventListener() {}, navigator: { maxTouchPoints: 0 } },
});

const sourceFiles = [
  'r5900.js', 'ps2_mmi.js', 'vu_v12.js', 'kernel_v12.js', 'gs.js',
  'hardware.js', 'iop_hle.js', 'cdvd.js', 'input.js',
];
for (const file of sourceFiles) {
  vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), sandbox, { filename: file });
}

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    process.stdout.write(`OK    ${name}\n`);
  } catch (error) {
    failed++;
    process.stdout.write(`FALLA ${name}: ${error && error.message ? error.message : error}\n`);
  }
}
async function testAsync(name, fn) {
  try {
    await fn();
    passed++;
    process.stdout.write(`OK    ${name}\n`);
  } catch (error) {
    failed++;
    process.stdout.write(`FALLA ${name}: ${error && error.message ? error.message : error}\n`);
  }
}

const evalIn = (code) => vm.runInContext(code, sandbox);
const mipsI = (op, rs, rt, imm = 0) => (((op << 26) | (rs << 21) | (rt << 16) | (imm & 0xFFFF)) >>> 0);
const cop1 = (fmt, ft, fs, fd, fn) => (((0x11 << 26) | (fmt << 21) | (ft << 16) | (fs << 11) | (fd << 6) | fn) >>> 0);

// Conserva compatibilidad con las 18 pruebas originales del navegador.
test('ELF demo: carga el segmento y el entry point', () => {
  const result = evalIn(`(() => { const cpu = new R5900(); const buf = new Uint8Array(${JSON.stringify([...fs.readFileSync(path.join(root, 'juego_demo.elf'))])}); const entry = loadELF(cpu, buf); return [entry, cpu.read32(0x00100000), cpu.steps]; })()`);
  assert.equal(result[0], 0x00100000);
  assert.notEqual(result[1], 0);
  assert.equal(result[2], 0);
});

test('ELF truncado: falla sin borrar RAM', () => {
  const result = evalIn(`(() => { const cpu = new R5900(); cpu.write32(0x200, 0xA1B2C3D4); try { loadELF(cpu, new Uint8Array(60)); return 'no-error'; } catch (e) { return [e.message, cpu.read32(0x200)]; } })()`);
  assert.notEqual(result, 'no-error');
  assert.equal(result[1] >>> 0, 0xA1B2C3D4);
});

test('ELF: rechaza filesz mayor que memsz antes de tocar RAM', () => {
  const file = fs.readFileSync(path.join(root, 'juego_demo.elf'));
  const copy = Buffer.from(file);
  copy.writeUInt32LE(0x2000, 52 + 16); // p_filesz
  copy.writeUInt32LE(0x1000, 52 + 20); // p_memsz
  const result = evalIn(`(() => { const cpu = new R5900(); cpu.write32(0x300, 0x55667788); try { loadELF(cpu, new Uint8Array(${JSON.stringify([...copy])})); return 'no-error'; } catch (e) { return [e.message, cpu.read32(0x300)]; } })()`);
  assert.notEqual(result, 'no-error');
  assert.equal(result[1] >>> 0, 0x55667788);
});

test('ELF: rechaza un entry point fuera de los segmentos cargados', () => {
  const copy = Buffer.from(fs.readFileSync(path.join(root, 'juego_demo.elf')));
  copy.writeUInt32LE(0x00700000, 24); // e_entry fuera del PT_LOAD
  const result = evalIn(`(() => { const cpu = new R5900(); cpu.write32(0x304, 0xCAFEBABE); try { loadELF(cpu, new Uint8Array(${JSON.stringify([...copy])})); return 'no-error'; } catch (e) { return [e.message, cpu.read32(0x304)]; } })()`);
  assert.notEqual(result, 'no-error');
  assert.equal(result[1] >>> 0, 0xCAFEBABE);
});

test('CPU: conserva el delay slot de un branch tomado', () => {
  const result = evalIn(`(() => { const c = new R5900(); c.reset(0x100000); c.write32(0x100000, ${mipsI(0x09,0,8,1)}); c.write32(0x100004, ${mipsI(0x04,8,8,2)}); c.write32(0x100008, ${mipsI(0x09,0,9,2)}); c.write32(0x10000C, ${mipsI(0x09,0,10,3)}); c.write32(0x100010, ${mipsI(0x09,0,11,4)}); c.step(); c.step(); c.step(); c.step(); return [c.get(9),c.get(10),c.get(11),c.pc]; })()`);
  assert.deepEqual(Array.from(result.slice(0, 3)), [2, 0, 4]);
  assert.equal(result[3], 0x100014);
});

test('LL/SC: reserva, almacena y devuelve éxito', () => {
  const result = evalIn(`(() => { const c = new R5900(); c.write32(0x100000, ${mipsI(0x30, 1, 2)}); c.write32(0x100004, ${mipsI(0x38, 1, 2)}); c.write32(0x200000, 0x11223344); c.set(1, 0x200000); c.reset(0x100000); c.set(1, 0x200000); c.step(); c.set(2, 0xAABBCCDD); c.step(); return [c.get(2) >>> 0, c.read32(0x200000) >>> 0]; })()`);
  assert.equal(result[0], 1);
  assert.equal(result[1], 0xAABBCCDD);
});

test('LL/SC: un write intermedio invalida la reserva', () => {
  const result = evalIn(`(() => { const c = new R5900(); c.write32(0x100000, ${mipsI(0x30, 1, 2)}); c.write32(0x100004, ${mipsI(0x38, 1, 2)}); c.write32(0x200000, 0x11); c.reset(0x100000); c.set(1, 0x200000); c.step(); c.write32(0x200000, 0x55); c.set(2, 0x99); c.step(); return [c.get(2), c.read32(0x200000) >>> 0]; })()`);
  assert.equal(result[0], 0);
  assert.equal(result[1], 0x55);
});

test('LLD/SCD: sincronización de 64 bits', () => {
  const result = evalIn(`(() => { const c = new R5900(); c.write32(0x100000, ${mipsI(0x34, 1, 2)}); c.write32(0x100004, ${mipsI(0x3C, 1, 2)}); c.write32(0x200000, 0x89ABCDEF); c.write32(0x200004, 0x01234567); c.reset(0x100000); c.set(1, 0x200000); c.step(); c.set64(2, 0xFEDCBA9876543210n); c.step(); return [c.get(2), c.read32(0x200000) >>> 0, c.read32(0x200004) >>> 0]; })()`);
  assert.equal(result[0], 1);
  assert.equal(result[1], 0x76543210);
  assert.equal(result[2], 0xFEDCBA98);
});

test('CPU SLTU64: comparación sin signo devuelve 1 para 0x01... < 0x0F...', () => {
  const result = evalIn(`(() => { const c=new R5900(); c.set64(2,0x01ab07a179cf1000n); c.set64(17,0x0fffffffffffffffn); c.special(0x0051102b,0,2,0,c.get(2),c.get(17)); return c.get(2); })()`);
  assert.equal(result, 1);
});

test('SIF DMA: SifDmaStat devuelve negativo al completar', () => {
  const result = evalIn(`(() => { const c=new R5900(); const k=createKernel(c,()=>{}); c.set(3,0x77); c.set(4,0x1000); c.set(5,1); k.handler(c); const id=c.get(2); c.set(3,0x76); c.set(4,id); k.handler(c); return [id,c.get(2)]; })()`);
  assert.deepEqual(Array.from(result), [1, -1]);
});

test('SIF: SifSetDChain habilita canal 5 y SifStopDma lo detiene', () => {
  const result = evalIn(`(() => { const c=new R5900(); const k=createKernel(c,()=>{}); c.set(3,0x78); k.handler(c); const started=k.dmacState().ch[5]; c.set(3,0x6b); k.handler(c); const stopped=k.dmacState().ch[5]; return [started.chcr,started.active,stopped.chcr,stopped.active,c.get(2)]; })()`);
  assert.deepEqual(Array.from(result), [0x184,true,0x84,false,0]);
});

test('IOP HLE: SifDmaStat y SifStopDma llegan al kernel en vez de ignorarse', () => {
  const result = evalIn(`(() => { const c=new R5900(); const k=createKernel(c,()=>{}); c.syscall=attachIOP(c,k,()=>{}); c.set(3,0x77); c.set(4,0x1000); c.set(5,1); c.syscall(c); const id=c.get(2); c.set(3,0x76); c.set(4,id); c.syscall(c); const status=c.get(2); c.set(3,0x78); c.syscall(c); c.set(3,0x6b); c.syscall(c); return [id,status,k.dmacState().ch[5].active,k.state().hwStats.sifDChainStops]; })()`);
  assert.deepEqual(Array.from(result), [1, -1, false, 1]);
});

test('IOP HLE: RESET_CMD reinicia servicios y INIT_CMD opt=1 marca evento RPC', () => {
  const result = evalIn(`(() => {
    const c = new R5900(); const k = createKernel(c, () => {}); c.syscall = attachIOP(c, k, () => {});
    const d = 0x1000, resetPkt = 0x2000, initPkt = 0x3000;
    c.write32(d, resetPkt); c.write32(d+4, 0); c.write32(d+8, 104); c.write32(d+12, 0x44);
    c.write32(resetPkt, 104); c.write32(resetPkt+4, 0); c.write32(resetPkt+8, 0x80000003); c.write32(resetPkt+12, 0);
    c.write32(resetPkt+16, 0); c.write32(resetPkt+20, 0);
    c.set(3, 0x77); c.set(4, d); c.set(5, 1); c.syscall(c);
    const afterReset = k.state().iopHle.bootState;
    c.write32(d, initPkt); c.write32(d+4, 0); c.write32(d+8, 16); c.write32(d+12, 0x44);
    c.write32(initPkt, 16); c.write32(initPkt+4, 0); c.write32(initPkt+8, 0x80000002); c.write32(initPkt+12, 1);
    c.set(3, 0x77); c.set(4, d); c.set(5, 1); c.syscall(c);
    const h = k.state().iopHle;
    return [k.state().iopResetRequests, afterReset, h.initOpt1, h.events, h.rpcReady, h.bootState];
  })()`);
  assert.deepEqual(Array.from(result), [1, 'reset-requested-no-bios-or-irx', 1, 0x800, true, 'sifrpc-init-signalled-hle']);
});

test('SIF: los registros de software y hardware no colisionan', () => {
  const result = evalIn(`(() => { const c=new R5900(); const k=createKernel(c,()=>{}); c.set(3,0x79); c.set(4,0x80000001|0); c.set(5,0x12345678); k.handler(c); c.set(3,0x7A); c.set(4,0x80000001|0); k.handler(c); const sys=c.get(2)>>>0; c.set(3,0x79); c.set(4,4); c.set(5,0x10000); k.handler(c); c.set(3,0x7A); c.set(4,4); k.handler(c); return [sys,c.get(2)>>>0]; })()`);
  assert.deepEqual(Array.from(result), [0x12345678, 0x70000]);
});

test('GIF: el monitor cuenta palabras, QW y tags', () => {
  const result = evalIn(`(() => { GS.width=8; GS.height=8; GS.framebuffer=new Uint32Array(64); GS.resetState(); [0x8000,0,0,0].forEach(w=>GS.writeGif(0x60,w)); return [GS.telemetry.gifWords,GS.telemetry.gifQwords,GS.telemetry.gifTags]; })()`);
  assert.deepEqual(Array.from(result), [4,1,1]);
});

test('COP1 ROUND.W.S usa redondeo al par', () => {
  const result = evalIn(`(() => { const c = new R5900(); c.fpr[1] = 2.5; c.write32(0x100000, ${cop1(0x10, 0, 1, 3, 0x0C)}); c.reset(0x100000); c.fpr[1] = 2.5; c.step(); const a = c.fpi[3]; c.pc = 0x100000; c.npc = 0x100004; c.fpr[1] = 3.5; c.step(); return [a, c.fpi[3]]; })()`);
  assert.equal(result[0], 2);
  assert.equal(result[1], 4);
});

test('COP1 SQRT.S no convierte negativos en positivos', () => {
  const result = evalIn(`(() => { const c = new R5900(); c.write32(0x100000, ${cop1(0x10, 0, 1, 3, 0x04)}); c.reset(0x100000); c.fpr[1] = -4; c.step(); return Number.isNaN(c.fpr[3]); })()`);
  assert.equal(result, true);
});

test('PAD hardware usa el mismo mapeo del teclado', () => {
  const result = evalIn(`(() => { const p = new PS2Hardware(); p.keysDown.add('KeyA'); p.keysDown.add('KeyS'); p.keysDown.add('Digit1'); return p.getPadButtonsMask(); })()`);
  assert.equal(result, ((~(0x8000 | 0x1000 | 0x0100)) & 0xFFFF));
});

test('GS: alpha se interpola por vértice', () => {
  const result = evalIn(`(() => { GS.width = 32; GS.height = 32; GS.framebuffer = new Uint32Array(1024); GS.resetState(); GS.scissorX2 = 31; GS.scissorY2 = 31; GS.primType = 3; GS.iip = 1; GS.curColor = [255,0,0,0]; GS.pushVertex(4<<4,4<<4); GS.curColor = [0,255,0,64]; GS.pushVertex(24<<4,4<<4); GS.curColor = [0,0,255,128]; GS.pushVertex(4<<4,24<<4); return (GS.framebuffer[8*32+8] >>> 24) & 255; })()`);
  assert.ok(result > 0 && result < 128, `alpha interpolado fuera de rango: ${result}`);
});

test('DMAC→VIF1 MPG: copia microinstrucciones a la memoria VU1', () => {
  const result = evalIn(`(() => { VU1.init(true, () => {}); const c = new R5900(); const k = createKernel(c, () => {}); const p = 0x100000; c.write32(p, 0x4A010002); c.write32(p+4, 0x11223344); c.write32(p+8, 0xAABBCCDD); c.write32(p+12, 0); c.write32(0x10009010, p); c.write32(0x10009020, 1); c.write32(0x10009000, 0x100); return [VU1.microDv.getUint32(16, true), VU1.microDv.getUint32(20, true), k.dmacState().ch[1].active, k.dmacState().stat]; })()`);
  assert.deepEqual(Array.from(result), [0x11223344, 0xAABBCCDD, false, 2]);
});

test('DMAC: detiene transferencias con direcciones fuera de RAM', () => {
  const result = evalIn(`(() => { const c = new R5900(); const k = createKernel(c, () => {}); c.write32(0x10009010, 0x01FFFFF0); c.write32(0x10009020, 2); c.write32(0x10009000, 0x100); return [k.dmacState().ch[1].active, k.dmacState().stat]; })()`);
  assert.deepEqual(Array.from(result), [false, 2]);
});

function makeIso(sectorSize = 2048, dataOffset = 0) {
  const sectors = 40;
  const raw = Buffer.alloc(sectors * sectorSize);
  const putSector = (lba, data) => {
    const base = lba * sectorSize + dataOffset;
    Buffer.from(data).copy(raw, base, 0, Math.min(2048, data.length));
    if (sectorSize === 2352) raw[lba * sectorSize + 15] = dataOffset === 16 ? 1 : 2;
  };
  const rec = (lba, size, flags, nameByteArray) => {
    const name = Buffer.from(nameByteArray);
    const len = 33 + name.length + (name.length % 2 === 0 ? 1 : 0);
    const b = Buffer.alloc(len);
    b[0] = len;
    b.writeUInt32LE(lba, 2); b.writeUInt32BE(lba, 6);
    b.writeUInt32LE(size, 10); b.writeUInt32BE(size, 14);
    b[25] = flags; b[28] = 1; b[30] = 1;
    b[32] = name.length; name.copy(b, 33);
    return b;
  };
  const pvd = Buffer.alloc(2048);
  pvd[0] = 1; pvd.write('CD001', 1, 'ascii'); pvd[6] = 1;
  rec(20, 2048, 2, [0]).copy(pvd, 156);
  putSector(16, pvd);
  const dir = Buffer.alloc(2048);
  let offset = 0;
  for (const r of [rec(20, 2048, 2, [0]), rec(20, 2048, 2, [1]), rec(21, 32, 0, Buffer.from('SYSTEM.CNF;1', 'ascii'))]) {
    r.copy(dir, offset); offset += r.length;
  }
  putSector(20, dir);
  const cnf = Buffer.from('BOOT2 = cdrom0:\\SLUS_123.45;1\n', 'ascii');
  putSector(21, cnf);
  return {
    name: sectorSize === 2048 ? 'synthetic.iso' : 'synthetic.bin',
    size: raw.length,
    slice(start, end) {
      const copy = Buffer.from(raw.subarray(start, end));
      return { arrayBuffer: async () => Uint8Array.from(copy).buffer };
    },
  };
}

test('Integración juego_demo.elf: CPU, kernel y GS avanzan sin excepción', () => {
  const bytes = [...fs.readFileSync(path.join(root, 'juego_demo.elf'))];
  const result = evalIn(`(() => { const cpu=new R5900(); VU0.init(false,()=>{}); VU1.init(true,()=>{}); GS.width=640; GS.height=448; GS.framebuffer=new Uint32Array(640*448); GS.vram=new Uint32Array(1<<20); GS.resetState(); const k=createKernel(cpu,()=>{}); cpu.syscall=attachIOP(cpu,k,()=>{}); loadELF(cpu,new Uint8Array(${JSON.stringify(bytes)})); k.run(500000); return [cpu.halted, k.state().vsync, GS.primCount]; })()`);
  assert.equal(result[0], false);
  assert.ok(result[1] >= 2);
  assert.ok(result[2] > 0);
});

test('Integración test_hilos.elf: ejecuta y termina el programa de prueba', () => {
  const bytes = [...fs.readFileSync(path.join(root, 'test_hilos.elf'))];
  const result = evalIn(`(() => { const cpu=new R5900(); VU0.init(false,()=>{}); VU1.init(true,()=>{}); GS.width=640; GS.height=448; GS.framebuffer=new Uint32Array(640*448); GS.vram=new Uint32Array(1<<20); GS.resetState(); const k=createKernel(cpu,()=>{}); cpu.syscall=attachIOP(cpu,k,()=>{}); loadELF(cpu,new Uint8Array(${JSON.stringify(bytes)})); k.run(10000); return [cpu.halted, k.state().threads.size, k.state().semas.size]; })()`);
  assert.equal(result[0], true);
  assert.ok(result[1] >= 1);
  assert.ok(result[2] >= 1);
});

test('Integración test_vsync.elf: genera VSync e interrupciones', () => {
  const bytes = [...fs.readFileSync(path.join(root, 'test_vsync.elf'))];
  const result = evalIn(`(() => { const cpu=new R5900(); VU0.init(false,()=>{}); VU1.init(true,()=>{}); GS.width=640; GS.height=448; GS.framebuffer=new Uint32Array(640*448); GS.vram=new Uint32Array(1<<20); GS.resetState(); const k=createKernel(cpu,()=>{}); cpu.syscall=attachIOP(cpu,k,()=>{}); loadELF(cpu,new Uint8Array(${JSON.stringify(bytes)})); k.run(500000); return [k.state().vsync,k.state().intr,cpu.halted]; })()`);
  assert.ok(result[0] >= 2);
  assert.ok(result[1] & 4);
  assert.equal(result[2], false);
});

(async () => {
  await testAsync('CDVD ISO cocida: detecta directorio y lee SYSTEM.CNF', async () => {
    const file = makeIso(2048, 0);
    sandbox.__FILE__ = file;
    const actual = await evalIn(`(async () => { await CDVD.loadISO(__FILE__, () => {}); const d = await CDVD.preload('SYSTEM.CNF'); return [CDVD.sectorSize, CDVD.dataOffset, CDVD.files.has('SYSTEM.CNF'), new TextDecoder().decode(d)]; })()`);
    assert.deepEqual(Array.from(actual.slice(0, 3)), [2048, 0, true]);
    assert.match(actual[3], /BOOT2/);
  });

  await testAsync('CDVD BIN Mode 1: lee el payload desde +16 en cada sector', async () => {
    sandbox.__FILE__ = makeIso(2352, 16);
    const result = await evalIn(`(async () => { await CDVD.loadISO(__FILE__, () => {}); const d = await CDVD.readSector(20); return [CDVD.sectorSize, CDVD.dataOffset, d[0], d[1], d[2]]; })()`);
    assert.deepEqual(Array.from(result), [2352, 16, 34, 0, 20]);
    const txt = await evalIn(`(async () => new TextDecoder().decode(await CDVD.preload('SYSTEM.CNF')))()`);
    assert.match(txt, /BOOT2/);
  });

  await testAsync('CDVD BIN Mode 2 Form 1: lee el payload desde +24', async () => {
    sandbox.__FILE__ = makeIso(2352, 24);
    const result = await evalIn(`(async () => { await CDVD.loadISO(__FILE__, () => {}); const d = await CDVD.preload('SYSTEM.CNF'); return [CDVD.sectorSize, CDVD.dataOffset, new TextDecoder().decode(d)]; })()`);
    assert.deepEqual(Array.from(result.slice(0, 2)), [2352, 24]);
    assert.match(result[2], /BOOT2/);
  });

  await testAsync('CDVD admite lecturas SIF superiores a 2048 sectores', async () => {
    const sectors = 2052, bytes = Buffer.alloc(sectors * 2048);
    const file = {
      name: 'large.iso', size: bytes.length,
      slice(start, end) {
        const copy = Buffer.from(bytes.subarray(start, end));
        return { arrayBuffer: async () => Uint8Array.from(copy).buffer };
      },
    };
    sandbox.__FILE__ = file;
    const length = await evalIn(`(async () => { CDVD.file = __FILE__; CDVD.size = __FILE__.size; CDVD.sectorSize = 2048; CDVD.dataOffset = 0; CDVD.cache.clear(); const d = await CDVD.readSectorsSafe(0, 2050); return d ? d.byteLength : 0; })()`);
    assert.equal(length, 2050 * 2048);
  });

  process.stdout.write(`\n${passed} correctas · ${failed} fallidas\n`);
  if (failed) process.exitCode = 1;
})();
