# @sweatpan.ts/protocol-ag-ui

`toAgUiEvents(run.events())` adapts a native chat event stream for an AG-UI consumer. Each subscription tracks its own text boundaries. The adapter emits standard run and text events, a `CUSTOM("chat-view")` snapshot, and open-question interrupts. It does not start the run, retain frames or own cancellation. Resume against the delivered frames, not native event positions.
