import { useEffect, useState } from 'react';
import { api, type ApiError } from '../../api';
import { useApi } from '../../auth';
import { Badge, Btn, Card, ErrorBox, Loading, fa, useToast } from '../../ui';

interface VipPriceRow {
  key: string;
  name_fa: string;
  flag: string;
  price_toman: number;
  claimedBy: number | null;
  claimedAt: number | null;
}

/** «💎 قیمت کشورهای VIP» — تغییر قیمت فروش VIP توسط مدیر؛ بلافاصله در ربات اعمال می‌شود */
export function AdminVipPricesPage() {
  const toast = useToast();
  const data = useApi<{ prices: VipPriceRow[] }>('/admin/vip-prices');
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!data.data) return;
    setDrafts((d) => {
      const next = { ...d };
      for (const r of data.data!.prices) {
        if (!next[r.key]) next[r.key] = String(r.price_toman);
      }
      return next;
    });
  }, [data.data]);

  async function save(r: VipPriceRow) {
    const raw = drafts[r.key] ?? '';
    const price = Number(String(raw).replace(/[^\d]/g, ''));
    if (!Number.isFinite(price) || price < 0) {
      toast('قیمت معتبر وارد کنید (تومان).', 'err');
      return;
    }
    setBusy(r.key);
    try {
      await api.put(`/admin/vip-prices/${r.key}`, { priceToman: Math.floor(price) });
      toast(`قیمت ${r.name_fa} ذخیره شد.`, 'ok');
      await data.reload();
    } catch (err) {
      toast((err as ApiError).message ?? 'خطا در ذخیره قیمت.', 'err');
    } finally {
      setBusy(null);
    }
  }

  if (data.loading) return <Loading label="در حال بارگذاری قیمت‌های VIP…" />;
  if (data.error) return <ErrorBox message={data.error} onRetry={data.reload} />;

  return (
    <div className="space-y-3">
      <h1 className="text-base font-extrabold">💎 قیمت کشورهای VIP</h1>
      <p className="text-[11px] leading-6 text-slate-400">
        قیمت‌های تومانی کشورهای VIP همین‌جا تغییر می‌کنند و بدون دیپلوی در ربات اعمال می‌شوند. خرید VIP فقط پس از هماهنگی
        با <span dir="ltr" className="text-gold-soft">@Reza_78991</span> و تأیید شما (از «🚩 تعیین کشور») ثبت می‌شود؛ کشور فروخته‌شده
        از فهرست انتخاب بازیکنان حذف می‌شود و قیمتش قفل می‌شود.
      </p>

      {data.data!.prices.map((r) => {
        const d = drafts[r.key] ?? String(r.price_toman);
        const dirty = Number(String(d).replace(/[^\d]/g, '') || '0') !== r.price_toman;
        const claimed = r.claimedBy !== null;
        return (
          <Card key={r.key}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-2xl">{r.flag}</span>
                <div>
                  <div className="font-black text-slate-100">{r.name_fa}</div>
                  <div className="text-[10px] text-slate-500">{r.key}</div>
                </div>
              </div>
              {claimed ? <Badge tone="ok">فروخته شد 🔒</Badge> : <Badge tone="warn">موجود</Badge>}
            </div>
            <div className="mt-2 flex items-center gap-2">
              <input
                className="ww-input tabular-nums"
                inputMode="numeric"
                placeholder="قیمت به تومان"
                value={d}
                onChange={(e) => setDrafts((m) => ({ ...m, [r.key]: e.target.value }))}
                disabled={claimed || busy === r.key}
                aria-label={`قیمت ${r.name_fa}`}
              />
              <span className="whitespace-nowrap text-[10px] text-slate-500">تومان</span>
              <Btn variant="primary" onClick={() => void save(r)} loading={busy === r.key} disabled={claimed || !dirty}>
                ذخیره
              </Btn>
            </div>
            <p className="mt-1 text-[10px] text-slate-500">عرضهٔ فعلی: {fa(r.price_toman)} تومان</p>
          </Card>
        );
      })}
    </div>
  );
}
