# LLVM contrast: executable evidence

Repeated generator return can abandon a suspended cleanup. The native probe
checks that difference from durable cancellation. LLVM coroutine frames alone
do not provide portable checkpoints.

## Reproduce (Linux x64, Node 24+, GCC)

Install scriptc 0.3.6 in an isolated temporary directory, then copy `probe.ts`
there. Its normal installation script prepares its bundled native toolchain.

```sh
scriptc build probe.ts --emit llvm -o probe.ll
scriptc build probe.ts --emit obj --print native-link-info -o probe.o > link-info.json
node probe.ts
```

Link with the ordered objects from `link.input_order`, `-pthread`,
`-Wl,--gc-sections`, and each library in `link.system_libraries` as `-lNAME`.
The emitted target is already x86_64 Linux; omit clang's `-target` pair when
using GCC as the linker driver. Run the binary and compare its stdout with Node.
