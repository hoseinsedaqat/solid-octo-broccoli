import { useEffect, useState } from 'react';
import { api, type ApiError } from '../../api';
import { useAuth } from '../../auth';
import { Btn, Card, Grid, Stat, fa, useToast } from '../../ui';
import { useApi } from '../../auth';
import { AdminBlock } from './shared';

interface AssignResult {
  nationId: number;
  nationName: string;
  created: boolean;
  catalogKey: string | null;
  channelDelivered: boolean;
  user: { id: number; telegramId: number; firstName: string | null; username: string | null };
}

interface CatalogRow {
  key: string;
  name_fa: string;
  flag: string;
  tier: 'vip' | 'medium' | 'regular' | 'group';
  price_toman: number | null;
  owner_user_id: number | null;
}

const TIER_LABEL: Record<CatalogRow['tier'], string> = {
  vip: 'VIP',
  medium: 'متوسط',
  regular: 'معمولی',
  group: 'گروهک',
};

/** «🚩 تعیین کشور بازیکن» (فقط مدیران): آیدی عددی تلگرام + نام کشور — مثلاً پس از تأیید پرداخت VIP */
export function AdminDetermineCountry() {
  const { me } = useAuth();
  const toast = useToast();
  const canWrite = me?.role === 'super_admin' || Boolean(me?.permissions?.users?.write);
  const catalog = useApi<{ catalog: CatalogRow[] }>('/admin/catalog');

  const [telegramId, setTelegramId] = useState('');
  const [countryName, setCountryName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<AssignResult | null>(null);

  const available = (catalog.data?.catalog ?? []).filter((r) => r.owner_user_id === null);

  async function submit() {
    setError(null);
    setResult(null);
    const id = Number(telegramId.replace(/[^\d]/g, ''));
    const name = countryName.trim();
    if (!Number.isFinite(id) || id <= 0) {
      setError('آیدی عددی تلگرام نامعتبر است.');
      return;
    }
    if (name.length < 3) {
      setError('نام کشور باید دست‌کم ۳ نویسه باشد.');
      return;
    }
    if (name.length > 30) {
      setError('نام کشور حداکثر ۳۰ نویسه می‌تواند باشد.');
      return;
    }
    setBusy(true);
    try {
      const res = await api.post<AssignResult>('/admin/determine-country', { telegramId: id, countryName: name });
      setResult(res);
      toast(res.channelDelivered ? '🚩 کشور ثبت شد و خبرش در کانال منتشر شد.' : '🚩 کشور ثبت شد (کانال در دسترس نبود؛ در فید اخبار بازی ذخیره شد).', 'ok');
    } catch (e) {
      setError((e as ApiError).message);
      toast((e as ApiError).message, 'err');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3">
      <h1 className="text-base font-extrabold">🚩 تعیین کشور بازیکن</h1>
      <p className="text-[11px] leading-6 text-slate-400">
        آیدی عددی بازیکن و نام کشور را وارد کنید (می‌توانید از فهرست موجود انتخاب کنید یا نام سفارشی بنویسید — مثلاً
        «نیوزیلند»). اگر بازیکن قبلاً کشور داشته باشد، کشور دوم اختصاص داده نمی‌شود. پس از ثبت موفق، یک‌بار به‌صورت خودکار
        در کانال رسمی «اختصاص کشور جدید» منتشر می‌شود.
      </p>

      <AdminBlock section="users" title="تعیین کشور" emoji="🚩">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!canWrite || busy) return;
            void submit();
          }}
          className="space-y-3"
        >
          <label className="block">
            <span className="mb-1 block text-[11px] text-slate-400">آیدی عددی تلگرام بازیکن</span>
            <input
              className="ww-input tabular-nums"
              inputMode="numeric"
              placeholder="مثلاً 812345678"
              value={telegramId}
              onChange={(e) => { setTelegramId(e.target.value); setResult(null); }}
              disabled={!canWrite || busy}
              autoFocus
            />
          </label>
          <label className="block">
            <span className="mb-1 block text-[11px] text-slate-400">نام کشور یا گروهک</span>
            <input
              className="ww-input"
              placeholder="مثلاً هند یا جم‌هورستان"
              value={countryName}
              maxLength={30}
              list="catalog-options"
              onChange={(e) => { setCountryName(e.target.value); setResult(null); }}
              disabled={!canWrite || busy}
            />
            <datalist id="catalog-options">
              {available.map((r) => (
                <option key={r.key} value={r.name_fa}>
                  {r.flag} {r.name_fa} — {TIER_LABEL[r.tier]}{r.price_toman ? ` · ${r.price_toman.toLocaleString('fa-IR')} تومان` : ''}
                </option>
              ))}
            </datalist>
            <span className="mt-1 block text-[9px] text-slate-500">
              ۳ تا ۳۰ نویسه · گزینه‌های کاتالوگِ موجود در فهرست می‌آیند (فروخته‌شده‌ها نمایش داده نمی‌شوند)؛ نام سفارشی هم مجاز است
            </span>
          </label>

          {error ? <div className="rounded-xl border border-danger/40 bg-danger/10 p-2 text-[11px] text-danger">{error}</div> : null}

          <Btn type="submit" variant="primary" loading={busy} disabled={!canWrite} className="w-full">
            {busy ? 'در حال ثبت…' : '🚩 ثبت کشور برای بازیکن و انتشار در کانال'}
          </Btn>
        </form>
      </AdminBlock>

      {result ? (
        <Card title="کشور ثبت شد" emoji="🆕">
          <Grid cols={2}>
            <Stat label="کشور" value={<span className="text-gold-soft">{result.nationName}</span>} />
            <Stat label="شناسه کشور" value={`#${fa(result.nationId)}`} />
            <Stat label="بازیکن" value={result.user.firstName ?? '—'} />
            <Stat label="آیدی تلگرام" value={`#${fa(result.user.telegramId)}`} />
            <Stat label="یوزرنیم" value={result.user.username ? `@${result.user.username}` : '—'} />
            <Stat label="کانال رسمی" value={result.channelDelivered ? 'منتشر شد ✅' : 'در فید اخبار بازی ذخیره شد'} tone={result.channelDelivered ? 'ok' : 'warn'} />
          </Grid>
          <p className="mt-2 text-[10px] leading-5 text-slate-500">
            بستهٔ اولیه (خزانه، تجهیزات و درآمد پایه) به کشور تازه اعطا شد و بازیکن بلافاصله می‌تواند بازی کند. اگر نام کشور
            با یک گزینهٔ کاتالوگ (مثلاً «هند») یکی بود، آن گزینه دیگر در فهرست انتخاب بازیکنان دیده نمی‌شود.
          </p>
        </Card>
      ) : null}
    </div>
  );
}
