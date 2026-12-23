# gen_vsync.py — genera test_vsync.elf: handler de interrupción VBLANK + espera de 5 cuadros. Uso: python3 gen_vsync.py
exec(open('gen_elf.py').read().split('# ── programa principal ──')[0])   # reutiliza el mini-ensamblador
def slti(rt, rs, v): emit(I(0xB, rs, rt, v))
emit(2 << 26); fix.append((0, 'main', 'j')); nop()                      # entrada: saltar a main
label('handler')                                                        # a0 = causa
li('t0', DATA); lw('t1', 0x70, 't0'); addiu('t1', 't1', 1); sw('t1', 0x70, 't0'); sw('a0', 0x74, 't0')
lw('a0', 0x68, 't0'); sc(0x43); emit(R(0, 'ra', 'zero', 'zero', 0, 8)); nop()   # iSignalSema; jr ra
label('main')
li('a0', 0); addiu('a1', 'zero', -1); li('a2', 0x20000); sc(0x3C); move('sp', 'v0')
li('s1', DATA); addiu('s5', 's1', 0x100)
move('a0', 's1'); sc(0x40); sw('v0', 0x68, 's1'); move('s2', 'v0')       # CreateSema
addiu('a0', 'zero', 2); li('a1', BASE + 4 * labels['handler']); addiu('a2', 'zero', -1); addiu('a3', 'zero', 0); sc(0x10)  # AddIntcHandler(VBLANK_START)
addiu('a0', 'zero', 2); sc(0x14)                                         # EnableIntc
addiu('s3', 'zero', 5)
label('esperar'); move('a0', 's2'); sc(0x44); addiu('s3', 's3', -1); bne('s3', 'zero', 'esperar')
lw('t0', 0x70, 's1'); slti('t2', 't0', 5); bne('t2', 'zero', 'fail')    # el handler corrió al menos 5 veces
lw('t0', 0x74, 's1'); addiu('t1', 'zero', 2); bne('t0', 't1', 'fail')   # y recibió la causa 2
j('draw')
label('fail'); addiu('t0', 'zero', 0xFF); sw('t0', 0x20, 's5'); sw('zero', 0x24, 's5')
label('draw'); move('t0', 's5'); li('t1', 0x10006000); addiu('t2', 'zero', 28)
label('loop'); lw('t3', 0, 't0'); sw('t3', 0, 't1'); addiu('t0', 't0', 4); addiu('t2', 't2', -1); bne('t2', 'zero', 'loop')
addiu('a0', 'zero', 0); sc(4)
label('spin'); j('spin')
for pos, name, kind in fix:
    t = labels[name]; code[pos] |= ((t - (pos + 1)) & 0xFFFF) if kind == 'b' else ((BASE + 4 * t) >> 2) & 0x3FFFFFF
img = struct.pack('<%dI' % len(code), *code).ljust(0x800, b'\0')
w = lambda *a: struct.pack('<%dI' % len(a), *a)
data = bytearray(0x300); data[0:24] = w(0, 1, 0, 0, 0, 0)
data[0x100:0x170] = w(0x8001, 0x20018000, 0x10, 0, 3, 0, 0, 0, 0x00, 0xFF, 0x00, 0x80,
                      0x8003, 0x10018000, 5, 0, 0x640, 0x640, 0, 0, 0x12C0, 0x640, 0, 0, 0xC80, 0x12C0, 0, 0)
seg = img + bytes(data)
elf = b'\x7fELF\1\1\1\0' + b'\0' * 8 + struct.pack('<HHIIIIIHHHHHH', 2, 8, 1, BASE, 52, 0, 0x20924001, 52, 32, 1, 0, 0, 0)
elf += struct.pack('<IIIIIIII', 1, 0x1000, BASE, BASE, len(seg), len(seg), 7, 0x1000)
open('test_vsync.elf', 'wb').write(elf.ljust(0x1000, b'\0') + seg)
print('test_vsync.elf:', len(code), 'instrucciones')
