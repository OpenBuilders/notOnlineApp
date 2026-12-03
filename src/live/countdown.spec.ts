import { countdownCadenceMs } from './countdown';

describe('countdownCadenceMs', () => {
  it.each([
    [24 * 3_600_000, 60_000], [60_001, 60_000], [60_000, 10_000], [15_001, 10_000], [15_000, 5_000], [1, 5_000],
  ])('%d ms left → every %d ms', (left, cadence) => expect(countdownCadenceMs(left)).toBe(cadence));
});
