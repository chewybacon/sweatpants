# @sweatpants/flowmode-runtime

Language-neutral workflow kernel contracts, lifecycle helpers, composition, and inspection.

The [kernel contracts](src/index.ts) identify the program and snapshot format.
Verify the program digest before loading code. Restore only compatible snapshots
from trusted storage. Physical disposal releases compute. Logical cancellation
can suspend while the evaluator runs cleanup.
