import { useRef, useEffect, useCallback, useState } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import type { UsbTransport } from "./UsbTransport";
import type { UsbDataChunk } from "./usbTypes";
import { AcquireToolbar } from "./AcquireToolbar";
import { VerticalPanel } from "./VerticalPanel";
import { HorizontalPanel } from "./HorizontalPanel";
import { TriggerPanel } from "./TriggerPanel";
import { MathPanel } from "./MathPanel";
import { MeasurementBar } from "./MeasurementBar";
import { ScopeStatusBar } from "./ScopeStatusBar";
import { MeasurementsPanel } from "./MeasurementsPanel";
import { CursorsPanel } from "./CursorsPanel";
import type { Measurements, VerticalState, HorizontalState, TriggerState, MathState, MeasurementKey, TraceSnapshot, ScopePreset, Cursor } from "./scopeTypes";
import { ALL_MEASUREMENT_KEYS } from "./scopeTypes";
import { SAMPLE_RATES_DSO, VDIV_STEPS, SDIV_STEPS, formatSDiv, vDivToVpp, inputRangeVpp, sDivToWindowMs } from "./scopeConstants";
import { calcMeasurements, autoset } from "./waveformMath";
import {
  makeDrawTriggerLine, makeDrawPhosphor, makeDrawReference,
  makeDrawCursors, makeDrawZoomBox, makeDrawFftPeaks, makeDrawGroundMarkers,
} from "./canvasOverlays";
import { renderNow, xyPaths, channelRange, setVerticalView } from "./renderEngine";
import { handleAcquireMode } from "./acquireModes";
import { timeAxisValues, freqAxisValues, makeVoltAxisValues, divisionSplits } from "./axisFormatters";
import {
  notifyStarted, notifyStopped, notifySingle, notifyRolling, notifyAveraging,
  notifyConnected, notifyDisconnected, notifyReferenceSaved, notifyReferenceCleared,
  notifyAutoSetDone, notifyAutoSetFailed, notifyPresetSaved, notifyPresetLoaded,
  notifyPresetsImported, notifyPresetDeleted, notifyError,
} from "./scopeToasts";
import { loadPresets, savePresets, createPreset, uniquePresetName, exportPresets, importPresets } from "./scopePresets";
import { exportTraceCsv, exportPlotPng, traceCsv, encodeScopeCapture } from "./scopeExport";
import type { ScopeCapture } from './scopeExport';
import { processChannel, triggerSamples } from "./scopeProcessing";
import { validateScopePatch } from "./scopeSettings";
import {ZeroPanel} from './ZeroPanel';
import {captureZero, estimateZero, selectZero, zeroCondition, zeroMatches, zeroRange, zeroOffset} from './scopeZero';
import type {ScopeChannel, StoredZero, ZeroCalibration, ZeroCalibrations} from './scopeZero';
import {parseScopeSr, replayWindow, replayZero} from './scopeReplay';
import type {ReplayWindow} from './scopeReplay';

/* ── Props ─────────────────────────────────────────────────────────── */
interface Props {
  transport: UsbTransport;
  isActive: boolean;
  connected: boolean;
  resetting?: boolean;
}


