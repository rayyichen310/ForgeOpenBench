import type { TriggerState, VerticalState } from './scopeTypes';

function lowPass(values: number[], cutoff: number, rate: number): number[] {
  const alpha = 1 - Math.exp(-2 * Math.PI * cutoff / rate);
  let previous = values[0] ?? 0;
  return values.map(value => (previous += alpha * (value - previous)));
}

export function processChannel(values: number[], coupling: VerticalState['coupling'], invert: boolean, bwLimit: boolean, rate: number, zeroOffset = 0): number[] {
  if (coupling === 'gnd') return values.map(() => 0);
  const mean = coupling === 'ac' && values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  const processed = values.map(value => (value - (coupling === 'ac' ? mean : zeroOffset)) * (invert ? -1 : 1));
  return bwLimit ? lowPass(processed, 20e6, rate) : processed;
}

/** The trigger source as the trigger sees it; `vDiv` is the source channel's V/div. */
export function triggerSamples(values: number[], coupling: TriggerState['coupling'], rate: number, vDiv: number): number[] {
  if (coupling === 'ac') return processChannel(values, 'ac', false, false, rate);
  if (coupling === 'hfrej') return lowPass(values, 50e3, rate);
  if (coupling === 'lfrej') {
    const baseline = lowPass(values, 50e3, rate);
    return values.map((value, i) => value - baseline[i]);
  }
  if (coupling === 'noiserej') {
    // Hysteresis of half a division: the output moves only when the input is further than half of that away
    const half = vDiv / 4;
    let y = values[0] ?? 0;
    return values.map(value => (y = Math.min(value + half, Math.max(value - half, y))));
  }
  return values;
}
