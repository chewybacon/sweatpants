import type { Operation } from "@standard-durability/core";
import {
  cellHandle,
  createCellGuest,
  orElse,
  readOnlyCell,
  retry,
  type CellGuestInstruction,
  type CellRef,
  type ReadableCell,
  type Tx,
  type WritableCell,
} from "@sweatpan.ts/durable/cells";

// ReadableCell cannot write or close.
declare const ro: ReadableCell<number>;
// @ts-expect-error ReadableCell has no write method
ro.write(1);
// @ts-expect-error Handles never expose release/close authority
ro.close();

// WritableCell cannot close either; ownership belongs exclusively to logical scope.
declare const rw: WritableCell<number>;
// @ts-expect-error WritableCell has no close method
rw.close();

// Reattaching by ref preserves read-only vs read-write typing.
declare const ref: CellRef;
const ro2: ReadableCell<string> = readOnlyCell<string>(ref);
const rw2: WritableCell<string> = cellHandle<string>(ref);
void ro2;
void rw2;

// retry() and cell.read()/write() yield TxInstruction, not CellGuestInstruction.
// A guest body cannot directly yield retry() outside atomic(...).
createCellGuest(function* (): Operation<void, CellGuestInstruction> {
  // @ts-expect-error retry() is only valid inside atomic(...)
  yield* retry();
});

createCellGuest(function* (cells): Operation<void, CellGuestInstruction> {
  const c = yield* cells.createCell(0);
  // @ts-expect-error cell.read() yields TxInstruction; use cells.read(c) or cells.atomic(...)
  yield* c.read();
});

// Valid transactional composition infers union return type in orElse.
const validTx: Tx<number | string> = orElse(
  function* () {
    const n = yield* ro.read();
    if (n === 0) {
      return yield* retry();
    }
    return n;
  },
  function* () {
    if (yield* ro2.closed()) {
      return "closed";
    }
    return yield* ro2.read();
  },
);
void validTx;
