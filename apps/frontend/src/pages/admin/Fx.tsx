import { useEffect, useState } from 'react';
import { api, type ApiError } from '../../api';
import { useApi } from '../../auth';
import { Badge, Btn, Card, ErrorBox, Loading, fa, faMoney, useToast } from '../../ui';

interface RateRow {
  currency_key: string;
  name_fa: string;
  emoji: string;
  buy_rate: number;
  sell_rate: number;
  updated_at?: number;
}

/** «💱 نرخ ارزها» — تنظیم نرخ خرید و فروش هر ارز توسط مدیر اصلی (از راه دور، بدون دیپلوی مجدد) */
export function AdminFxPage() {
  const toast = useToast();
  const data = useApi<{ rates: RateRow[] }>('/admin/currency-rates');
  const [drafts, setDrafts] = useState<Record<string, { buy: string; sell: string }>>({});
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!data.data) return;
    setDrafts((d) => {
      const next = { ...d };
      for (const r of data.data!.rates) {
        if (!next[r.currency_key]) next[r.currency_key] = { buy: String(r.buy_rate), sell: String(r.sell_rate) };
      }
      return next;
    });
  }, [data.data]);

  async function save(r: RateRow) {
    const d = drafts[r.currency_key];
    if (!d) return;
    const buy = Number(String(d.buy).replace(/[^\d.]/g, ''));
    const sell = Number(String(d.sell).replace(/[^\d.]/g, ''));
    if (!Number.isFinite(buy) || buy <= 0 || !Number.isFinite(sell) || sell <= 0) {
      toast('نرخ معتبر وارد کنید.', 'err');
      return;
    }
    if (sell > buy) {
      toast('نرخ فروش نمی‌تواند از نرخ خرید بیشتر باشد.', 'err');
      return;
    }
    setBusy(r.currency_key);
    try {
      await api.put(`/admin/currency-rates/${r.currency_key}`, { buyRate: Math.floor(buy), sellRate: Math.floor(sell) });
      toast(`${r.name_fa} ذخیره شد.`, 'ok');
      await data.reload();
    } catch (err) {
      toast((err as ApiError).message ?? 'خطا در ذخیره نرخ.', 'err');
    } finally {
      setBusy(null);
    }
  }

  if (data.loading) return <Loading label="در حال بارگذاری نرخ ارزها…" />;
  if (data.error) return <ErrorBox message={data.error} onRetry={data.reload} />;

  return (
    <div className="space-y-3">
      <h1 className="text-base font-extrabold">💱 نرخ بازار جهانی ارز</h1>
      <p className="text-[11px] leading-6 text-slate-400">
        نرخ‌ها به سکهٔ بازی محاسبه می‌شود و بلافاصله در بازار ارز ربات و Mini App اعمال می‌شود. هیچ مقداری هاردکد نیست؛ برای تغییر بنویسید و ذخیره کنید.
      </p>

      {data.data!.rates.map((r) => {
        const d = drafts[r.currency_key] ?? { buy: String(r.buy_rate), sell: String(r.sell_rate) };
        const dirty = Number(d.buy) !== r.buy_rate || Number(d.sell) !== r.sell_rate;
        return (
          <Card key={r.currency_key}>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-2xl">{r.emoji}</span>
                <div>
                  <div className="font-black text-slate-100">{r.name_fa}</div>
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">{r.currency_key}</div>
                </div>
              </div>
              <Badge>{r.currency_key.toUpperCase()}</Badge>
            </div>
            <div className="mt-2 grid grid-cols-2 gap-2 text-[11px]">
              <label className="space-y-1">
                <span className="text-slate-400">نرخ خرید (سکه)</span>
                <input
                  className="ww-input w-full text-left tabular-nums"
                  inputMode="numeric"
                  dir="ltr"
                  value={d.buy}
                  onChange={(e) => setDrafts((s) => ({ ...s, [r.currency_key]: { ...d, buy: e.target.value } }))}
                />
              </label>
              <label className="space-y-1">
                <span className="text-slate-400">نرخ فروش (سکه)</span>
                <input
                  className="ww-input w-full text-left tabular-nums"
                  inputMode="numeric"
                  dir="ltr"
                  value={d.sell}
                  onChange={(e) => setDrafts((s) => ({ ...s, [r.currency_key]: { ...d, sell: e.target.value } }))}
                />
              </label>
            </div>
            <div className="mt-2 flex items-center justify-between gap-2">
              <div className="text-[10px] text-slate-500">
                سود/زیان هر واحد: <b className="tabular-nums text-gold-soft">{faMoney(Math.max(0, r.buy_rate - r.sell_rate))}</b>
              </div>
              <Btn variant="primary" disabled={!dirty || busy === r.currency_key} onClick={() => save(r)}>
                {busy === r.currency_key ? '…' : '💾 ذخیره'}
              </Btn>
            </div>
          </Card>
        );
      })}

      <div className="pb-2 text-center text-[10px] leading-6 text-slate-500">💡 مقادیر Seed فقط برای مرحلهٔ تست‌اند؛ اگر دیتابیس بازی واقعی شد، حتماً اول نرخ‌های واقعی بازار را اینجا ثبت کنید.</div>
    </div>
  );
}
