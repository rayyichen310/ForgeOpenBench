import { describe, expect, it } from 'vitest';
import { inputRangeVpp, vDivToVpp } from './scopeConstants';
import type { VerticalState } from './scopeTypes';

describe('scope hardware range', () => {
  it('selects the smallest supported input range covering ten divisions', () => {
    expect(vDivToVpp(0.1)).toBe(1);
    expect(vDivToVpp(0.2)).toBe(2);
    expect(vDivToVpp(0.5)).toBe(5);
    expect(vDivToVpp(1)).toBe(10);
    expect(vDivToVpp(0.01)).toBe(1);
  });
});

it('covers the volts on screen when position moves them off centre', () => {
  const at = (vDiv: number, position: number, probe: number) => inputRangeVpp({ vDiv, position, probe } as VerticalState);
  expect(at(0.5, 0, 1)).toBe(5);
  expect(at(0.5, 3, 1)).toBe(10);   // up to 4 V
  expect(at(0.5, -3, 1)).toBe(10);
  expect(at(0.05, 5, 1)).toBe(1);   // 0 V to 0.5 V
  expect(at(0.5, 3, 10)).toBe(1);   // 0.4 V at the input
});

it('keeps the widest range for AC coupling, because the hidden DC still reaches the ADC', () => {
  expect(inputRangeVpp({ vDiv: 0.05, position: 0, probe: 1, coupling: 'ac' })).toBe(10);
  expect(inputRangeVpp({ vDiv: 0.05, position: 0, probe: 1, coupling: 'dc' })).toBe(1);
});
