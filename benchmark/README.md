# Image interaction benchmark

Run from the Lumine workspace root with the development packages linked. Use a fresh profile and an unused local port. Keep the driven window visible and focused. Leave the mouse and keyboard idle during the run.

```powershell
$env:CI = $null
$env:LUMINE_DEV_MODE = '1'
$env:LUMINE_RESOURCE_PATH = (Resolve-Path .\lumine).Path
$profileDir = Join-Path (Get-Location) ('.dev\image-' + [guid]::NewGuid().ToString('N'))
$port = 39479
node -e "const d = require('./lumine/script/drive'); d.prepareIsolatedHome(process.argv[1]); d.linkDevelopmentPackages(process.argv[1], process.argv[2])" $profileDir "$env:USERPROFILE\.lumine\packages-dev"
if ($LASTEXITCODE) { throw 'Profile setup failed' }
node lumine/script/drive.js launch --fresh --home $profileDir --port $port
if ($LASTEXITCODE) { throw 'Launch failed' }
try {
  .\lem.cmd perf --node image-editor/benchmark/interactions.js --home $profileDir --port $port --check
  if ($LASTEXITCODE) { throw 'Image benchmark failed' }
} finally {
  node lumine/script/drive.js quit --home $profileDir --port $port
  if ($LASTEXITCODE) { throw 'Close failed' }
}
```

Wait for the driven process to exit before removing its scratch profile. Unlink the junctions in the profile's `packages-dev` first. Preserve their targets.

## Workloads

- The default pass uses Chrome DevTools Protocol mouse input over synthetic 3840 × 2160 and 7680 × 4320 images. It sends 24 wheel pulses with a moving pivot, reversing direction every four pulses. The right-button drag starts with a two-pixel move and ends at a new position on release.
- Add `--deep-zoom` to zoom in for 12 pulses and back out for 12. This crosses more raster scales and catches delayed image decoding on the first long gesture. Compare both gesture lengths in fresh windows.
- `--check` fails if the pivot or final drag displacement differs by more than 0.05 CSS pixels, or an input never reaches an updated transform. Omit it to collect a baseline on a revision with known drift.
- Add `--layout` for a separate diagnostic pass with Chromium layout and style counters.
- Replace `--check` with `--open` to measure the first display of a PNG from disk and from a data URL. Add `--8k` for 8K only. The benchmark prepares the image and releases the fixture canvas before timing each open. It creates a temporary file in the isolated profile and removes it after the file watcher closes.
- Use `--source file` or `--source data` to select one source for opening, gestures or filters. For a cold comparison, run `--open --8k --source file` and `--open --8k --source data` in separate fresh windows. The default opening pass tries the file first. Gestures and filters default to data URLs.
- Replace `--check` with `--filters` to apply two inversions, saturation and sharpening to a fully selected 4K image. The pass verifies the displayed sample after each edit. Add `--8k` for an 8K-only run. One uncompressed 8K surface occupies about 127 MiB.
- Use `--filters --partial --8k --source file` to repeat the sequence on a 1024 × 1024 rectangle inside an 8K file. The benchmark checks a pixel inside and another just outside the selection after each edit.
- `--package <checkout>` verifies a different linked checkout when comparing revisions. The profile must already link to it. Restart the driven window for each revision.

## Reading the results

The first JSON line identifies the renderer, appearance, viewport, idle cadence and a digest of the package's code and styles. Keep the same Core revision and dependencies throughout a comparison. Alternate the two package revisions. Record competing processes and compare the reported system CPU usage. Repeat busy trials on a quieter system.

`inputToTransformMs` runs from the timestamp of a trusted event to the next published CSS transform. Inputs coalesced in a frame share that endpoint. `lastInputToRestMs` includes the final easing. `errorPx` measures the worst pivot drift during zoom or the final displacement error after a drag. `frameMs` and `missed` describe animation callbacks relative to the measured cadence. Physical display presentation can follow later.

For opening, `readyMs` measures the first observation of a ready editor with a complete image. `paintMs` uses Chromium's Element Timing entry for the image. Both start at the open request. The frame sample spans opening and the next 20 animation callbacks after readiness. `tail` isolates those last 20 intervals. A change to readiness can move a pause outside this interval. Compare the full sample and `paintMs` as well. Keep cold launches separate from subsequent opens.

For filters, `syncMs` measures the initial call and `displayMs` includes the displayed image's decode. `historyTailMs` measures the additional wait for pending undo encodes after the sequence. Each `history` entry reports its encoded size and format. The `shared` flag identifies the same Blob used for the current display. Count it only once when adding up storage. Timing values have no pass threshold.
