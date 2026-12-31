import {
  firstImportSlot,
  importRetry,
  importOrigin,
  importItemUrl,
  IMPORT_CYCLE_MS,
} from './import-adapters';
describe('programación de importaciones', () => {
  it('distribuye una primera revisión reproducible dentro de 48h', () => {
    const now = new Date('2026-01-01T00:00:00Z');
    const slots = Array.from(
      { length: 1000 },
      (_, i) => firstImportSlot('source:' + i, now).getTime() - now.getTime(),
    );
    expect(slots.every((n) => n >= 0 && n < IMPORT_CYCLE_MS)).toBe(true);
    expect(new Set(slots.map((n) => Math.floor(n / 3600000))).size).toBe(48);
    expect(firstImportSlot('source:1', now)).toEqual(
      firstImportSlot('source:1', now),
    );
  });
  it('espacia reintentos de 5 minutos hasta 6 horas más jitter', () => {
    expect(importRetry(1, 'a')).toBeGreaterThanOrEqual(300000);
    expect(importRetry(2, 'a')).toBeGreaterThan(importRetry(1, 'a'));
    expect(importRetry(100, 'a')).toBeLessThan(6 * 3600000 + 60000);
  });
  it('restringe fichas al origen HTTPS y no admite credenciales o recursos heredados', () => {
    expect(importOrigin('https://lacasadejuana.cl/')).toBe(
      'https://lacasadejuana.cl',
    );
    expect(
      importItemUrl('https://example.cl/casa/1', 'https://example.cl'),
    ).toContain('/casa/1');
    for (const url of [
      'http://example.cl',
      'https://127.0.0.1',
      'https://localhost',
      'https://u:p@example.cl',
      'https://mundobeat.cl',
    ])
      expect(() => importOrigin(url)).toThrow();
    for (const url of [
      'https://evil.cl/casa',
      'https://u:p@example.cl/casa',
      'https://example.cl/casa#x',
    ])
      expect(() => importItemUrl(url, 'https://example.cl')).toThrow();
  });
});
