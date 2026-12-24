# Windows Hantek scope

This checkout adds a native Windows WinUSB capture path for the Hantek 6022BL.
The USB bridge uses PyUSB and the project-local `libusb-package` DLL. Linux still
captures through the Rust helper, which now takes a separate CH2 range; this fork has
not been run on Linux. The main backend can start on Windows; its POSIX terminal
remains unavailable.

## Start and stop

Use the existing project `.venv`, frontend dependencies, and built `frontend/dist`.
The launcher does not install dependencies or modify system settings.
It requires PowerShell 7 (`pwsh`).

```powershell
./scripts/windows-services.ps1 start
./scripts/windows-services.ps1 status
./scripts/windows-services.ps1 stop
```

Open http://127.0.0.1:5173/ and select WaveForge → Scope. The launcher binds
all services to loopback, records process ownership in ignored `logs/`, and
refuses to take over occupied ports. Pass `-NodePath` if Node is not on PATH.
Stop sends the hardware stop command before exiting.

Install USB bridge requirements in the project venv when preparing a new machine:
`python -m pip install -r server/usb-bridge/requirements.txt`.
The device must use a WinUSB driver, including its firmware-renumerated identity.
Only one application may own the USB device. Do not run sigrok or the vendor app
while the bridge is connected.

## CLI controlling the visible Scope view

Run `./.venv/Scripts/python.exe server/usb-bridge/scope_cli.py --help` for the
actions supported by this checkout. JSON patch examples are below; accepted
values are validated in `frontend/src/plugins/waveforge/scopeSettings.ts`.
The CLI sends commands to the open Scope over the loopback bridge rather than
opening the USB device independently. Check `status` after configuration changes.

```powershell
$python = '.\.venv\Scripts\python.exe'
& $python server/usb-bridge/scope_cli.py status
& $python server/usb-bridge/scope_cli.py run
& $python server/usb-bridge/scope_cli.py single
& $python server/usb-bridge/scope_cli.py sr --output new-trace.sr
& $python server/usb-bridge/scope_cli.py csv --output new-trace.csv
& $python server/usb-bridge/scope_cli.py png --output new-trace.png
& $python server/usb-bridge/scope_cli.py stop
```

Other actions: `autoset`, `force`, `clear`, `reference`, `zero`, `zero-reset`. The view must be open.

`capture` replaces the set → status → run → stop → sr sequence for a fresh SR:

```powershell
& $python server/usb-bridge/scope_cli.py capture --params '{"sampleRate":16000000}' --min-samples 100000 --output new-trace.sr
```

It stops, applies the patch, runs (Run from Stop reconfigures the hardware and discards the old
segment), waits for a retained segment at that rate with at least `--min-samples` samples
(default 10000) and `usbDataLoss` false, stops and saves it. `--allow-loss` accepts a lossy
segment; `--timeout` (default 30 s) bounds the wait, after which it fails and prints the last
segment it saw. Two channels at 24 MSa/s and above, and one channel at 48 MSa/s, always lose
data, so they need `--allow-loss`; without it `capture` fails after about 2 s in which every
retained segment lost data. For CH1 alone at 24 or 30 MSa/s, pass
`"ch2Vertical":{"enabled":false},"math":{"enabled":false}` in `--params`.
AutoSet selects Auto trigger and resumes acquisition to inspect fresh samples
when stopped or single-held. Preset names are entered directly in the toolbar;
the embedded browser does not need to support native JavaScript prompt dialogs.
Preset Export opens editable JSON; Import JSON accepts pasted settings and validates
the complete state before loading it. File download/import remain optional browser
paths. Use the CLI for reliable SR/CSV/PNG files in the local capture directory.
`set` acknowledges a validated React state patch; hardware reconfiguration is
asynchronous. Inspect status and the bridge log after changing hardware ranges
or sample rate. Output files are created exclusively and never overwritten.
CSV/PNG commands return acquisition settings alongside their file metadata.
The underlying WebSocket API uses `scope_control`, `action`, `params`, and `req_id`;
the bridge returns `scope_result` or `usb_error`. Errors are not simulated success.

### CAL check settings

Only with the CH1 tip on CAL, ground clip on GND, and physical probe at 10X:

```powershell
& $python server/usb-bridge/scope_cli.py set --params '{"sampleRate":1000000,"ch1Vertical":{"probe":10,"vDiv":0.5},"horizontal":{"sDiv":0.0002},"trigger":{"level":1.2,"mode":"auto"}}'
```

