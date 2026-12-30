# GameShark2 v12.10

## SIF HLE
- Added system command parsing for `0x80000000` CHANGE_SADDR, `0x80000001` SET_SREG, `0x80000002` INIT_CMD and `0x80000003` RESET_CMD.
- RESET_CMD now resets HLE-side RPC, file descriptor, module allocator and cached sector state while incrementing an IOP generation counter. It does not pretend to execute BIOS/IRX modules.
- INIT_CMD opt=0/1 now records the documented SIFCMD event phases and RPC-ready HLE state.

## Diagnostics
- Added repeated-PC detector with instruction dump, nearby code, selected registers and SIF register snapshots.
- Bumped script cache token to v165.

## Validation
- 28 Node integration tests expected to pass.
- Browser inline JavaScript syntax check.
- No claim of successful commercial ISO boot; the next user log must confirm whether the EE PC leaves the hot loop.
