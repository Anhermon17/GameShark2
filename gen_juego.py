# gen_juego.py — genera juego_demo.elf: un cuadrado que se mueve con la cruceta, sincronizado con el VSync.
# Lee el mando del buzón que el kernel escribe en RAM (0x400: cuadro, 0x404: botones, 0x408: ejes). Uso: python3 gen_juego.py
exec(open('gen_elf.py').read().split('# ── programa principal ──')[0])
def beq(rs, rt, n): fix.append((len(code), n, 'b')); emit(I(4, rs, rt, 0)); nop()
def andi(rt, rs, v): emit(I(0xC, rs, rt, v))
def slti(rt, rs, v): emit(I(0xB, rs, rt, v))
def sll(rd, rt, sa): emit(R(0, 'zero', rt, rd, sa, 0))
emit(2 << 26); fix.append((0, 'main', 'j')); nop()
label('handler'); li('t0', DATA); lw('a0', 0x68, 't0'); sc(0x43); emit(R(0, 'ra', 'zero', 'zero', 0, 8)); nop()
label('main')
li('a0', 0); addiu('a1', 'zero', -1); li('a2', 0x20000); sc(0x3C); move('sp', 'v0')
li('s1', DATA); addiu('s5', 's1', 0x100); li('s4', 0x400)
move('a0', 's1'); sc(0x40); sw('v0', 0x68, 's1'); move('s2', 'v0')
addiu('a0', 'zero', 2); li('a1', BASE + 4 * labels['handler']); addiu('a2', 'zero', -1); addiu('a3', 'zero', 0); sc(0x10)
addiu('a0', 'zero', 2); sc(0x14)
addiu('s6', 'zero', 300); addiu('s7', 'zero', 200)                      # posición inicial
label('frame'); move('a0', 's2'); sc(0x44); lw('t0', 4, 's4')           # esperar el VSync y leer los botones
for mask, reg, d in [(0x20, 's6', 4), (0x80, 's6', -4), (0x40, 's7', 4), (0x10, 's7', -4)]:
    andi('t1', 't0', mask); beq('t1', 'zero', 'n%d' % mask); addiu(reg, reg, d); label('n%d' % mask)
for reg, mx in [('s6', 600), ('s7', 416)]:                              # límites de la pantalla
    slti('t1', reg, 0); beq('t1', 'zero', 'a' + reg); addiu(reg, 'zero', 0); label('a' + reg)
    slti('t1', reg, mx + 1); bne('t1', 'zero', 'b' + reg); addiu(reg, 'zero', mx); label('b' + reg)
sll('t1', 's6', 4); sw('t1', 0x60, 's5'); sll('t1', 's7', 4); sw('t1', 0x64, 's5')
addiu('t2', 's6', 32); sll('t1', 't2', 4); sw('t1', 0x70, 's5'); addiu('t2', 's7', 32); sll('t1', 't2', 4); sw('t1', 0x74, 's5')
move('t0', 's5'); li('t1', 0x10006000); addiu('t2', 'zero', 32)
label('loop'); lw('t3', 0, 't0'); sw('t3', 0, 't1'); addiu('t0', 't0', 4); addiu('t2', 't2', -1); bne('t2', 'zero', 'loop')
j('frame')
for pos, name, kind in fix:
    t = labels[name]; code[pos] |= ((t - (pos + 1)) & 0xFFFF) if kind == 'b' else ((BASE + 4 * t) >> 2) & 0x3FFFFFF
img = struct.pack('<%dI' % len(code), *code).ljust(0x800, b'\0')
w = lambda *a: struct.pack('<%dI' % len(a), *a)
data = bytearray(0x300); data[0:24] = w(0, 1, 0, 0, 0, 0)
data[0x100:0x180] = w(0x8001, 0x70000000, 0x5515510, 0, 6, 0, 0, 0, 0x10, 0x10, 0x40, 0x80, 0, 0, 0, 0, 0x2800, 0x1C00, 0, 0,
                      0xFF, 0xC0, 0x20, 0x80, 0, 0, 0, 0, 0, 0, 0, 0)   # fondo azul oscuro + cuadrado naranja (32x32)
seg = img + bytes(data)
elf = b'\x7fELF\1\1\1\0' + b'\0' * 8 + struct.pack('<HHIIIIIHHHHHH', 2, 8, 1, BASE, 52, 0, 0x20924001, 52, 32, 1, 0, 0, 0)
elf += struct.pack('<IIIIIIII', 1, 0x1000, BASE, BASE, len(seg), len(seg), 7, 0x1000)
open('juego_demo.elf', 'wb').write(elf.ljust(0x1000, b'\0') + seg)
print('juego_demo.elf:', len(code), 'instrucciones')
