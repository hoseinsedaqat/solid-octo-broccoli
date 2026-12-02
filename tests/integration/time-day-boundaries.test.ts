import { describe, expect, it } from 'vitest';
import { dayKey, tehranDayKey, faDateLong, faTimeShort } from '../../apps/worker/src/core/format';

const epoch = (iso: string) => Date.parse(iso) / 1000;
describe('مرز روز تهران و کلیدهای پایدار UTC', () => {
  it('کلید سود تهران ساعت ۲۰:۳۰ UTC عوض می‌شود، ولی کلید دفتر و جایزه در نیمه‌شب UTC', () => {
    const beforeTehran=epoch('2026-06-10T20:29:59Z'), afterTehran=beforeTehran+1;
    expect([tehranDayKey(beforeTehran),tehranDayKey(afterTehran)]).toEqual(['2026-06-10','2026-06-11']);
    expect([dayKey(beforeTehran),dayKey(afterTehran)]).toEqual(['2026-06-10','2026-06-10']);
    const beforeUtc=epoch('2026-06-10T23:59:59Z'),afterUtc=beforeUtc+1;
    expect([dayKey(beforeUtc),dayKey(afterUtc)]).toEqual(['2026-06-10','2026-06-11']);
    expect([tehranDayKey(beforeUtc),tehranDayKey(afterUtc)]).toEqual(['2026-06-11','2026-06-11']);
    expect(faDateLong(afterTehran)).toBe(new Date(afterTehran*1000).toLocaleDateString('fa-IR',{timeZone:'Asia/Tehran',year:'numeric',month:'long',day:'numeric'}));
    expect(faTimeShort(afterTehran)).toBe(new Date(afterTehran*1000).toLocaleTimeString('fa-IR',{timeZone:'Asia/Tehran',hour:'2-digit',minute:'2-digit'}));
  });
});