// Session-persisted state — survives F5, resets on new tab / hard refresh
const SCOPE_STATE_KEY = "waveforge:scopeState";
// The trigger level is in volts of its source channel, so it is drawn on that channel's scale.
function triggerScaleOf(source: string): string {
  return source === "ch2" ? "y2" : "y";
}
function loadScopeState() {
  try {
    const raw = sessionStorage.getItem(SCOPE_STATE_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch { return null; }
}
function saveScopeState(state: Record<string, unknown>) {
  try { sessionStorage.setItem(SCOPE_STATE_KEY, JSON.stringify(state)); } catch {}
}

// Canvas colours are read once per build, so the plot must rebuild when the skin changes.
function useSkin() {
  const [skin, setSkin] = useState(() => document.documentElement.dataset.skin);
  useEffect(() => {
    const observer = new MutationObserver(() => setSkin(document.documentElement.dataset.skin));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-skin"] });
    return () => observer.disconnect();
  }, []);
  return skin;
}

/* ── Main Component ────────────────────────────────────────────────── */
export function WaveformDsoView({ transport, isActive, connected, resetting }: Props) {
  const plotDivRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<uPlot | null>(null);
  const overviewDivRef = useRef<HTMLDivElement>(null);
  const overviewPlotRef = useRef<uPlot | null>(null);
  const skin = useSkin();

  // Acquire state machine lite
  type AcquireMode = "stopped" | "running" | "single-armed" | "single-held" | "rolling" | "averaging";
  const [acquireMode, setAcquireMode] = useState<AcquireMode>("stopped");
  const acquireModeRef = useRef<AcquireMode>("stopped");
  useEffect(() => { acquireModeRef.current = acquireMode; }, [acquireMode]);

  // Data refs
  // TypeScript 6.0 + @types/react 19 infer function-typed refs as `never`; use any as a workaround.
  const dataOffRef = useRef<any>(null);
  const pushDataRef = useRef<(chunk: UsbDataChunk) => void>(() => {});
  const scopeControlRef = useRef<(action: string, params: Record<string, unknown>) => Promise<unknown>>(async () => { throw new Error('Scope view not ready'); });
  useEffect(() => transport.registerScope((action, params) => scopeControlRef.current(action, params)), [transport]);
  useEffect(() => () => { dataOffRef.current?.(); dataOffRef.current = null; }, []);
  const ch1Buf = useRef<number[]>([]);
  const ch2Buf = useRef<number[]>([]);
  const captureRef = useRef<ScopeCapture | null>(null);
  // A chunk with USB loss is kept as its own segment so clean chunks never join across the gap.
  const segmentLossyRef = useRef(false);
  const [usbDataLoss, setUsbDataLoss] = useState(false);
  // Bumped when a held capture is replaced outside acquisition (SR replay) so it is redrawn.
  const [heldVersion, setHeldVersion] = useState(0);
  const heldRenderedRef = useRef<(() => void) | null>(null);
  const [zeroCalibration, setZeroCalibration] = useState<ZeroCalibrations>({});
  const zeroRef = useRef<ZeroCalibrations>({});
  const freshZeroCaptureRef = useRef(false);
  // Saved GND profiles for the connected model; the active one per channel follows the current settings.
  const [zeroStore, setZeroStore] = useState<StoredZero[]>([]);
  const sessionZeroRef = useRef(new Set<string>());
  // An SR replay brings its own zero; saved profiles take over again on the next Run.
  const [zeroFromReplay, setZeroFromReplay] = useState(false);
  const zeroDevice = () => transport.deviceInfo?.name ?? 'unknown device';
  useEffect(() => {
    // Reload from the bridge on every (re)connect rather than keeping values from another session.
    zeroRef.current = {};
    freshZeroCaptureRef.current = false;
    sessionZeroRef.current.clear();
    setZeroCalibration({});
    setZeroStore([]);
    setZeroFromReplay(false);
    if (!connected) return;
    let current = true;
    transport.loadZeroProfiles(zeroDevice())
      .then(profiles => { if (current) setZeroStore(profiles.map(profile => ({...profile, origin: 'stored'}))); })
      .catch(error => notifyError(`Zero profiles not loaded: ${error instanceof Error ? error.message : String(error)}`));
    return () => { current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, transport]);
  const [lastSrPath, setLastSrPath] = useState<string | null>(null);
  const mathBuf = useRef<number[]>([]);
  const filtRing1 = useRef<number[]>([]);
  const filtRing2 = useRef<number[]>([]);
  const intentionalStopRef = useRef(false);
  const autoSettingRef = useRef(false);
  const startRef = useRef<() => Promise<void>>(async () => {});
  const connectedRef = useRef(connected);
  const wasConnectedRef = useRef(connected);
  useEffect(() => { connectedRef.current = connected; }, [connected]);
  useEffect(() => {
    if (connected && !wasConnectedRef.current) notifyConnected();
    if (!connected && wasConnectedRef.current) notifyDisconnected();
    wasConnectedRef.current = connected;
  }, [connected]);

  // Average mode accumulation
  const avgAccumCount = useRef(0);
  const avgBuf1 = useRef<number[]>([]);
  const avgBuf2 = useRef<number[]>([]);

  // Compatibility shims — old boolean refs mapped to new acquireMode
  // TODO: migrate all references to acquireModeRef directly
  const runningRef = useRef(false);
  const startErrorRef = useRef<string | null>(null); // why the last start failed, for scope_control run
  const pausedRef = useRef(false);
  const singleArmedRef = useRef(false);
  const singleJustTriggeredRef = useRef(false);
  const triggerArmedRef = useRef(true); // for Normal mode: re-arm after signal leaves trigger zone
  const lastTriggerAtRef = useRef(-Infinity);
  // Smart trigger state machine
  const smartStateRef = useRef<"auto" | "locked">("auto");
  const smartTriggerCountRef = useRef(0); // consecutive triggered evaluations in auto sub-state
  const smartMissCountRef = useRef(0);    // consecutive missed triggers in locked sub-state
  const normalMissCountRef = useRef(0);   // consecutive missed triggers in normal mode
  const lastAutoLevelT0Ref = useRef(0);   // last normal-mode auto-level adjustment
  useEffect(() => {
    const mode = acquireModeRef.current;
    runningRef.current = mode !== "stopped" && mode !== "single-held";
    pausedRef.current = false;
    singleArmedRef.current = mode === "single-armed";
    singleJustTriggeredRef.current = false;
  }, [acquireMode]);

  // Load persisted state once on mount
  const persisted = useRef(loadScopeState()).current;

  // Vertical state (new hardware layout)
  const [ch1Vertical, setCh1Vertical] = useState<VerticalState>(
    persisted?.ch1Vertical ?? { enabled: true, vDiv: 0.5, position: 0, coupling: "dc", probe: 1, invert: false, bwLimit: false }
  );
  const [ch2Vertical, setCh2Vertical] = useState<VerticalState>(
    persisted?.ch2Vertical ?? { enabled: true, vDiv: 0.5, position: 0, coupling: "dc", probe: 1, invert: false, bwLimit: false }
  );

  // Horizontal state
  const [horizontal, setHorizontal] = useState<HorizontalState>(
    persisted?.horizontal ?? { sDiv: 0.002, position: 0, acquireMode: "normal", averageCount: 16, rollMode: false }
  );

  // Sync horizontal panel acquire mode to global acquireMode
  useEffect(() => {
    const mode = acquireModeRef.current;
    if (mode === "stopped" || mode === "single-held") return; // don't auto-start
    if (horizontal.rollMode) {
      if (mode !== "rolling") { setAcquireMode("rolling"); notifyRolling(); }
    } else if (horizontal.acquireMode === "average") {
      if (mode !== "averaging") { setAcquireMode("averaging"); notifyAveraging(); }
    } else {
      if (mode !== "running") setAcquireMode("running");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [horizontal.acquireMode, horizontal.rollMode]);

  // Trigger state
  const [trigger, setTrigger] = useState<TriggerState>(
    persisted?.trigger ?? { source: "ch1", level: 0, slope: "rise", mode: "smart", coupling: "dc", holdoff: 0 }
  );

  // Math state
  const [math, setMath] = useState<MathState>(
    persisted?.math ?? { enabled: false, sourceA: "ch1", sourceB: "ch2", op: "add" }
  );

  // Digital phosphor state
  const [phosphorEnabled, setPhosphorEnabled] = useState(persisted?.phosphorEnabled ?? false);
  const phosphorEnabledRef = useRef(phosphorEnabled);
  const [phosphorIntensity, setPhosphorIntensity] = useState(persisted?.phosphorIntensity ?? 0.35);
  const phosphorIntensityRef = useRef(phosphorIntensity);
  const [phosphorTracesCount, setPhosphorTracesCount] = useState(persisted?.phosphorTracesCount ?? 8);
  const phosphorTracesCountRef = useRef(phosphorTracesCount);
  // FFT peak markers
  const [fftPeaksEnabled, setFftPeaksEnabled] = useState(false);
  const fftPeaksEnabledRef = useRef(fftPeaksEnabled);
  useEffect(() => { phosphorEnabledRef.current = phosphorEnabled; }, [phosphorEnabled]);
  useEffect(() => { phosphorIntensityRef.current = phosphorIntensity; }, [phosphorIntensity]);
  useEffect(() => { phosphorTracesCountRef.current = phosphorTracesCount; }, [phosphorTracesCount]);
  useEffect(() => { fftPeaksEnabledRef.current = fftPeaksEnabled; }, [fftPeaksEnabled]);
  // Trace-echo phosphor: ring buffer of recent aligned traces
  const phosphorTraces = useRef<TraceSnapshot[]>([]);
  const forceTriggerRef = useRef<(() => void) | null>(null);
  // Rolling-mode smart lock: auto-capture stable triggered frame
  const rollingTriggerTimes = useRef<number[]>([]);
  const rollingLockedSnap = useRef<TraceSnapshot | null>(null);

  // Derived view mode
  const viewMode = math.enabled && math.op === "fft" ? "fft" : math.enabled && math.op === "xy" ? "xy" : "time";

  // Sample rate (shared)
  const [sampleRate, setSampleRate] = useState(persisted?.sampleRate ?? 4_000_000);

  // The stopped capture on screen, if any; its samples keep the range they were taken on.
  const heldCapture = () => acquireMode === 'stopped' || acquireMode === 'single-held' ? captureRef.current : null;
  useEffect(() => {
    if (zeroFromReplay) return;
    const selected = selectZero(zeroStore, ch1Vertical, ch2Vertical, sampleRate, heldCapture());
    // An unchanged zero must not redraw a stopped capture: that would replace an averaged trace.
    if (JSON.stringify(selected) === JSON.stringify(zeroRef.current)) return;
    zeroRef.current = selected;
    setZeroCalibration(selected);
  }, [zeroStore, zeroFromReplay, ch1Vertical, ch2Vertical, sampleRate, acquireMode]);

  // Named scope presets
  const [presets, setPresets] = useState<ScopePreset[]>(() => loadPresets());
  const [selectedPreset, setSelectedPreset] = useState<string | null>(null);

  // Measurements
  const [ch1Meas, setCh1Meas] = useState<Measurements>({
    vpp: 0, dc: 0, vrms: 0, freq: 0, period: 0,
    riseTime: 0, fallTime: 0, dutyCycle: 0,
    positiveWidth: 0, negativeWidth: 0,
  });
  const [ch2Meas, setCh2Meas] = useState<Measurements>({
    vpp: 0, dc: 0, vrms: 0, freq: 0, period: 0,
    riseTime: 0, fallTime: 0, dutyCycle: 0,
    positiveWidth: 0, negativeWidth: 0,
  });

  // Selected measurement keys to display
  const [ch1MeasKeys, setCh1MeasKeys] = useState<MeasurementKey[]>(["vpp", "freq", "vrms"]);
  const [ch2MeasKeys, setCh2MeasKeys] = useState<MeasurementKey[]>(["vpp", "freq", "vrms"]);

  // Cursors
  const [cursorA, setCursorA] = useState<Cursor | null>(null);
  const [cursorB, setCursorB] = useState<Cursor | null>(null);
  const [cursorsEnabled, setCursorsEnabled] = useState(false);
  const cursorARef = useRef(cursorA);
  useEffect(() => { cursorARef.current = cursorA; }, [cursorA]);
  const cursorBRef = useRef(cursorB);
  useEffect(() => { cursorBRef.current = cursorB; }, [cursorB]);
  const cursorsEnabledRef = useRef(cursorsEnabled);
  useEffect(() => { cursorsEnabledRef.current = cursorsEnabled; plotRef.current?.redraw(false, false); }, [cursorsEnabled]);

  // Reference waveform snapshot
  const referenceSnapRef = useRef<TraceSnapshot | null>(null);
  const [hasRef, setHasRef] = useState(false);

  const measThrottleRef = useRef(0);
  const plotThrottleRef = useRef(0);

  // Trigger line drag state (ref survives across handler re-attachments)
  const isDraggingTriggerRef = useRef(false);
  const isDraggingCursorARef = useRef(false);
  const isDraggingCursorBRef = useRef(false);

  // Derived values for backend
  const vpp = vDivToVpp(ch1Vertical.vDiv);
  const inputVpp1 = inputRangeVpp(ch1Vertical);
  const inputVpp2 = inputRangeVpp(ch2Vertical);
  // Ranges the scope was last configured with; samples are scaled by these.
  const activeRangeRef = useRef({ch1: inputVpp1, ch2: inputVpp2});
  const windowMs = sDivToWindowMs(horizontal.sDiv);

  // Refs for async handlers
  const ch1VerticalRef = useRef(ch1Vertical);
  const ch2VerticalRef = useRef(ch2Vertical);
  const horizontalRef = useRef(horizontal);
  const triggerRef = useRef(trigger);
  const sampleRateRef = useRef(sampleRate);
  // One channel halves the USB load, which keeps CH1 continuous up to 30 MSa/s.
  const dsoChannels: 1 | 2 = !ch2Vertical.enabled && !math.enabled ? 1 : 2;
  const dsoChannelsRef = useRef(dsoChannels);
  dsoChannelsRef.current = dsoChannels;
  const wantedRef = useRef({rate: 0, ch1: 0, ch2: 0, key: ''});
  wantedRef.current = {rate: sampleRate, ch1: inputVpp1, ch2: inputVpp2,
    key: [sampleRate, inputVpp1, inputVpp2, ch1Vertical.probe, ch2Vertical.probe, dsoChannels].join()};
  const restartingRef = useRef(false);
  useEffect(() => { ch1VerticalRef.current = ch1Vertical; }, [ch1Vertical]);
  useEffect(() => { ch2VerticalRef.current = ch2Vertical; }, [ch2Vertical]);
  useEffect(() => { horizontalRef.current = horizontal; }, [horizontal]);
  useEffect(() => { triggerRef.current = trigger; }, [trigger]);
  useEffect(() => {
    sampleRateRef.current = sampleRate;
    // If actively streaming, do a full stop/configure/start cycle so the backend
    // actually applies the new sample rate to the hardware. We must unregister
    // the data handler and set intentionalStopRef before calling transport.stop()
    // to avoid RPC timeouts and auto-restart races.
    if (autoSettingRef.current) {
      console.log("[DSO] sample-rate change skipped: autoset in progress");
      return;
    }
    // A restart in progress picks up the latest settings itself (see below).
    if (dataOffRef.current && !restartingRef.current) {
      restartingRef.current = true;
      const restart = async () => {
        // --- soft stop (same pattern as handleStop) ---
        intentionalStopRef.current = true;
        runningRef.current = false;
        dataOffRef.current?.();
        dataOffRef.current = null;
        ch1Buf.current = [];
        ch2Buf.current = [];
        mathBuf.current = [];
        phosphorTraces.current = [];
        filtRing1.current = [];
        filtRing2.current = [];
        plotThrottleRef.current = 0;
        try { await transport.stop(); } catch { }

        // --- restart with new rate (same pattern as handleRun start) ---
        const wanted = wantedRef.current;
        try {
          await transport.configure({
            mode: "dso",
            sample_rate_hz: wanted.rate,
            sample_width: 8,
            voltage_range: wanted.ch1,
            voltage_range_ch2: wanted.ch2,
            dso_channels: dsoChannelsRef.current,
          });
          // Stop was pressed while restarting
          if (acquireModeRef.current === 'stopped') return;
          activeRangeRef.current = {ch1: wanted.ch1, ch2: wanted.ch2};
          dataOffRef.current = transport.onData(chunk => pushDataRef.current(chunk));
          await transport.start();
          runningRef.current = true;
          setAcquireMode(horizontalRef.current.rollMode ? 'rolling' : horizontalRef.current.acquireMode === 'average' ? 'averaging' : 'running');
          intentionalStopRef.current = false;
        } catch (e) {
          runningRef.current = false;
          if (e instanceof Error && e.message.includes("Not connected")) {
            intentionalStopRef.current = true;
          }
          const msg = e instanceof Error ? e.message : String(e);
          notifyError(`Sample rate change failed: ${msg}`);
          console.warn("[DSO] sample-rate restart failed", e);
          return;
        }
        // The settings changed again while restarting: apply the latest ones.
        if (wantedRef.current.key !== wanted.key) await restart();
      };
      void restart().finally(() => { restartingRef.current = false; });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sampleRate, inputVpp1, inputVpp2, ch1Vertical.probe, ch2Vertical.probe, dsoChannels]);
  // Clear phosphor history when trigger mode changes — old ghosts don't match new mode behavior
  useEffect(() => {
    phosphorTraces.current = [];
  }, [trigger.mode]);
  const mathRef = useRef(math);
  useEffect(() => { mathRef.current = math; }, [math]);

  const renderContext = useCallback((rate: number) => ({
    plotRef, overviewPlotRef,
    viewMode: (mathRef.current.enabled && mathRef.current.op === 'fft' ? 'fft' : mathRef.current.enabled && mathRef.current.op === 'xy' ? 'xy' : 'time') as 'time' | 'fft' | 'xy',
    sampleRateRef: {current:rate}, mathRef, phosphorEnabledRef,
    horizontalRef, triggerRef, ch1VerticalRef, ch2VerticalRef, windowMs,
    phosphorTracesRef: phosphorTraces, plotThrottleRef, forceTriggerRef,
    chunkTimesRef: chunkTimes, renderCountRef: renderCount, renderRateT0Ref: renderRateT0,
  }), [windowMs]);

  // Persist state on changes (survives F5, resets on new tab / hard refresh)
  useEffect(() => {
    saveScopeState({
      ch1Vertical, ch2Vertical, horizontal, trigger, math,
      phosphorEnabled, phosphorIntensity, phosphorTracesCount, sampleRate,
    });
  }, [ch1Vertical, ch2Vertical, horizontal, trigger, math, phosphorEnabled, phosphorIntensity, phosphorTracesCount, sampleRate]);

  // Auto-start when connected and active (skip during parent-initiated reset)
  useEffect(() => {
    if (resetting) return;
    if (connected && isActive && !runningRef.current && !pausedRef.current) {
      // Small debounce to avoid Strict Mode double-mount race
      const t = setTimeout(() => {
        if (connected && isActive && !runningRef.current && !pausedRef.current) {
          void start();
        }
      }, 100);
      return () => clearTimeout(t);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, isActive, resetting]);

  // Build / rebuild uPlot
  const buildPlot = useCallback((container: HTMLDivElement, overviewContainer?: HTMLDivElement) => {
    if (plotRef.current) { plotRef.current.destroy(); plotRef.current = null; }
    if (overviewPlotRef.current) { overviewPlotRef.current.destroy(); overviewPlotRef.current = null; }
    const W = container.offsetWidth || 600;
    const H = container.offsetHeight || 300;

    const mode = viewMode;

    const voltAxisValues = makeVoltAxisValues(vpp);

    // Canvas overlay hooks (factory functions capture latest refs)
    const drawTriggerLine = makeDrawTriggerLine({
      getLevel: () => triggerRef.current.level,
      viewMode: mode,
      getScale: () => triggerScaleOf(triggerRef.current.source),
    });
    const drawGroundMarkers = makeDrawGroundMarkers({
      viewMode: mode,
      getMarkers: () => [
        ...(ch1VerticalRef.current.enabled ? [{ label: "1", color: "#F59E0B", scale: "y" }] : []),
        ...(ch2VerticalRef.current.enabled ? [{ label: "2", color: "#60A5FA", scale: "y2" }] : []),
      ],
    });
    const drawPhosphor = makeDrawPhosphor({
      tracesRef: phosphorTraces,
      enabledRef: phosphorEnabledRef,
      intensityRef: phosphorIntensityRef,
      maxTracesRef: phosphorTracesCountRef,
      rollingTriggerTimesRef: rollingTriggerTimes,
      rollingLockedSnapRef: rollingLockedSnap,
    });
    const drawReference = makeDrawReference({ snapRef: referenceSnapRef });
    const drawCursors = makeDrawCursors({ cursorARef, cursorBRef, enabledRef:cursorsEnabledRef });
    const drawFftPeaks = makeDrawFftPeaks({ enabledRef: fftPeaksEnabledRef });

    const css = getComputedStyle(document.documentElement);
    const grid = { major: css.getPropertyValue("--fob-plot-grid"), dim: css.getPropertyValue("--fob-plot-grid-dim") };
    let opts: uPlot.Options;

    if (mode === "fft") {
      opts = {
        width: W, height: H,
        padding: [0, 0, 0, 0],
        scales: { x: { time: false }, y: { auto: true } },
        axes: [
          { stroke: "#666688", grid: { stroke: grid.dim }, label: "Frequency", values: freqAxisValues },
          { stroke: "#666688", grid: { stroke: grid.dim }, label: "Magnitude" },
        ],
        series: [
          {},
          { stroke: "#4ADE80", width: 1.5, label: "FFT", show: true },
          { stroke: "#60A5FA", width: 1.5, label: "CH2", show: false },
          { stroke: "#4ADE80", width: 1.5, label: "MATH", show: false },
        ],
        cursor: { show: true, drag: { x: false, y: false } },
        hooks: { drawClear: [drawPhosphor], draw: [drawCursors, drawFftPeaks] },
      };
    } else if (mode === "xy") {
      opts = {
        width: W, height: H,
        padding: [0, 0, 0, 0],
        scales: { x: { auto: true, time: false }, y: { auto: true } },
        axes: [
          { stroke: "#666688", grid: { stroke: grid.dim }, label: vpp < 2 ? "mV" : "V", values: voltAxisValues },
          { stroke: "#666688", grid: { stroke: grid.dim }, label: vpp < 2 ? "mV" : "V", values: voltAxisValues },
        ],
        series: [
          {},
          { stroke: "#4ADE80", width: 1.5, label: "XY", show: true, paths: xyPaths, points: {show:false} },
          { stroke: "#60A5FA", width: 1.5, label: "CH2", show: false },
          { stroke: "#4ADE80", width: 1.5, label: "MATH", show: false },
        ],
        cursor: { show: true, drag: { x: false, y: false } },
        hooks: { drawClear: [drawPhosphor], draw: [drawCursors] },
      };
    } else {
      opts = {
        width: W, height: H,
        padding: [0, 0, 0, 0],
        scales: { x: { time: false } },
        axes: [
          { stroke: "#666688", grid: { stroke: grid.major }, ticks: { stroke: grid.major }, splits: divisionSplits, values: timeAxisValues },
          { stroke: "#666688", grid: { stroke: grid.major }, ticks: { stroke: grid.major }, splits: divisionSplits, label: vpp < 2 ? "mV" : "V", values: voltAxisValues },
        ],
        series: [
          {},
          { stroke: "#F59E0B", width: 1.5, label: "CH1", show: ch1Vertical.enabled },
          { stroke: "#60A5FA", width: 1.5, label: "CH2", show: ch2Vertical.enabled, scale: "y2" },
          { stroke: "#4ADE80", width: 1.5, label: "MATH", show: math.enabled, scale: "ym" },
        ],
        cursor: { show: true, drag: { x: false, y: false } },
        hooks: { drawClear: [drawReference, drawPhosphor], draw: [drawTriggerLine, drawGroundMarkers, drawCursors] },
      };
    }
    plotRef.current = new uPlot(opts, [[], [], [], []], container);
    if (mode === "time") {
      const initXMax = windowMs / 1000;
      const initDelay = (horizontal.position / 100) * initXMax;
      plotRef.current.setScale('x', { min: initDelay, max: initXMax + initDelay });
      plotRef.current.setScale('y', channelRange(ch1Vertical));
      plotRef.current.setScale('y2', channelRange(ch2Vertical));
      plotRef.current.setScale('ym', channelRange(math.sourceA === "ch2" ? ch2Vertical : ch1Vertical));

      // Overview plot
      if (overviewContainer) {
        const oW = overviewContainer.offsetWidth || W;
        const oH = overviewContainer.offsetHeight || 80;
        const drawZoomBox = makeDrawZoomBox(plotRef);
        const oOpts: uPlot.Options = {
          width: oW, height: oH,
          padding: [0, 0, 0, 0],
          scales: { x: { time: false }, y: { auto: true } },
          axes: [
            { stroke: "#666688", grid: { stroke: grid.dim }, values: timeAxisValues, size: 18 },
            { stroke: "#666688", grid: { stroke: grid.dim }, size: 18 },
          ],
          series: [
            {},
            { stroke: "#F59E0B", width: 1, label: "CH1", show: ch1Vertical.enabled },
            { stroke: "#60A5FA", width: 1, label: "CH2", show: ch2Vertical.enabled },
            { stroke: "#4ADE80", width: 1, label: "MATH", show: math.enabled },
          ],
          cursor: { show: false, drag: { x: false, y: false } },
          hooks: { draw: [drawZoomBox] },
        };
        overviewPlotRef.current = new uPlot(oOpts, [[], [], [], []], overviewContainer);
      }
    }
  }, [vpp, ch1Vertical.vDiv, ch2Vertical.vDiv, ch1Vertical.enabled, ch2Vertical.enabled, math.enabled, ch1Vertical.position, ch2Vertical.position, math.sourceA, horizontal.position, horizontal.sDiv, viewMode, skin]);

  useEffect(() => {
    const div = plotDivRef.current;
    const odiv = overviewDivRef.current;
    if (!div) return;
    buildPlot(div, odiv ?? undefined);

    // Trigger line Y in canvas-relative coords (matches uPlot valToPos)
    const getTriggerLineY = (): number | null => {
      const plot = plotRef.current;
      if (!plot || viewMode !== "time") return null;
      const y = plot.valToPos(triggerRef.current.level, triggerScaleOf(triggerRef.current.source));
      if (y == null) return null;
      return y;
    };

    // Cursor hit detection: only the vertical cursor line is grabbable
    const getCursorHit = (mx: number, my: number): "a" | "b" | null => {
      const plot = plotRef.current;
      if (!plot || !cursorsEnabledRef.current) return null;
      const a = cursorARef.current;
      const b = cursorBRef.current;
      const plotLeft = plot.bbox.left;
      const plotRight = plotLeft + plot.bbox.width;
      const plotTop = plot.bbox.top;
      const plotBottom = plotTop + plot.bbox.height;
      const lineHit = 40;
      if (a) {
        const cx = plot.valToPos(a.x, "x");
        if (cx != null && mx >= plotLeft && mx <= plotRight && my >= plotTop && my <= plotBottom && Math.abs(mx - cx) <= lineHit) return "a";
      }
      if (b) {
        const cx = plot.valToPos(b.x, "x");
        if (cx != null && mx >= plotLeft && mx <= plotRight && my >= plotTop && my <= plotBottom && Math.abs(mx - cx) <= lineHit) return "b";
      }
      return null;
    };

    // Custom panning (click-drag), trigger drag, cursor drag, and wheel zoom
    let isPanning = false;
    let panStartX = 0, panStartY = 0;
    let panStartXMin = 0, panStartXMax = 0, panStartYMin = 0, panStartYMax = 0;

    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0) return;
      const plot = plotRef.current;
      if (!plot) return;
      const canvas = plot.ctx.canvas;
      if (!canvas) return;
      const canvasRect = canvas.getBoundingClientRect();
      const my = e.clientY - canvasRect.top;
      const triggerY = getTriggerLineY();
      // Check if clicking near trigger line (works even during acquisition)
      if (triggerY !== null && Math.abs(my - triggerY) <= 20) {
        isDraggingTriggerRef.current = true;
        div.style.cursor = "ns-resize";
        e.preventDefault();
        return;
      }
      // Cursor interaction (when cursors enabled)
      if (cursorsEnabledRef.current) {
        const mx = e.clientX - canvasRect.left;
        const hit = getCursorHit(mx, my);
        if (hit === "a") {
          isDraggingCursorARef.current = true;
          div.style.cursor = "move";
          e.preventDefault();
          return;
        }
        if (hit === "b") {
          isDraggingCursorBRef.current = true;
          div.style.cursor = "move";
          e.preventDefault();
          return;
        }
        const x = plot.posToVal(mx, "x");
        const y = plot.posToVal(my, "y");
        if (e.shiftKey) {
          setCursorB({ x, y });
        } else {
          setCursorA({ x, y });
        }
        plot.redraw(false, false);
        e.preventDefault();
        return;
      }
      // Otherwise, normal pan (only when not acquiring)
      const amode = acquireModeRef.current;
      if (amode === "running" || amode === "rolling" || amode === "single-armed" || amode === "averaging") return;
      e.preventDefault();
      isPanning = true;
      panStartX = e.clientX;
      panStartY = e.clientY;
      panStartXMin = plot.scales.x.min ?? 0;
      panStartXMax = plot.scales.x.max ?? 0;
      panStartYMin = plot.scales.y.min ?? 0;
      panStartYMax = plot.scales.y.max ?? 0;
    };
    const onMouseMove = (e: MouseEvent) => {
      // Trigger drag (works during acquisition too)
      if (isDraggingTriggerRef.current) {
        const plot = plotRef.current;
        if (!plot) return;
        const canvas = plot.ctx.canvas;
        if (!canvas) return;
        const canvasRect = canvas.getBoundingClientRect();
        const mouseY = e.clientY - canvasRect.top;
        const newLevel = plot.posToVal(mouseY, triggerScaleOf(triggerRef.current.source));
        const { min: vmin, max: vmax } = channelRange(
          triggerRef.current.source === "ch2" ? ch2VerticalRef.current : ch1VerticalRef.current);
        const clamped = Math.max(vmin, Math.min(vmax, newLevel));
        setTrigger(prev => ({ ...prev, level: clamped }));
        return;
      }
      // Cursor drag
      if (isDraggingCursorARef.current || isDraggingCursorBRef.current) {
        const plot = plotRef.current;
        if (!plot) return;
        const canvas = plot.ctx.canvas;
        if (!canvas) return;
        const canvasRect = canvas.getBoundingClientRect();
        const mx = e.clientX - canvasRect.left;
        const my = e.clientY - canvasRect.top;
        const x = plot.posToVal(mx, "x");
        const y = plot.posToVal(my, "y");
        if (isDraggingCursorARef.current) setCursorA({ x, y });
        if (isDraggingCursorBRef.current) setCursorB({ x, y });
        plot.redraw(false, false);
        return;
      }
      if (!isPanning) {
        // Hover: change cursor when near trigger line or cursor
        const plot = plotRef.current;
        const triggerY = getTriggerLineY();
        let my = -9999, mx = -9999;
        if (plot) {
          const canvas = plot.ctx.canvas;
          if (canvas) {
            const canvasRect = canvas.getBoundingClientRect();
            my = e.clientY - canvasRect.top;
            mx = e.clientX - canvasRect.left;
          }
        }
        const nearTrigger = triggerY !== null && Math.abs(my - triggerY) <= 20;
        const nearCursor = mx !== -9999 && getCursorHit(mx, my) !== null;
        if (nearTrigger) {
          div.style.cursor = "ns-resize";
        } else if (nearCursor) {
          div.style.cursor = "move";
        } else {
          div.style.cursor = "";
        }
        return;
      }
      const plot = plotRef.current;
      if (!plot) return;
      const dx = e.clientX - panStartX;
      const dy = e.clientY - panStartY;
      const pw = plot.bbox.width;
      const ph = plot.bbox.height;
      if (!pw || !ph) return;
      const xShift = (dx / pw) * (panStartXMax - panStartXMin);
      const yShift = (dy / ph) * (panStartYMax - panStartYMin);
      plot.setScale('x', { min: panStartXMin - xShift, max: panStartXMax - xShift });
      setVerticalView(plot, panStartYMin + yShift, panStartYMax + yShift);
    };
    const onMouseUp = () => {
      isDraggingTriggerRef.current = false;
      isDraggingCursorARef.current = false;
      isDraggingCursorBRef.current = false;
      isPanning = false;
      div.style.cursor = "";
    };

    let lastWheelTime = 0;
    const onWheel = (e: WheelEvent) => {
      const amode = acquireModeRef.current;
      if (amode === "running" || amode === "rolling" || amode === "single-armed" || amode === "averaging") return;
      e.preventDefault();
      const now = performance.now();
      if (now - lastWheelTime < 50) return; // throttle to 50ms (~20 fps max)
      lastWheelTime = now;
      const plot = plotRef.current;
      if (!plot) return;
      const factor = e.deltaY < 0 ? 0.85 : 1.15;
      const xMin = plot.scales.x.min ?? 0;
      const xMax = plot.scales.x.max ?? 0;
      const yMin = plot.scales.y.min ?? 0;
      const yMax = plot.scales.y.max ?? 0;
      // Use canvas-relative coords (same system as plot.bbox)
      const canvas = plot.ctx.canvas;
      if (!canvas) return;
      const cRect = canvas.getBoundingClientRect();
      const mx = e.clientX - cRect.left;
      const my = e.clientY - cRect.top;
      const pl = plot.bbox.left;
      const pt = plot.bbox.top;
      const pw = plot.bbox.width;
      const ph = plot.bbox.height;
      if (mx < pl || mx > pl + pw || my < pt || my > pt + ph) return;
      const fx = (mx - pl) / pw;
      const fy = (my - pt) / ph;
      let xRange = (xMax - xMin) * factor;
      let yRange = (yMax - yMin) * factor;
      // Guard against zooming in too far (min 10 µs x, min 1 mV y)
      if (xRange < 1e-5) xRange = 1e-5;
      if (yRange < 0.001) yRange = 0.001;
      const nxMin = xMin + (xMax - xMin) * fx - xRange * fx;
      const nxMax = nxMin + xRange;
      const nyMin = yMin + (yMax - yMin) * (1 - fy) - yRange * (1 - fy);
      const nyMax = nyMin + yRange;
      plot.setScale('x', { min: nxMin, max: nxMax });
      setVerticalView(plot, nyMin, nyMax);
    };

    div.addEventListener('mousedown', onMouseDown);
    window.addEventListener('mousemove', onMouseMove);
    window.addEventListener('mouseup', onMouseUp);
    div.addEventListener('wheel', onWheel, { passive: false });

    const onDoubleClick = (e: MouseEvent) => {
      if (!cursorsEnabledRef.current) return;
      const plot = plotRef.current;
      if (!plot) return;
      const canvas = plot.ctx.canvas;
      if (!canvas) return;
      const canvasRect = canvas.getBoundingClientRect();
      const mx = e.clientX - canvasRect.left;
      const my = e.clientY - canvasRect.top;
      const hit = getCursorHit(mx, my);
      if (hit === "a") {
        setCursorA(null);
        plot.redraw(false, false);
      } else if (hit === "b") {
        setCursorB(null);
        plot.redraw(false, false);
      }
    };
    div.addEventListener('dblclick', onDoubleClick);

    // Overview click-to-center
    const onOverviewClick = (e: MouseEvent) => {
      const oplot = overviewPlotRef.current;
      const main = plotRef.current;
      if (!oplot || !main) return;
      const amode = acquireModeRef.current;
      if (amode === "running" || amode === "rolling" || amode === "single-armed" || amode === "averaging") return;
      const rect = odiv?.getBoundingClientRect();
      if (!rect) return;
      const mx = e.clientX - rect.left;
      const val = oplot.posToVal(mx, 'x');
      const xMin = main.scales.x.min ?? 0;
      const xMax = main.scales.x.max ?? 0;
      const halfSpan = (xMax - xMin) / 2;
      main.setScale('x', { min: val - halfSpan, max: val + halfSpan });
    };
    odiv?.addEventListener('mousedown', onOverviewClick);

    const ro = new ResizeObserver(() => {
      plotRef.current?.setSize({ width: div.offsetWidth, height: div.offsetHeight });
      if (odiv) overviewPlotRef.current?.setSize({ width: odiv.offsetWidth, height: odiv.offsetHeight });
    });
    ro.observe(div);
    if (odiv) ro.observe(odiv);
    return () => {
      div.removeEventListener('mousedown', onMouseDown);
      window.removeEventListener('mousemove', onMouseMove);
      window.removeEventListener('mouseup', onMouseUp);
      div.removeEventListener('wheel', onWheel);
      div.removeEventListener('dblclick', onDoubleClick);
      odiv?.removeEventListener('mousedown', onOverviewClick);
      ro.disconnect(); plotRef.current?.destroy(); plotRef.current = null;
      overviewPlotRef.current?.destroy(); overviewPlotRef.current = null;
    };
  }, [buildPlot]);

  // Data push handler
  const chunkTimes = useRef<number[]>([]);
  const renderCount = useRef(0);
  const renderRateT0 = useRef(0);
  const totalBytes = useRef(0);
  const dataAgeT0 = useRef(0);
  const pushData = useCallback((chunk: UsbDataChunk) => {
    if (chunk.discontinuous || chunk.lossy || segmentLossyRef.current ||
        (captureRef.current && captureRef.current.sampleRate !== chunk.rate)) {
      ch1Buf.current = []; ch2Buf.current = [];
      filtRing1.current = []; filtRing2.current = [];
    }
    segmentLossyRef.current = chunk.lossy === true;
    setUsbDataLoss(segmentLossyRef.current);
    const bytes = chunk.data ?? Uint8Array.from(atob(chunk.b64), c => c.charCodeAt(0));
    const gain1 = activeRangeRef.current.ch1 / 256;
    const gain2 = activeRangeRef.current.ch2 / 256;
    const chunkT0 = performance.now();

    for (let i = 0; i + 1 < bytes.length; i += 2) {
      let v1 = (bytes[i]   - 128) * gain1 * ch1VerticalRef.current.probe;
      let v2 = (bytes[i+1] - 128) * gain2 * ch2VerticalRef.current.probe;

      ch1Buf.current.push(v1);
      ch2Buf.current.push(v2);
      filtRing1.current.push(v1);
      filtRing2.current.push(v2);
    }

    // Trim filter rings alongside buffers
    if (filtRing1.current.length > ch1Buf.current.length) {
      filtRing1.current = filtRing1.current.slice(-ch1Buf.current.length);
      filtRing2.current = filtRing2.current.slice(-ch2Buf.current.length);
    }

    // Window trim
    const dt = 1 / chunk.rate;
    const MAX_SAMPLES = 200_000;
    const maxSamples = Math.min(Math.ceil(windowMs / 1000 / dt) * 2, MAX_SAMPLES);
    if (ch1Buf.current.length > maxSamples) {
      ch1Buf.current = ch1Buf.current.slice(-maxSamples);
      ch2Buf.current = ch2Buf.current.slice(-maxSamples);
    }

    // Keep the raw buffers and their settings before Single/Stop clears the live refs.
    captureRef.current = {
      sampleRate: chunk.rate, capturedAt: new Date().toISOString(),
      ch1: ch1Buf.current, ch2: ch2Buf.current, usbDataLoss: segmentLossyRef.current,
      hardwareRangesVpp: activeRangeRef.current,
      settings: {
        sampleRate: chunk.rate, ch1Vertical: {...ch1VerticalRef.current}, ch2Vertical: {...ch2VerticalRef.current},
        horizontal: {...horizontalRef.current}, trigger: {...triggerRef.current}, math: {...mathRef.current},
        phosphorEnabled: phosphorEnabledRef.current, phosphorIntensity: phosphorIntensityRef.current,
        phosphorTracesCount: phosphorTracesCountRef.current,
      },
    };
    captureRef.current.zeroCalibration = captureZero(zeroRef.current, captureRef.current,
      ch1VerticalRef.current, ch2VerticalRef.current, sampleRateRef.current);
    freshZeroCaptureRef.current = true;

    // Measurements (throttled ~5Hz)
    const v1 = ch1VerticalRef.current, v2 = ch2VerticalRef.current;
    const channel1 = processChannel(ch1Buf.current, v1.coupling, v1.invert, v1.bwLimit, chunk.rate,
      captureRef.current.zeroCalibration.ch1?.offsetVolts ?? 0);
    const channel2 = processChannel(ch2Buf.current, v2.coupling, v2.invert, v2.bwLimit, chunk.rate,
      captureRef.current.zeroCalibration.ch2?.offsetVolts ?? 0);
    const now = Date.now();
    if (now - measThrottleRef.current > 200) {
      measThrottleRef.current = now;
      setCh1Meas(calcMeasurements(channel1, chunk.rate));
      setCh2Meas(calcMeasurements(channel2, chunk.rate));
    }

    // ── Mode-aware render decision ────────────────────────────────────
    const mode = acquireModeRef.current;
    const nowPerf = performance.now();
    if (mode === "stopped" || mode === "single-held") return;
    chunkTimes.current.push(chunkT0);
    if (chunkTimes.current.length > 20) chunkTimes.current.shift();

    // Data-age: compare sample-time received vs wall-time elapsed
    totalBytes.current += bytes.length;
    if (dataAgeT0.current === 0) dataAgeT0.current = performance.now();
    const wallMs = performance.now() - dataAgeT0.current;
    const sampleMs = (totalBytes.current / 2) / (chunk.rate || 4_000_000) * 1000; // samples = bytes/2 (interleaved), time = samples/rate
    if (wallMs >= 1000) {
      // eslint-disable-next-line no-console
      console.log(`[DSO] data age: received ${sampleMs.toFixed(0)}ms of sample data in ${wallMs.toFixed(0)}ms wall time (diff=${(sampleMs - wallMs).toFixed(0)}ms)`);
      totalBytes.current = 0;
      dataAgeT0.current = performance.now();
    }

    // Trigger detection helper — returns crossing index or -1
    const renderCtx = renderContext(chunk.rate);
    const triggerOnCh2 = triggerRef.current.source === "ch2";
    const sourceBuf = triggerSamples(triggerOnCh2 ? channel2 : channel1, triggerRef.current.coupling, chunk.rate,
      (triggerOnCh2 ? v2 : v1).vDiv);

    handleAcquireMode({
      mode,
      sourceBuf,
      ch1Buf: channel1,
      ch2Buf: channel2,
      nowPerf,
      vpp,
      windowMs,
      triggerRef,
      horizontalRef,
      sampleRateRef,
      plotThrottleRef,
      triggerArmedRef,
      lastTriggerAtRef,
      smartStateRef,
      smartTriggerCountRef,
      smartMissCountRef,
      normalMissCountRef,
      lastAutoLevelT0Ref,
      rollingTriggerTimesRef: rollingTriggerTimes,
      rollingLockedSnapRef: rollingLockedSnap,
      avgAccumCountRef: avgAccumCount,
      avgBuf1Ref: avgBuf1,
      avgBuf2Ref: avgBuf2,
      phosphorTracesRef: phosphorTraces,
      renderNow: (c1, c2, opts) => renderNow(renderCtx, c1, c2, nowPerf, opts),
      setAcquireMode,
      setTriggerLevel: (level) => setTrigger(prev => ({ ...prev, level })),
      stop,
    });
  }, [vpp, windowMs, renderContext]);
  useEffect(() => { pushDataRef.current = pushData; }, [pushData]);

  useEffect(() => {
    const capture = captureRef.current;
    if (runningRef.current || !capture) return;
    // Rebuild the frozen display from its raw samples, never by subtracting twice.
    const active = captureZero(zeroCalibration, capture, ch1Vertical, ch2Vertical, sampleRate);
    capture.zeroCalibration = active;
    const c1 = processChannel(capture.ch1, ch1Vertical.coupling, ch1Vertical.invert, ch1Vertical.bwLimit,
      capture.sampleRate, active.ch1?.offsetVolts ?? 0);
    const c2 = processChannel(capture.ch2, ch2Vertical.coupling, ch2Vertical.invert, ch2Vertical.bwLimit,
      capture.sampleRate, active.ch2?.offsetVolts ?? 0);
    setCh1Meas(calcMeasurements(c1, capture.sampleRate));
    setCh2Meas(calcMeasurements(c2, capture.sampleRate));
    phosphorTraces.current = [];
    avgAccumCount.current = 0; avgBuf1.current = []; avgBuf2.current = [];
    renderNow(renderContext(capture.sampleRate), c1, c2, performance.now(), {timeOffsetS: capture.timeOffsetS});
  }, [zeroCalibration, sampleRate, ch1Vertical, ch2Vertical, buildPlot, renderContext, heldVersion]);
  useEffect(() => { heldRenderedRef.current?.(); heldRenderedRef.current = null; }, [heldVersion]);

  // Start / stop
  const start = useCallback(async () => {
    if (!connected || runningRef.current) return;
    startErrorRef.current = null;
    // Guard against Strict Mode double-mount and parent reset races
    if (!transport.deviceInfo) {
      console.warn("[DSO] start skipped: no device connected");
      return;
    }
    // If we already have an active data handler, the backend is streaming.
    // Just resume state without re-configuring (avoids disruption on spurious usb_stopped).
    if (dataOffRef.current) {
      runningRef.current = true;
      setAcquireMode(horizontalRef.current.rollMode ? 'rolling' : horizontalRef.current.acquireMode === 'average' ? 'averaging' : 'running');
      return;
    }
    captureRef.current = null;
    setUsbDataLoss(false);
    setZeroFromReplay(false);
    ch1Buf.current = [];
    ch2Buf.current = [];
    mathBuf.current = [];
    phosphorTraces.current = [];
    filtRing1.current = [];
    filtRing2.current = [];
    plotThrottleRef.current = 0;
    triggerArmedRef.current = true;
    smartStateRef.current = "auto";
    smartTriggerCountRef.current = 0;
    smartMissCountRef.current = 0;
    try {
      await transport.configure({
        mode: "dso",
        sample_rate_hz: sampleRateRef.current,
        sample_width: 8,
        voltage_range: inputVpp1,
        voltage_range_ch2: inputVpp2,
        dso_channels: dsoChannelsRef.current,
      });
      activeRangeRef.current = {ch1: inputVpp1, ch2: inputVpp2};
      dataOffRef.current?.();
      dataOffRef.current = transport.onData(chunk => pushDataRef.current(chunk));
      await transport.start();
      runningRef.current = true;
      setAcquireMode(horizontalRef.current.rollMode ? 'rolling' : horizontalRef.current.acquireMode === 'average' ? 'averaging' : 'running');
    } catch (e) {
      runningRef.current = false;
      setAcquireMode("stopped");
      // If the device isn't connected, suppress auto-restart so we don't hammer the backend.
      if (e instanceof Error && e.message.includes("Not connected")) {
        intentionalStopRef.current = true;
      }
      const msg = e instanceof Error ? e.message : String(e);
      startErrorRef.current = msg;
      notifyError(`Start failed: ${msg}`);
      console.warn("[DSO] start error", e);
    }
  }, [connected, transport, pushData, inputVpp1, inputVpp2]);

  const stop = useCallback(async (intentional = false) => {
    intentionalStopRef.current = intentional;
    runningRef.current = false;
    setAcquireMode("stopped");
    // Flush throttled measurements without replacing the already averaged plot.
    const capture = captureRef.current;
    if (capture) {
      const v1 = ch1VerticalRef.current, v2 = ch2VerticalRef.current;
      const active = captureZero(zeroRef.current, capture, v1, v2, sampleRateRef.current);
      setCh1Meas(calcMeasurements(processChannel(capture.ch1, v1.coupling, v1.invert, v1.bwLimit,
        capture.sampleRate, active.ch1?.offsetVolts ?? 0), capture.sampleRate));
      setCh2Meas(calcMeasurements(processChannel(capture.ch2, v2.coupling, v2.invert, v2.bwLimit,
        capture.sampleRate, active.ch2?.offsetVolts ?? 0), capture.sampleRate));
    }
    dataOffRef.current?.();
    dataOffRef.current = null;
    ch1Buf.current = [];
    ch2Buf.current = [];
    mathBuf.current = [];
    phosphorTraces.current = [];
    filtRing1.current = [];
    filtRing2.current = [];
    try { await transport.stop(); } catch { }
  }, [transport]);

  useEffect(() => { startRef.current = start; }, [start]);

  // Auto-restart on backend drop
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = transport.onStopped(() => {
      if (!runningRef.current) return;
      runningRef.current = false;
      setAcquireMode("stopped");
      ch1Buf.current = []; ch2Buf.current = []; mathBuf.current = [];
      filtRing1.current = []; filtRing2.current = [];
      if (intentionalStopRef.current) {
        intentionalStopRef.current = false;
        return;
      }
      if (connectedRef.current && !pausedRef.current) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          if (connectedRef.current && !runningRef.current && !pausedRef.current) {
            void startRef.current();
          }
        }, 500);
      }
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, [transport]);

  // Cleanup on deactivate
  useEffect(() => {
    if (!isActive || !connected) {
      if (runningRef.current) void stop(true);
      else { dataOffRef.current?.(); dataOffRef.current = null; }
    }
  }, [isActive, connected, stop]);

  // Toolbar handlers
  const handleRun = () => { notifyStarted(); void start(); };
  const handleStop = () => { notifyStopped(); void stop(true); };
  const handleSingle = async () => {
    notifySingle();
    await stop(true);
    await start();
    setAcquireMode("single-armed");
  };
  const handleAutoSet = async () => {
    // Single trigger would stop and clear the fresh frame before AutoSet can inspect it.
    triggerRef.current = {...triggerRef.current, mode:'auto'};
    setTrigger(triggerRef.current);
    // A stopped/single-held scope has no acquisition buffer. Acquire fresh data first.
    if (!runningRef.current) {
      await startRef.current();
      if (!runningRef.current) throw new Error('AutoSet capture start failed');
    }
    const deadline = performance.now() + 2000;
    while (ch1Buf.current.length < 100 && runningRef.current && performance.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const result = autoset(
      ch1Buf.current.map(value => value - zeroOffset(zeroRef.current.ch1, ch1VerticalRef.current, sampleRate)),
      ch2Buf.current.map(value => value - zeroOffset(zeroRef.current.ch2, ch2VerticalRef.current, sampleRate)),
      sampleRate, VDIV_STEPS, SDIV_STEPS);
    if (result) {
      autoSettingRef.current = true;
      // eslint-disable-next-line no-console
      console.log(`[DSO] Autoset: vDiv=${result.vDiv}V/div, sDiv=${formatSDiv(result.sDiv)}, trigger=${result.triggerLevel.toFixed(3)}V, source=${result.source}`);
      // If the signal already fits in the current V/div, keep that range and only
      // re-center it. Otherwise use the autoset-computed V/div.
      const fitMarginDivs = 0.5;
      const fits = (min: number, max: number, vDiv: number, pos: number) => {
        const screenMin = (pos - 5) * vDiv;
        const screenMax = (pos + 5) * vDiv;
        const margin = fitMarginDivs * vDiv;
        return min >= screenMin + margin && max <= screenMax - margin;
      };
      const centerPos = (min: number, max: number, vDiv: number) => {
        const mid = (min + max) / 2;
        // Clamp to keep the signal on-screen if it has a huge offset
        const pos = mid / vDiv;
        return Math.max(-5, Math.min(5, pos));
      };
      if (result.ch1HasSignal) {
        setCh1Vertical(prev => {
          const min = result.ch1Min ?? 0;
          const max = result.ch1Max ?? 0;
          const keepVDiv = fits(min, max, prev.vDiv, prev.position);
          const vDiv = keepVDiv ? prev.vDiv : result.vDiv;
          const position = keepVDiv ? centerPos(min, max, prev.vDiv) : result.ch1Position;
          return { ...prev, vDiv, position };
        });
      }
      if (result.ch2HasSignal) {
        setCh2Vertical(prev => {
          const min = result.ch2Min ?? 0;
          const max = result.ch2Max ?? 0;
          const keepVDiv = fits(min, max, prev.vDiv, prev.position);
          const vDiv = keepVDiv ? prev.vDiv : result.vDiv;
          const position = keepVDiv ? centerPos(min, max, prev.vDiv) : result.ch2Position;
          return { ...prev, vDiv, position };
        });
      }
      setHorizontal(prev => {
        const periodMs = result.period * 1000;
        const windowMs = sDivToWindowMs(prev.sDiv);
        // Keep the user's current s/div if at least one full period fits in the
        // current window. Otherwise use autoset's computed timebase.
        const keepSDiv = periodMs > 0 && windowMs >= periodMs * 1.2;
        return { ...prev, sDiv: keepSDiv ? prev.sDiv : result.sDiv, rollMode: false };
      });
      setTrigger(prev => ({ ...prev, level: result.triggerLevel, source: result.source }));
      // Clear phosphor ghosts so they don't mismatch the new timebase
      phosphorTraces.current = [];
      // Autoset does not change the backend sample rate, so a full stop/start is
      // unnecessary and causes long stalls. Just clear stale buffers/plot.
      ch1Buf.current = [];
      ch2Buf.current = [];
      mathBuf.current = [];
      filtRing1.current = [];
      filtRing2.current = [];
      plotRef.current?.setData([[], [], [], []]);
      overviewPlotRef.current?.setData([[], [], [], []]);
      notifyAutoSetDone();
    } else {
      notifyAutoSetFailed();
      throw new Error('AutoSet requires captured signal data');
    }
    autoSettingRef.current = false;
  };
  const handleForceTrigger = () => {
    // One-shot: render current buffers immediately regardless of trigger state
    forceTriggerRef.current?.();
  };
  const handleSetTrigger50Percent = () => {
    const useCh1 = ch1Buf.current.length > 10;
    const vertical = useCh1 ? ch1VerticalRef.current : ch2VerticalRef.current;
    const buf = processChannel(useCh1 ? ch1Buf.current : ch2Buf.current, vertical.coupling, vertical.invert,
      vertical.bwLimit, sampleRate, zeroOffset(zeroRef.current[useCh1 ? 'ch1' : 'ch2'], vertical, sampleRate));
    if (buf.length < 10) return;
    let min = buf[0], max = buf[0];
    for (const v of buf) {
      if (v < min) min = v;
      if (v > max) max = v;
    }
    const mid = (max + min) / 2;
    setTrigger(prev => ({ ...prev, level: mid }));
  };
  const handleClear = () => {
    captureRef.current = null;
    setUsbDataLoss(false);
    ch1Buf.current = []; ch2Buf.current = []; mathBuf.current = [];
    phosphorTraces.current = [];
    plotRef.current?.setData([[], [], [], []]);
    setCh1Meas({ vpp: 0, dc: 0, vrms: 0, freq: 0, period: 0, riseTime: 0, fallTime: 0, dutyCycle: 0, positiveWidth: 0, negativeWidth: 0 });
    setCh2Meas({ vpp: 0, dc: 0, vrms: 0, freq: 0, period: 0, riseTime: 0, fallTime: 0, dutyCycle: 0, positiveWidth: 0, negativeWidth: 0 });
  };

  const handleSaveReference = () => {
    const plot = plotRef.current;
    if (!plot || !plot.data) return;
    const xs = plot.data[0] as Float64Array | number[];
    const ys1 = plot.data[1] as Float64Array | number[];
    const ys2 = plot.data[2] as Float64Array | number[];
    if (!xs || xs.length < 2) return;
    referenceSnapRef.current = {
      mode: "time",
      ys1: new Float64Array(ys1),
      ys2: new Float64Array(ys2),
      triggerOffset: 0,
      dt: 0,
      xs: new Float64Array(xs),
    };
    setHasRef(true);
    plot.redraw(false, false);
    notifyReferenceSaved();
  };

  const handleClearReference = () => {
    referenceSnapRef.current = null;
    setHasRef(false);
    plotRef.current?.redraw(false, false);
    notifyReferenceCleared();
  };

  const handleSavePreset = (name: string) => {
    if (!name.trim()) return;
    const finalName = uniquePresetName(presets, name.trim());
    const preset = createPreset(finalName, {
      ch1Vertical, ch2Vertical, horizontal, trigger, math,
      phosphorEnabled, phosphorIntensity, phosphorTracesCount, sampleRate,
    });
    const next = presets.filter(p => p.name !== finalName).concat(preset);
    setPresets(next);
    savePresets(next);
    setSelectedPreset(finalName);
    notifyPresetSaved(finalName);
  };

  const handleLoadPreset = () => {
    const preset = presets.find(p => p.name === selectedPreset);
    if (!preset) return;
    notifyPresetLoaded(preset.name);
    setCh1Vertical(preset.state.ch1Vertical);
    setCh2Vertical(preset.state.ch2Vertical);
    setHorizontal(preset.state.horizontal);
    setTrigger(preset.state.trigger);
    setMath(preset.state.math);
    setPhosphorEnabled(preset.state.phosphorEnabled);
    setPhosphorIntensity(preset.state.phosphorIntensity ?? 0.35);
    setPhosphorTracesCount(preset.state.phosphorTracesCount ?? 8);
    setSampleRate(preset.state.sampleRate);
  };

  const handleDeletePreset = () => {
    if (!selectedPreset) return;
    const next = presets.filter(p => p.name !== selectedPreset);
    setPresets(next);
    savePresets(next);
    notifyPresetDeleted(selectedPreset);
    setSelectedPreset(null);
  };

  const handleExportPresets = () => {
    return exportPresets(presets);
  };

  const handleImportPresets = (json: string) => {
    const imported = importPresets(json);
    if (!imported || imported.length === 0) {
      notifyError("Import failed: invalid preset file");
      return;
    }
    const next = [...presets];
    for (const p of imported) {
      const idx = next.findIndex(existing => existing.name === p.name);
      if (idx >= 0) {
        next[idx] = p;
      } else {
        next.push(p);
      }
    }
    setPresets(next);
    savePresets(next);
    notifyPresetsImported(imported.length);
  };

  const handleExportCsv = () => {
    const names = viewMode === "fft" ? ["FFT(V)"] : viewMode === "xy" ? ["Y(V)"] : ["CH1(V)"];
    const indices = [1];
    if (viewMode === "time" && ch2Vertical.enabled) { names.push("CH2(V)"); indices.push(2); }
    if (viewMode === "time" && math.enabled) { names.push("MATH"); indices.push(3); }
    exportTraceCsv(plotRef.current, names, viewMode, indices);
  };

  const handleExportPng = () => {
    exportPlotPng(plotRef.current, `scope-${viewMode}-${Date.now()}.png`);
  };

  const setCursorAtCenter = (setCursor: (c: Cursor) => void) => {
    const plot = plotRef.current;
    if (!plot) return;
    const xMin = plot.scales.x.min ?? 0;
    const xMax = plot.scales.x.max ?? 0;
    const yMin = plot.scales.y.min ?? 0;
    const yMax = plot.scales.y.max ?? 0;
    const x = xMin + (xMax - xMin) * 0.5;
    const y = yMin + (yMax - yMin) * 0.5;
    setCursor({ x, y });
    if (!cursorsEnabled) setCursorsEnabled(true);
    plot.redraw(false, false);
  };
  const handleSetCursorA = () => setCursorAtCenter(setCursorA);
  const handleSetCursorB = () => setCursorAtCenter(setCursorB);

  const zeroKey = (channel: ScopeChannel, profile: ZeroCalibration) =>
    [channel, profile.hardwareRangeVpp, profile.probe, profile.sampleRate, profile.capturedAt].join('|');
  const updateZero = async (action: 'zero' | 'zero-reset', params: Record<string, unknown>) => {
    if (!connected) throw new Error('Scope is not connected');
    const channel = params.channel;
    if (channel !== 'ch1' && channel !== 'ch2') throw new Error('Select channel ch1 or ch2');
    if (runningRef.current) throw new Error('Stop acquisition before changing zero calibration');
    const vertical = channel === 'ch1' ? ch1VerticalRef.current : ch2VerticalRef.current;
    let stored: StoredZero[];
    if (action === 'zero') {
      if (params.groundConfirmed !== true) throw new Error('Confirm the probe tip and ground clip are connected to the same GND');
      const profile = estimateZero(freshZeroCaptureRef.current ? captureRef.current : null, channel, vertical, sampleRateRef.current);
      stored = await transport.saveZeroProfile(zeroDevice(), channel, profile);
      sessionZeroRef.current.add(zeroKey(channel, profile));
    } else {
      // Reset forgets the saved profile for the current range, probe and sample rate only.
      stored = await transport.deleteZeroProfile(zeroDevice(), channel, zeroCondition(vertical, sampleRateRef.current,
        zeroRange(vertical, channel, captureRef.current)));
    }
    const next = stored.map(entry => ({...entry,
      origin: sessionZeroRef.current.has(zeroKey(entry.channel, entry)) ? 'session' as const : 'stored' as const}));
    const selected = selectZero(next, ch1VerticalRef.current, ch2VerticalRef.current, sampleRateRef.current, captureRef.current);
    // Apply now so the reply and readouts agree; the selection effect reaches the same result on render.
    zeroRef.current = selected;
    setZeroCalibration(selected);
    setZeroFromReplay(false);
    setZeroStore(next);
    return {accepted:true, channel, calibration:selected[channel] ?? null};
  };
  const uiZero = (action: 'zero' | 'zero-reset', channel: ScopeChannel) => {
    void updateZero(action, {channel, groundConfirmed:true})
      .catch(error => notifyError(error instanceof Error ? error.message : String(error)));
  };
  const zeroActive = {
    ch1:zeroMatches(zeroCalibration.ch1, ch1Vertical, sampleRate, zeroRange(ch1Vertical, 'ch1', heldCapture())),
    ch2:zeroMatches(zeroCalibration.ch2, ch2Vertical, sampleRate, zeroRange(ch2Vertical, 'ch2', heldCapture())),
  };

  // Show a saved SR as a held (stopped) capture; no USB acquisition is involved.
  const loadReplay = async (capture: ScopeCapture, zero: ZeroCalibrations, display: Partial<ScopePreset['state']> = {}) => {
    if (runningRef.current || dataOffRef.current) await stop(true);
    const s = capture.settings;
    zeroRef.current = zero;
    freshZeroCaptureRef.current = false;
    captureRef.current = capture;
    setUsbDataLoss(capture.usbDataLoss === true);
    setZeroFromReplay(true);
    setZeroCalibration(zero);
    setCh1Vertical({...s.ch1Vertical, ...display.ch1Vertical});
    setCh2Vertical({...s.ch2Vertical, ...display.ch2Vertical});
    setHorizontal({...s.horizontal, ...display.horizontal});
    setTrigger({...s.trigger, ...display.trigger});
    setMath({...s.math, ...display.math});
    setPhosphorEnabled(false);
    setSampleRate(capture.sampleRate);
    setAcquireMode('stopped');
    await new Promise<void>(resolve => { heldRenderedRef.current = resolve; setHeldVersion(v => v + 1); });
  };
  const handleOpenSr = async (file: File) => {
    try { await loadReplay(replayWindow(await parseScopeSr(await file.arrayBuffer())), {}); }
    catch (error) { notifyError(error instanceof Error ? error.message : String(error)); }
  };

  scopeControlRef.current = async (action, params) => {
    const status = () => ({connected, acquireMode: acquireModeRef.current, sampleRate, ch1Vertical, ch2Vertical,
      horizontal, trigger, math, phosphorEnabled, ch1Meas, ch2Meas, samples: ch1Buf.current.length,
      zeroCalibration, zeroActive,
      // The retained segment that sr would save (it survives Stop, unlike samples).
      capture: captureRef.current && {sampleRate: captureRef.current.sampleRate, samples: captureRef.current.ch1.length,
        usbDataLoss: captureRef.current.usbDataLoss ?? null}});
    if (action === 'status') return status();
    if (action === 'sr') return encodeScopeCapture(captureRef.current);
    if (action === 'zero' || action === 'zero-reset') return updateZero(action, params);
    if (action === 'load-sr') {
      if (typeof params.data !== 'string') throw new Error('load-sr needs base64 SR data');
      const bytes = Uint8Array.from(atob(params.data), c => c.charCodeAt(0));
      const display = (params.display ?? {}) as Partial<ScopePreset['state']>;
      validateScopePatch(display);
      const capture = replayWindow(await parseScopeSr(bytes.buffer), params.window as ReplayWindow | undefined);
      await loadReplay(capture, replayZero(capture, (params.zero ?? {}) as Partial<Record<ScopeChannel, number>>), display);
      return {accepted: true, samples: capture.ch1.length, sampleRate: capture.sampleRate,
        timeOffsetS: capture.timeOffsetS, zeroCalibration: zeroRef.current};
    }
    if (action === 'measurements') {
      for (const [channel, keys] of Object.entries(params)) {
        if ((channel !== 'ch1' && channel !== 'ch2') || !Array.isArray(keys) ||
            keys.some(key => !ALL_MEASUREMENT_KEYS.includes(key as MeasurementKey)))
          throw new Error('measurements needs {"ch1":[...],"ch2":[...]} with known measurement keys');
      }
      if (params.ch1) setCh1MeasKeys(params.ch1 as MeasurementKey[]);
      if (params.ch2) setCh2MeasKeys(params.ch2 as MeasurementKey[]);
      return {accepted: true};
    }
    if (action === 'png' || action === 'view') {
      const plot = plotRef.current;
      const canvas = plot?.root.querySelector('canvas');
      if (!plot || !canvas) throw new Error('No plot to export');
      const {width, height, x, y} = params as {width?: number; height?: number; x?: [number, number]; y?: [number, number]};
      if (width && height && action === 'png') plot.setSize({width, height});
      // Same effect as wheel zoom / drag pan on a held capture.
      if (x) plot.setScale('x', {min: x[0], max: x[1]});
      if (y) setVerticalView(plot, y[0], y[1]);
      // uPlot commits size/scale changes in a microtask; draw before reading pixels.
      await new Promise(resolve => setTimeout(resolve, 0));
      if (action === 'view') return {accepted: true, scales: {x: [plot.scales.x.min, plot.scales.x.max], y: [plot.scales.y.min, plot.scales.y.max]}};
      const result = {base64: canvas.toDataURL('image/png').split(',')[1], canvas: [canvas.width, canvas.height],
        pxRatio: window.devicePixelRatio, bbox: {...plot.bbox},
        scales: {x: [plot.scales.x.min, plot.scales.x.max], y: [plot.scales.y.min, plot.scales.y.max]}, settings: status()};
      const div = plotDivRef.current;
      if (width && height && div) plot.setSize({width: div.offsetWidth, height: div.offsetHeight});
      return result;
    }
    if (action === 'set') {
      validateScopePatch(params);
      const patch = params as Partial<ScopePreset['state']>;
      if (patch.ch1Vertical) setCh1Vertical(prev => ({...prev, ...patch.ch1Vertical}));
      if (patch.ch2Vertical) setCh2Vertical(prev => ({...prev, ...patch.ch2Vertical}));
      if (patch.horizontal) setHorizontal(prev => ({...prev, ...patch.horizontal}));
      if (patch.trigger) setTrigger(prev => ({...prev, ...patch.trigger}));
      if (patch.math) setMath(prev => ({...prev, ...patch.math}));
      if (patch.sampleRate !== undefined) setSampleRate(patch.sampleRate);
      if (patch.phosphorEnabled !== undefined) setPhosphorEnabled(patch.phosphorEnabled);
      if (patch.phosphorIntensity !== undefined) setPhosphorIntensity(patch.phosphorIntensity);
      if (patch.phosphorTracesCount !== undefined) setPhosphorTracesCount(patch.phosphorTracesCount);
      return {accepted: true};
    }
    if (!connected) throw new Error('Scope is not connected');
    if (action === 'run') { await startRef.current(); if (!runningRef.current) throw new Error(startErrorRef.current ?? 'Capture start failed'); }
    else if (action === 'stop') { await stop(true); setAcquireMode('stopped'); }
    else if (action === 'single') await handleSingle();
    else if (action === 'autoset') await handleAutoSet();
    else if (action === 'force') handleForceTrigger();
    else if (action === 'clear') handleClear();
    else if (action === 'reference') handleSaveReference();
    else if (action === 'csv') {
      const names = viewMode === 'fft' ? ['FFT(V)'] : viewMode === 'xy' ? ['Y(V)'] : ['CH1(V)'];
      const indices = [1];
      if (viewMode === 'time' && ch2Vertical.enabled) { names.push('CH2(V)'); indices.push(2); }
      if (viewMode === 'time' && math.enabled) { names.push('MATH'); indices.push(3); }
      return {csv: traceCsv(plotRef.current, names, viewMode, indices), settings: status()};
    } else throw new Error(`Unknown scope action: ${action}`);
    return {accepted: true};
  };

  const rateLabel = SAMPLE_RATES_DSO.find(r => r.hz === sampleRate)?.label ?? `${sampleRate / 1e6}MS/s`;

  return (
    <div className="flex flex-col h-full bg-fob-surface text-fob-text font-mono text-xs select-none">
      {/* Acquire Toolbar */}
      <AcquireToolbar
        running={acquireMode !== 'stopped' && acquireMode !== 'single-held'}
        paused={acquireMode === "single-held"}
        onRun={handleRun}
        onStop={handleStop}
        onSingle={handleSingle}
        onAutoSet={() => { void handleAutoSet().catch(error => notifyError(error.message)); }}
        onForceTrigger={handleForceTrigger}
        onClear={handleClear}
        rollMode={horizontal.rollMode}
        onToggleRollMode={() => setHorizontal(prev => ({ ...prev, rollMode: !prev.rollMode }))}
        triggerMode={trigger.mode}
        onSetTriggerMode={(mode) => setTrigger(prev => ({ ...prev, mode }))}
        onSaveRef={handleSaveReference}
        onClearRef={handleClearReference}
        hasRef={hasRef}
        sampleRateLabel={rateLabel}
        sDivLabel={formatSDiv(horizontal.sDiv)}
        connected={connected}
        presets={presets}
        selectedPreset={selectedPreset}
        onSelectPreset={setSelectedPreset}
        onSavePreset={handleSavePreset}
        onLoadPreset={handleLoadPreset}
        onDeletePreset={handleDeletePreset}
        onExportPresets={handleExportPresets}
        onImportPresets={handleImportPresets}
        onExportCsv={handleExportCsv}
        onExportPng={handleExportPng}
        onExportSr={() => {
          void (async () => {
            try {
              const result = await transport.exportScopeSr(encodeScopeCapture(captureRef.current));
              setLastSrPath(result.path);
            } catch (error) {
              notifyError(error instanceof Error ? error.message : String(error));
            }
          })();
        }}
        onOpenSr={file => { void handleOpenSr(file); }}
        onSetCursorA={handleSetCursorA}
        onSetCursorB={handleSetCursorB}
      />

      {lastSrPath && <div role="status" className="px-3 py-1 text-fob-text-dim select-text">SR saved: {lastSrPath}</div>}

      {/* Main Area: Canvas + Right Panel */}
      <div className="flex flex-1 gap-1 overflow-hidden min-h-0">
        {/* Canvas */}
        <div className="flex flex-col flex-1 min-h-0 min-w-0 gap-1">
          <div ref={plotDivRef} className="flex-1 rounded border border-fob-border overflow-hidden bg-fob-surface min-h-0 min-w-0 select-none" />
          {viewMode === "time" && (
            <div ref={overviewDivRef} className="h-20 rounded border border-fob-border overflow-hidden bg-fob-surface shrink-0 min-w-0" />
          )}
          <ScopeStatusBar ch1={ch1Vertical} ch2={ch2Vertical} zeroActive={zeroActive}
            sDiv={horizontal.sDiv} delayS={horizontal.position / 100 * horizontal.sDiv * 10}
            sampleRateLabel={rateLabel} trigger={trigger} running={acquireMode !== "stopped" && acquireMode !== "single-held"}
            usbDataLoss={usbDataLoss} />
        </div>

        {/* Right Control Panel */}
        <div className="w-72 flex flex-col gap-2 shrink-0 overflow-y-auto text-[11px] px-1 py-1">
          <VerticalPanel
            ch1={ch1Vertical}
            ch2={ch2Vertical}
            onCh1Change={setCh1Vertical}
            onCh2Change={setCh2Vertical}
            disabled={false}
          />
          <HorizontalPanel
            state={horizontal}
            onChange={setHorizontal}
            sampleRate={sampleRate}
            onSampleRateChange={setSampleRate}
            disabled={false}
          />
          <TriggerPanel
            state={trigger}
            onChange={setTrigger}
            onSet50Percent={handleSetTrigger50Percent}
            disabled={false}
          />
          <ZeroPanel profiles={zeroCalibration} active={zeroActive}
            disabled={!connected || (acquireMode !== 'stopped' && acquireMode !== 'single-held')}
            onZero={channel=>uiZero('zero',channel)} onReset={channel=>uiZero('zero-reset',channel)} />
          <MathPanel
            state={math}
            onChange={setMath}
            disabled={false}
            fftPeaksEnabled={fftPeaksEnabled}
            onToggleFftPeaks={setFftPeaksEnabled}
          />
          <MeasurementsPanel
            ch1Keys={ch1MeasKeys}
            ch2Keys={ch2MeasKeys}
            onCh1KeysChange={setCh1MeasKeys}
            onCh2KeysChange={setCh2MeasKeys}
          />
          <CursorsPanel
            enabled={cursorsEnabled}
            onToggle={setCursorsEnabled}
            cursorA={cursorA}
            cursorB={cursorB}
            viewMode={viewMode}
          />
          {/* Display / Phosphor */}
          <div className="flex items-center gap-1.5 border-t border-fob-border pt-1">
            <label className="flex items-center gap-1 text-[10px] text-fob-text-dim">
              <input
                type="checkbox"
                checked={phosphorEnabled}
                onChange={(e) => setPhosphorEnabled(e.target.checked)}
                className="accent-fob-orange"
              />
              Digital Phosphor
            </label>
          </div>
          {phosphorEnabled && (
            <div className="flex flex-col gap-1 border-t border-fob-border pt-1">
              <label className="flex items-center gap-1 text-[10px] text-fob-text-dim">
                Intensity
                <input
                  type="range"
                  min={0.05}
                  max={1}
                  step={0.05}
                  value={phosphorIntensity}
                  onChange={(e) => setPhosphorIntensity(Number(e.target.value))}
                  className="w-24 accent-fob-orange"
                />
                <span className="font-mono">{Math.round(phosphorIntensity * 100)}%</span>
              </label>
              <label className="flex items-center gap-1 text-[10px] text-fob-text-dim">
                Persistence
                <input
                  type="range"
                  min={1}
                  max={24}
                  step={1}
                  value={phosphorTracesCount}
                  onChange={(e) => setPhosphorTracesCount(Number(e.target.value))}
                  className="w-24 accent-fob-orange"
                />
                <span className="font-mono">{phosphorTracesCount}</span>
              </label>
            </div>
          )}
        </div>
      </div>

      {/* Measurement Bar */}
      <MeasurementBar
        ch1={ch1Meas}
        ch2={ch2Meas}
        ch1Keys={ch1MeasKeys}
        ch2Keys={ch2MeasKeys}
      />
    </div>
  );
}
