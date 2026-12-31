# Image session audit

The comparison used package snapshots `269a4f4` and `3e7305d`, the same Core revision `6245d059`, and the same installed dependencies. The separate spinner styling change is outside this comparison. The Windows renderer ran Electron 45.8.2 with 253 active packages, One Day UI and syntax themes, a 1024 × 1402 viewport, device scale 1, soft wrapping enabled and a 6.065 ms idle animation interval. Unfocused launches were discarded.

## Repeated open and close

Run the [session benchmark](README.md#session-and-memory-audit) with `--stress` in a fresh window for each snapshot. Each of six rounds opened 12 documents including one 4K image, made a split, exercised edits and cancellation, and closed the batch. The ranges cover all six samples. Each sample follows two garbage collections.

| Renderer metric                              |          Before |           After |
| -------------------------------------------- | --------------: | --------------: |
| Private memory with the batch open           | 308.9–319.1 MiB | 265.2–278.9 MiB |
| Idle canvas pixels expressed as RGBA storage |       35.36 MiB |           0 MiB |
| DOM listeners with the batch open            |       2757–2761 |       2575–2579 |
| Private memory after closing                 | 232.4–242.8 MiB | 229.0–239.9 MiB |
| DOM nodes after closing                      |            1097 |            1097 |
| DOM listeners after closing                  |            1712 |            1712 |

Both versions released all tracked items, documents, views, image elements, dialogs and workers after an ordinary close. The live memory reduction is consistent with releasing scratch canvases on tab hide. The surface estimate and process memory overlap. A zero idle canvas count in this workload is not a general zero-memory guarantee.

## When another consumer keeps a closed item

Repeat with `--stress --retain-items`. At the sixth close the diagnostic still held 78 items from 72 documents. The old version retained 78 views, 78 image elements and 5855 renderer DOM nodes. The new version retained zero views, zero image elements and 1175 DOM nodes. The 78 additional nodes were empty roots. After releasing the handles both versions returned to 1097 nodes. The closed temporary models previously held 2,343,704 data URL characters in total. The new models held none. This is a count of characters, not a byte measurement.

## Larger workloads

With `--stress --8k --tabs 16 --rounds 2` private memory during both live samples was 375–377 MiB. No tracked objects survived either close.

With `--stress --tabs 16 --rounds 12` the new version exercised 204 pane items including 12 splits, 384 tab activations, 576 edits including undo and redo, 12 cancellations and 12 active preview closures. After each close there were 1097 DOM nodes, 1712 listeners and no surviving tracked objects. From the first to last closed sample the JavaScript heap grew from 53.47 to 54.47 MiB and private memory from 230.59 to 252.76 MiB. These process-wide counters include the harness and unrelated editor caches. They do not measure graphics memory.

## Interaction checks

Garbage collection was not forced during the separate interaction runs. The first 8K file paint took 315–321 ms before and 326–327 ms after in the initial four interleaved launches. The new version still showed a worst interval of about 73 ms during opening. After readiness the next 20 callbacks missed no frames in either version.

The long zoom and pan each missed zero callbacks. After the change the largest pivot error was 0.007 CSS px and the pan ended at the requested position. On the first 8K inversion the main thread spent about 2.3 ms starting a full edit and 2.6 ms starting a selection edit in both versions. Six directional navigation steps showed no empty or mixed image in the sampled frames. Screen capture does not observe every display refresh.

## Follow-up heap inspection

A separate diagnostic used Core `cd28c25b` and 20 rounds of 12 documents. Each round released the item handles before the next checkpoint. Heap snapshots were aggregated in memory after rounds 1, 10 and 20. A final checkpoint followed harness disposal and five seconds of idle time. Snapshot collection itself allocates substantial memory, so compare its heap categories separately from the private memory samples above.

| Closed round | JS heap used | Backing storage | DOM nodes | DOM listeners |
| ------------ | -----------: | --------------: | --------: | ------------: |
| 1            |    53.48 MiB |    14,880,080 B |      1097 |          1712 |
| 10           |    54.22 MiB |    14,880,078 B |      1097 |          1712 |
| 20           |    54.60 MiB |    14,880,078 B |      1097 |          1712 |
| Idle         |    54.48 MiB |    14,880,025 B |      1097 |          1712 |

Between rounds 1 and 20, V8's code category grew by 1,063,012 bytes. Other growing categories included Chromium layout shift records and the diagnostic's weak references. The weak reference count fell from 1120 to 60 after harness disposal. These results explain much of the JS heap change. They do not establish the cause of all native memory growth or rule out leaks in other workloads.

On this Core revision the two baseline 8K file paints took 327 and 333 ms. Both revised paints took about 333 ms. A prototype that delayed loading the filter, geometry and file controllers also took about 333 ms and was discarded. The measurements show no consistent opening speedup.