Expect approximately 1 kHz with this test connection. Choose settings appropriate
to the actual signal for other measurements.

## Per-channel GND zero calibration

Connect the selected probe tip and ground clip to the same physical GND, using
the probe factor, hardware range and sample rate intended for the measurement.
Use DC coupling, Run to acquire fresh GND samples, then Stop. Software GND
coupling only draws a zero line and cannot supply calibration data.

In the right-hand **Zero calibration** panel, check **GND connection confirmed**
and click **Zero CH1** or **Zero CH2**. The equivalent CLI commands are:

```powershell
& $python server/usb-bridge/scope_cli.py zero --params '{"channel":"ch1","groundConfirmed":true}'
& $python server/usb-bridge/scope_cli.py status
& $python server/usb-bridge/scope_cli.py zero-reset --params '{"channel":"ch1"}'
```

Use `ch2` for the other channel. The mean of the retained raw GND samples becomes
that channel's offset in volts at the probe tip. Zero and Reset immediately
reprocess the stopped trace and measurements without acquiring more samples;
repeating Zero does not subtract the previous correction twice. Commands reject
running acquisition, missing/short captures, non-DC captures, changed capture
conditions and missing ground confirmation. Ground confirmation is a statement
about the actual wiring; the software cannot verify it electrically.

Each Zero is saved by the bridge in `../calibration/zero-profiles.json` (outside
the repository), keyed by device model, channel, hardware range, probe factor and
sample rate; a later Zero for the same condition replaces it. On every connect the
Scope reloads the saved profiles and applies the one matching the current
conditions, so a calibration made once for a setting is used again after
closing the page or reconnecting. Reset deletes only the profile for the current
condition. A corrupt profile file is reported, not overwritten.

`status.zeroCalibration` lists the active profile per channel with `capturedAt`
and `origin` (`session` = measured since this connect, `stored` = reloaded,
`replay` = given with `load-sr`); SR exports record the same fields.
`status.zeroActive` indicates whether current conditions match. Changing range,
probe or sample rate switches to the saved profile for the new condition, or to
none; V/div and position changes that leave the hardware range unchanged keep it.
While running, moving a trace far enough changes the range (see Acquisition and
interpretation), so capture GND at the V/div and position the measurement will use.
Moving the trace of a stopped capture keeps its zero. The panel shows the date and asks for a new GND measurement when a
reloaded profile is older than 30 days; it is still applied. A new Zero always
needs a fresh GND capture after connecting, even if an old trace remains.

DC samples are corrected before inversion, bandwidth filtering, measurements,
trigger comparison and Math. CSV and PNG export the displayed result. AC coupling
still removes the mean once. Reset restores nominal DC values. This software
offset correction does not calibrate gain, compensate a probe, improve bandwidth
or write instrument EEPROM. Hardware calibration has not been performed merely
because the offline tests pass.

## Single-segment SR export

Use `sr --output <new-file.sr>` while running or after Stop/Single-held. It saves
the latest retained, contiguous CH1/CH2 samples, including a hidden channel (in
single-channel mode CH2 holds a constant mid-scale placeholder, not a measurement), before
display decimation and software zero correction, AC/GND coupling, inversion, filters, averaging,
Math, or FFT. The exported interval can be longer than the trigger-cropped plot.
Clear or a new Run discards the previous snapshot; a new Run needs fresh samples.
Rate/range/probe changes and dropped frames separate segments. Changing settings
after stopping does not reinterpret the retained capture.

The native sigrok v2 archive stores float32 voltage samples. An extra
`scope-settings.json` entry stores sample count, sample rate, probe factors,
nominal hardware ranges, captured display settings, and `zeroCalibration` profiles
matching the retained capture and current conditions (or null per channel), and
`usbDataLoss` (true, false, or null for captures made before loss detection).
`zeroCorrectionAppliedToSamples` is always false: analog entries remain nominal,
uncorrected voltages. To reconstruct corrected DC values, subtract that channel's
recorded `offsetVolts` once. Sigrok ignores the extra JSON entry and reads the
uncorrected samples. `capturedAt` is the
browser receipt time of the latest packet in UTC, not the first sample's hardware
timestamp. SR command results return this provenance alongside the output path.
Stopped `status.samples` describes the cleared live buffer, not the SR snapshot.

The toolbar **SR** button uses the same snapshot and writer. The bridge creates a
unique file under `../captures/` and shows its full path below the toolbar; no
browser download permission is needed. Both paths reject empty captures and
never overwrite files. No sigrok process or additional USB owner is used to save.

