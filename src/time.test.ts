import { addDays, isValidDate, localDate, parseDateTime, toLocalIso } from './time';

const NY = 'America/New_York';

describe('time', () => {
  it('formats instants with the local offset, across DST', () => {
    expect(toLocalIso(Date.parse('2026-11-27T13:00:00Z'), NY)).toBe('2026-11-27T08:00:00-05:00');
    expect(toLocalIso(Date.parse('2026-07-04T13:00:00Z'), NY)).toBe('2026-07-04T09:00:00-04:00');
    expect(toLocalIso(Date.parse('2026-07-04T13:00:00Z'), 'UTC')).toBe('2026-07-04T13:00:00+00:00');
    expect(toLocalIso(Date.parse('2026-07-04T13:00:00Z'), 'Asia/Kolkata')).toBe(
      '2026-07-04T18:30:00+05:30',
    );
  });

  it('reads times without an offset as local wall-clock time', () => {
    expect(parseDateTime('2026-11-27T08:00:00', NY)).toBe(Date.parse('2026-11-27T13:00:00Z'));
    expect(parseDateTime('2026-07-04T08:00', NY)).toBe(Date.parse('2026-07-04T12:00:00Z'));
    expect(parseDateTime('2026-07-04T08:00:00+01:00', NY)).toBe(Date.parse('2026-07-04T07:00:00Z'));
    expect(parseDateTime('nope', NY)).toBeNaN();
  });

  it('handles the DST changeover days', () => {
    // 2026-03-08: 02:00 EST jumps to 03:00 EDT. 2026-11-01: 02:00 EDT falls back to 01:00 EST.
    expect(toLocalIso(parseDateTime('2026-03-08T12:00:00', NY), NY)).toBe(
      '2026-03-08T12:00:00-04:00',
    );
    expect(toLocalIso(parseDateTime('2026-11-01T12:00:00', NY), NY)).toBe(
      '2026-11-01T12:00:00-05:00',
    );
  });

  it('gives the local calendar day', () => {
    expect(localDate(Date.parse('2026-11-28T03:00:00Z'), NY)).toBe('2026-11-27');
    expect(localDate(Date.parse('2026-11-28T05:00:00Z'), NY)).toBe('2026-11-28');
  });

  it('validates dates and steps across month ends', () => {
    expect(isValidDate('2028-02-29')).toBe(true);
    expect(isValidDate('2026-02-29')).toBe(false);
    expect(isValidDate('2026-1-01')).toBe(false);
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});
