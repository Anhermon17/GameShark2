# gen_elf.py — genera test_hilos.elf (PS2 EE, MIPS) sin compilador. Uso: python3 gen_elf.py
import struct
REG = {n: i for i, n in enumerate("zero at v0 v1 a0 a1 a2 a3 t0 t1 t2 t3 t4 t5 t6 t7 s0 s1 s2 s3 s4 s5 s6 s7 t8 t9 k0 k1 gp sp fp ra".split())}
BASE, DATA = 0x100000, 0x100800
code, labels, fix = [], {}, []
def R(op, rs, rt, rd, sa, fn): return (op << 26) | (REG[rs] << 21) | (REG[rt] << 16) | (REG[rd] << 11) | (sa << 6) | fn
def I(op, rs, rt, imm): return (op << 26) | (REG[rs] << 21) | (REG[rt] << 16) | (imm & 0xFFFF)
def emit(x): code.append(x)
def nop(): emit(0)
def label(n): labels[n] = len(code)
def addiu(rt, rs, v): emit(I(9, rs, rt, v))
def li(rt, v): emit(I(0xF, 'zero', rt, v >> 16)); emit(I(0xD, rt, rt, v & 0xFFFF))
def lw(rt, off, rs): emit(I(0x23, rs, rt, off))
def sw(rt, off, rs): emit(I(0x2B, rs, rt, off))
def lq(rt, off, rs): emit(I(0x1E, rs, rt, off))
def sq(rt, off, rs): emit(I(0x1F, rs, rt, off))
def move(rd, rs): emit(R(0, rs, 'zero', rd, 0, 0x21))
def sc(n): addiu('v1', 'zero', n); emit(0x0C)
def bne(rs, rt, n): fix.append((len(code), n, 'b')); emit(I(5, rs, rt, 0)); nop()
def j(n): fix.append((len(code), n, 'j')); emit(2 << 26); nop()

# ── programa principal ──
li('a0', 0); addiu('a1', 'zero', -1); li('a2', 0x20000); sc(0x3C)   # InitMainThread (como crt0)
move('sp', 'v0'); move('s6', 'v0')
li('s0', 0xCAFE0001); li('s1', DATA); addiu('s5', 's1', 0x100)
move('a0', 's1'); sc(0x40); sw('v0', 0x68, 's1'); move('s2', 'v0')   # CreateSema
addiu('a0', 's1', 0x20); sc(0x20); sw('v0', 0x6C, 's1'); move('s3', 'v0')  # CreateThread
move('a0', 's3'); li('a1', 0x12345678); sc(0x22)                      # StartThread(id, arg)
move('a0', 's2'); sc(0x44)                                            # WaitSema: aquí corre el hilo
# 1) el hilo principal conserva sus registros
li('t0', 0xCAFE0001); bne('s0', 't0', 'fail'); bne('sp', 's6', 'fail')
# 2) el hilo recibió el argumento y su gp
lw('t0', 0x60, 's1'); li('t1', 0x12345678); bne('t0', 't1', 'fail')
lw('t0', 0x64, 's1'); li('t1', 0xABCD0000); bne('t0', 't1', 'fail')
# 3) MMI: PADDW con desbordamiento
lq('t2', 0xA0, 's1'); lq('t3', 0xB0, 's1'); emit(R(0x1C, 't2', 't3', 't4', 0, 0x08)); sq('t4', 0xC0, 's1')
lw('t5', 0xC8, 's1'); li('t6', 0x80000000); bne('t5', 't6', 'fail')
lw('t5', 0xC0, 's1'); addiu('t6', 'zero', 11); bne('t5', 't6', 'fail')
# 4) división y trampa TEQ (divisor distinto de cero: no debe saltar)
addiu('t0', 'zero', 100); addiu('t1', 'zero', 7); emit(R(0, 't0', 't1', 'zero', 0, 0x1A))
emit(R(0, 't1', 'zero', 'zero', 0, 0x34) | (7 << 6)); emit(R(0, 'zero', 'zero', 't2', 0, 0x12))
addiu('t3', 'zero', 14); bne('t2', 't3', 'fail')
j('draw')
label('fail'); addiu('t0', 'zero', 0xFF); sw('t0', 0x20, 's5'); sw('zero', 0x24, 's5')   # triángulo rojo
label('draw')
move('t0', 's5'); li('t1', 0x10006000); addiu('t2', 'zero', 28)
label('loop'); lw('t3', 0, 't0'); sw('t3', 0, 't1'); addiu('t0', 't0', 4); addiu('t2', 't2', -1); bne('t2', 'zero', 'loop')
addiu('a0', 'zero', 0); sc(4)                                          # Exit
label('spin'); j('spin')
# ── hilo secundario ──
label('thread')
li('t0', DATA); sw('a0', 0x60, 't0'); sw('gp', 0x64, 't0'); lw('a0', 0x68, 't0')
sc(0x42); sc(0x23)                                                    # SignalSema, ExitThread
nop()

for pos, name, kind in fix:
    t = labels[name]
    code[pos] |= ((t - (pos + 1)) & 0xFFFF) if kind == 'b' else ((BASE + 4 * t) >> 2) & 0x3FFFFFF
img = struct.pack('<%dI' % len(code), *code).ljust(0x800, b'\0')
w = lambda *a: struct.pack('<%dI' % len(a), *a)
data = bytearray(0x300)
data[0:24] = w(0, 1, 0, 0, 0, 0)                                           # semáforo: cuenta 0, máx 1
data[0x20:0x44] = w(0, BASE + 4 * labels['thread'], 0x1C0000, 0x4000, 0xABCD0000, 1, 1, 0, 0)  # hilo
data[0xA0:0xB0] = w(1, 2, 0x7FFFFFFF, 4); data[0xB0:0xC0] = w(10, 20, 1, 40)
data[0x100:0x170] = w(0x8001, 0x20018000, 0x10, 0,  3, 0, 0, 0,  0x00, 0xFF, 0x00, 0x80,   # PRIM, RGBAQ verde
                      0x8003, 0x10018000, 5, 0,  0x640, 0x640, 0, 0,  0x12C0, 0x640, 0, 0,  0xC80, 0x12C0, 0, 0)
seg = img + bytes(data)
elf = b'\x7fELF\1\1\1\0' + b'\0' * 8 + struct.pack('<HHIIIIIHHHHHH', 2, 8, 1, BASE, 52, 0, 0x20924001, 52, 32, 1, 0, 0, 0)
elf += struct.pack('<IIIIIIII', 1, 0x1000, BASE, BASE, len(seg), len(seg), 7, 0x1000)
open('test_hilos.elf', 'wb').write(elf.ljust(0x1000, b'\0') + seg)
print('test_hilos.elf:', len(code), 'instrucciones')