Read an existing file without releasing USB:

```powershell
sigrok-cli -i new-trace.sr --show
```

Direct hardware capture with sigrok remains a separate operation requiring the
bridge to release USB. Saving a snapshot does not provide continuous recording.

## SR replay

**Open SR** (or `load-sr --input <file.sr>`) shows a Scope SR as a held, stopped
capture with its stored settings; acquisition stops first and USB is not used.
Only files with `scope-settings.json` (written by this Scope) are accepted.
The CLI may add `window` (`startS`/`endS` seconds from the first sample, and
`timeZeroS` shown as 0 on the time axis), `zero` (per-channel `offsetVolts`
bound to the file's range, probe and rate) and a `display` settings patch:

```powershell
& $python server/usb-bridge/scope_cli.py load-sr --input new-trace.sr --params '{"window":{"startS":0.004,"endS":0.0049,"timeZeroS":0.0042},"zero":{"ch1":0.2575}}'
& $python server/usb-bridge/scope_cli.py view --params '{"x":[-0.0002,0.0006],"y":[-0.5,4.5]}'
```

`view` sets the plot range as wheel zoom/pan would; `png` accepts the same `x`/`y`
plus `width`/`height` and returns the plot area (`bbox`) and scales. Readouts are
computed from the loaded window, so frequency values of a short window are not
signal measurements; choose the readouts with
`measurements --params '{"ch1":["vpp","vrms"],"ch2":["vpp","vrms"]}'`.
The grid always shows ten divisions per axis, so with the trigger-aligned view
(no `view` override) each division equals the V/div and s/div settings.

Each channel is drawn with its own V/div and position: the screen centre is
position × V/div, so 0 V sits `position` divisions below the centre. A tag on the
left edge marks each enabled channel's 0 V (after zero calibration); a level beyond
the plot holds the tag at that edge, pointing out. The volt axis is labelled for
CH1, Math uses its source A's settings, and the trigger line is drawn in the trigger
source's volts. `view` `y` is in CH1 volts; CH2 and Math zoom and pan by the same
fraction of their own range. To separate two traces, give CH2 a different position,
for example `"ch2Vertical":{"vDiv":1,"position":4.3}` draws CH2 4.8 V below CH1 at
CH1 position −0.5.

## Acquisition and interpretation

- Set the software probe factor to match the physical switch. Each channel gets the
  smallest hardware range (±0.5, ±1, ±2.5 or ±5 V at the input) that covers the volts on
  its screen, from its V/div, position and probe factor. The ranges are centred on 0 V, so
  a trace moved off centre can need a wider range with coarser ADC steps: at 0.5 V/div and
  1X, position 0 uses ±2.5 V and position 3 (up to 4 V) uses ±5 V. A range change restarts
  the capture. SR files record the range used as `hardwareRangesVpp`. An AC coupled channel
  always uses ±5 V, because the DC that software removes still reaches the ADC; AC therefore
  does not give small ripple finer steps.
- Trigger, AC coupling, invert, rejection filters, averaging, and bandwidth limit
  are software operations. The 20 MHz low-pass does not provide an analog
  anti-alias filter. Noise reject ignores trigger-source changes smaller than half a
  division, so a smaller signal does not trigger. External/AC-line triggers are unavailable on this hardware.
- Windows live display uses acknowledged frames. While the view is busy the bridge
  holds up to 512 KB of contiguous samples and sends them as one frame; beyond that
  it drops them and the next frame starts a new segment. It is a segmented live
  preview, not a continuous lossless recording. SR export saves a retained segment
  without filling gaps between segments.
- The 6022BL has no sample memory; the device drops samples whenever USB does not
  drain its few-KB FIFO, and nothing in the data marks the drop. The bridge keeps 8
  bulk transfers queued with WinUSB RAW_IO so USB never idles, and infers loss by
  conservation: elapsed time × rate × 2 bytes against bytes received. A transfer
  whose deficit rises by more than the FIFO plus 0.2 ms of data, judged from the
  least-delayed completions in the 30 ms before and after it, is flagged, kept as
  its own segment and shown as **USB LOSS**; `status.capture` and the SR record
  `usbDataLoss`. Where inside a flagged transfer the samples are missing is not known.
  Measured 2026-11-15 on the CAL square wave on this machine: two channels at
  1–16 MSa/s stay continuous across transfers (200k-sample SRs, no broken
  half-period); USB delivers about 45 MB/s, so two channels at 24 MSa/s (48 MB/s)
  and above lose about 6% or more of the samples and are flagged throughout.
- Firmware: with Hantek's driver installed for the bare device (04B4:602A), Windows
  loads Hantek's stock firmware (bcdDevice 0x0000, strings "ODM"/"Hantek6022BL")
  before the bridge sees the scope. On connect the bridge writes its Ho-Ro firmware
  (bcdDevice 0x0210) into the FX2's RAM; a replug restores the stock firmware, so the
  vendor software keeps working without a driver change. The stock firmware samples
  only at 48/30/24/16/8/4/1 MSa/s and 500/200/100 kSa/s and ignores other rate codes;
  if it is still running, the bridge rejects other rates and single-channel mode.
- Single channel: when CH2 and Math are both off, the page configures `dso_channels: 1`;
  the bridge sends Ho-Ro 0xE4 = 1 so the scope streams CH1 alone (1 byte per sample) and
  pads each sample with a mid-scale CH2 byte, so the page parses one format. Ho-Ro keeps
  the channel count across runs, so every start sends it. Measured 2026-11-15 on the CAL
  wave through Forge: CH1 alone at 16, 24 and 30 MSa/s gave 200k-sample SRs with no
  broken half-period, and 10 s at 30 MSa/s flagged none of 1,141 transfers; 48 MSa/s
  (48 MB/s) stays lossy.
- The live view retains at most 200,000 points and displays at most 200 ms in
  the main plot. Long timebase settings are constrained by those existing limits.
  CSV exports the plotted trace (including display decimation), not every USB byte.
- Raw voltages use nominal upstream ADC scaling; optional GND zero correction
  (stored per condition, see above) applies to the display. No gain or EEPROM
  calibration is written.
  CAL capture demonstrates operation, not instrument accuracy or probe compensation.

## Firmware and USB measurements

Measured 2026-11-15 with one 6022BL on one Windows 11 PC. CH1 was on the CAL output with
the probe at 10X. The CAL period gives the real sample rate. A half-period counts as broken
when its length differs from the median by more than 2%. The raw captures were not kept.

Sample rate by firmware, two channels:

| Rate code sent | Hantek stock firmware (bcdDevice 0x0000) | Ho-Ro firmware (0x0210) |
| --- | --- | --- |
| 1, 4, 8, 16 | 1, 4, 8, 16 MSa/s | 1, 4, 8, 16 MSa/s |
| 10 | 100 kSa/s | 10 MSa/s |
| 2, 3, 5, 6, 12, 15 | ignored; keeps the previous rate | 2, 3, 5, 6, 12, 15 MSa/s |
| 50, 20 | 500, 200 kSa/s | not measured |
| 150, 140, 120, 110 | not measured | 500, 400, 200, 100 kSa/s |
| 105, 102 | ignored; keeps the previous rate | 50, 20 kSa/s |
| 113, 106, 104, 103 | not measured | 128, 64, 40, 32 kSa/s |

ADC readings under the two firmwares agreed within 0.1 count, so changing the firmware
corrects the time axis, not the voltage.

Broken CAL half-periods by read method, two channels, 256 KB per read, 2 s per capture, on
Hantek's stock firmware. The loss depends on the read size: smaller reads leave more gaps, so
compare only figures taken with the same size.

| Rate | One synchronous read at a time | 8 queued reads | 8 queued reads with RAW_IO |
| --- | --- | --- | --- |
| 8 MSa/s | 5.3% | 0.18% | not measured |
| 16 MSa/s | 10.8% | 6.5% | 0% |
| 24 MSa/s | 14.9% | 9.4% | none broken, but every half-period about 6% short |

## Validation

```powershell
./.venv/Scripts/python.exe -m unittest discover -s server/usb-bridge -p 'test_*scope*.py' -v
cd frontend
npm test -- --maxWorkers=1 --minWorkers=1
npm run build
```

Regression tests cover stop RPC completion, trigger phase alignment, peak-detect
timestamps, trigger-aligned averaging, single capture state, CSV columns, signal
processing, scope patches, zero/reset and matching conditions, corrected Single
trigger thresholds, unchanged SR samples and calibration provenance,
XY paths with reversing X, AutoSet after stopping,
preset saving, WinUSB frame layout, and control routing. Mock tests
do not substitute for real hardware tests. Other Forge plugins are outside this
Windows scope repair and require their own device/platform validation.
