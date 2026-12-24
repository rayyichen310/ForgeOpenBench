import { describe, expect, it } from 'vitest';
import { findTriggerIndex } from './acquireModes';
import { processChannel, triggerSamples } from './scopeProcessing';
import type { TriggerState } from './scopeTypes';

describe('scope channel processing', () => {
  it('keeps DC values, grounds the trace, and removes AC offset', () => {
    const values = [2, 4, 2, 4];
    expect(processChannel(values, 'dc', false, false, 1e6)).toEqual(values);
    expect(processChannel(values, 'gnd', false, false, 1e6)).toEqual([0, 0, 0, 0]);
    expect(processChannel(values, 'ac', false, false, 1e6)).toEqual([-1, 1, -1, 1]);
    expect(processChannel(values, 'dc', true, false, 1e6)).toEqual([-2, -4, -2, -4]);
  });
  it('makes trigger coupling affect trigger input, not measured samples', () => {
    const raw = [2, 4, 2, 4];
    expect(triggerSamples(raw, 'ac', 1e6, 1)).toEqual([-1, 1, -1, 1]);
    expect(raw).toEqual([2, 4, 2, 4]);
    expect(triggerSamples(raw, 'hfrej', 1e6, 1)[1]).toBeLessThan(4);
  });
  it('noise reject needs half a division and still triggers on slow signals', () => {
    const wave = (volts: number, hz: number) => (_: unknown, i: number) => volts * Math.sin(2 * Math.PI * hz * i / 1e6);
    const trigger: TriggerState = {source: 'ch1', level: 0, slope: 'rise', mode: 'auto', coupling: 'noiserej', holdoff: 0};
    const find = (samples: number[]) => findTriggerIndex(triggerSamples(samples, 'noiserej', 1e6, 1), trigger, 1e6, 2);
    // 1 kHz, 1 V: at most 6 mV between samples
    expect(find(Array.from({length: 4000}, wave(1, 1000)))).toBeGreaterThan(0);
    // 0.4 V peak to peak at 1 V/div, with steep edges
    expect(find(Array.from({length: 4000}, (_, i) => i % 1000 < 500 ? -0.2 : 0.2).slice(100))).toBe(-1);
  });
});
