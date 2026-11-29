import { useState } from 'react';
import { useApi } from '../../auth';
import { api, type ApiError } from '../../api';
import { useRouter } from '../../router';
import { Badge, Btn, Card, ErrorBox, Loading, fa, faMoney, useToast } from '../../ui';

interface RateRow {
  currency_key: string;
  name_fa: string;
  emoji: string;
  buy_rate: number;
  sell_rate: number;
  owned: number;
}

interface FxPayload {
  treasury: number;
  rates: RateRow[];
}

type Side = 'buy' | 'sell';

/** «💱 بازار ارز» — خرید و فروش ارز در بازار جهانی با نرخ‌های واقعی (قابل تنظیم توسط مدیر) */
export function FxPage() {
  const { navigate } = useRouter();
  const toast = useToast();
  const data = useApi<FxPayload>('/player/currency');
  const [busy, setBusy] = useState<string | null>(null);

  const state = data.data;
  const totalOwned = state?.rates.reduce((s, r) => s + (r.owned > 0 ? 1 : 0), 0) ?? 0;

  async function trade(rate: RateRow, side: Side, quantity: number) {
    const key = `${side}-${rate.currency_key}`;
    setBusy(key);
    try {
      await api.post(`/player/currency/${side}`, { currencyKey: rate.currency_key, quantity });
      toast(side === 'buy' ? `${rate.name_fa} خریداری شد ✅` : `${rate.name_fa} فروخته شد 💸`, 'ok');
      await data.reload();
    } catch (err) {
      toast((err as ApiError).message ?? 'خطا در انجام معامله.', 'err');
    } finally {
      setBusy(null);
    }
  }

  if (data.loading) return <Loading label="در حال بارگذاری بازار ارز…" />;
  if (data.error) return <ErrorBox message={data.error} onRetry={data.reload} />;

  return (
    <div className="mx-auto w-full max-w-lg space-y-4">
      <div className="relative overflow-hidden rounded-3xl border border-gold/25 bg-gradient-to-l from-gold/15 via-ink-800 to-ink-900 p-5 text-center shadow-card">
        <div aria-hidden className="pointer-events-none absolute -right-6 -top-8 select-none text-8xl opacity-10">💱</div>
        <div aria-hidden className="pointer-events-none absolute -left-5 bottom-2 select-none text-6xl opacity-10">🌍</div>
        <div className="relative">
          <div className="text-4xl">💱</div>
          <h1 className="mt-1 text-lg font-black tracking-tight text-gold-soft">بازار جهانی ارز</h1>
          <p className="mt-1 text-[11px] text-slate-400">نرخ‌ها توسط مدیر ربات تنظیم می‌شوند؛ معاملات از خزانه کشور انجام می‌شود.</p>
          <div className="mt-4 text-3xl font-black tabular-nums text-slate-50">{faMoney(state?.treasury ?? 0)} <span className="text-base font-bold text-gold-soft">سکه</span></div>
          <div className="mt-1 text-[10px] text-slate-400">موجودی خزانهٔ کشور شما</div>
        </div>
      </div>

      {totalOwned > 0 ? (
        <Card title="دارایی ارزی شما" emoji="💼">
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            {state!.rates.filter((r) => r.owned > 0).map((r) => (
              <div key={r.currency_key} className="rounded-2xl border border-white/10 bg-white/5 px-3 py-2 text-center">
                <div className="text-xl">{r.emoji}</div>
                <div className="mt-0.5 font-bold text-slate-200">{r.name_fa}</div>
                <div className="tabular-nums text-gold-soft">{fa(r.owned)} واحد</div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      {state!.rates.map((r) => (
        <RateCard key={r.currency_key} rate={r} busy={busy} onTrade={trade} />
      ))}

      <div className="pb-2 text-center">
        <button className="ww-btn ww-btn-ghost" onClick={() => navigate('/app/manage')}>⬅️ مدیریت کشور</button>
      </div>
    </div>
  );
}

function RateCard({ rate, busy, onTrade }: { rate: RateRow; busy: string | null; onTrade: (r: RateRow, s: Side, q: number) => void }) {
  const [qty, setQty] = useState<string>('10');
  const q = Math.max(0, Math.floor(Number(qty.replace(/[٬,\s]/g, '')) || 0));
  const buyTotal = q * rate.buy_rate;
  const sellTotal = q * rate.sell_rate;

  return (
    <Card>
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className="text-3xl">{rate.emoji}</span>
          <div>
            <div className="font-black text-slate-100">{rate.name_fa}</div>
            <div className="text-[10px] uppercase tracking-wider text-slate-500">{rate.currency_key}</div>
          </div>
        </div>
        {rate.owned > 0 ? <Badge tone="ok">موجودی: {fa(rate.owned)}</Badge> : <Badge>بدون موجودی</Badge>}
      </div>

      <div className="mt-3 grid grid-cols-2 gap-2 text-center text-[11px]">
        <div className="rounded-2xl border border-emerald-500/20 bg-emerald-500/5 px-2 py-2">
          <div className="text-slate-400">نرخ خرید</div>
          <div className="mt-0.5 text-sm font-black tabular-nums text-emerald-300">{faMoney(rate.buy_rate)}</div>
        </div>
        <div className="rounded-2xl border border-rose-500/20 bg-rose-500/5 px-2 py-2">
          <div className="text-slate-400">نرخ فروش</div>
          <div className="mt-0.5 text-sm font-black tabular-nums text-rose-300">{faMoney(rate.sell_rate)}</div>
        </div>
      </div>

      <div className="mt-3 flex items-center gap-2">
        <label className="w-24 shrink-0 text-[11px] text-slate-400">تعداد</label>
        <input
          className="ww-input w-full text-center tabular-nums"
          inputMode="numeric"
          value={qty}
          onChange={(e) => setQty(e.target.value)}
          placeholder="۱۰"
        />
      </div>

      <div className="mt-2 grid grid-cols-2 gap-2">
        <Btn variant="primary" disabled={busy !== null || q <= 0} onClick={() => onTrade(rate, 'buy', q)}>
          🛒 {busy === `buy-${rate.currency_key}` ? '…' : `خرید — ${faMoney(buyTotal)}`}
        </Btn>
        <Btn variant="danger" disabled={busy !== null || q <= 0 || rate.owned < q} onClick={() => onTrade(rate, 'sell', q)}>
          💸 {busy === `sell-${rate.currency_key}` ? '…' : `فروش — ${faMoney(sellTotal)}`}
        </Btn>
      </div>
    </Card>
  );
}
