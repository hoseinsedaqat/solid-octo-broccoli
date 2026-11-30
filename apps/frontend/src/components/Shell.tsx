import { useState, type ReactNode } from 'react';
import { useAuth } from '../auth';
import { useRouter } from '../router';
import { api } from '../api';
import { Badge, Loading, fa } from '../ui';
import { tg } from '../telegram';

const PLAYER_NAV: { path: string; label: string; emoji: string }[] = [
  { path: '/app/player', label: 'خانه', emoji: '🏠' },
  { path: '/app/manage', label: 'مدیریت', emoji: '🏛️' },
  { path: '/app/shop', label: 'فروشگاه', emoji: '🛒' },
  { path: '/app/military', label: 'نظامی', emoji: '🛡️' },
  { path: '/app/wars', label: 'جنگ', emoji: '⚔️' },
  { path: '/app/build', label: 'ساخت‌وساز', emoji: '🏗️' },
  { path: '/app/ranking', label: 'رتبه‌', emoji: '🏆' },
  { path: '/app/bank', label: 'بانک', emoji: '🏦' },
  { path: '/app/fx', label: 'بازار ارز', emoji: '💱' },
  { path: '/app/rewards', label: 'جوایز', emoji: '🎁' },
  { path: '/app/friends', label: 'دیپلماسی', emoji: '🕊️' },
  { path: '/app/statements', label: 'بیانیه', emoji: '📣' },
  { path: '/app/profile', label: 'پروفایل', emoji: '👤' },
];

const ADMIN_NAV: { path: string; label: string; emoji: string }[] = [
  { path: '/app/admin', label: 'داشبورد', emoji: '📊' },
  { path: '/app/admin/nations', label: 'کشورها', emoji: '🌍' },
  { path: '/app/admin/users', label: 'کاربران', emoji: '👥' },
  { path: '/app/admin/determine-country', label: 'تعیین کشور', emoji: '🚩' },
  { path: '/app/admin/equipment', label: 'تجهیزات', emoji: '🔧' },
  { path: '/app/admin/starter', label: 'بسته اولیه', emoji: '📦' },
  { path: '/app/admin/economy', label: 'اقتصاد', emoji: '💰' },
  { path: '/app/admin/war', label: 'جنگ', emoji: '⚔️' },
  { path: '/app/admin/diplomacy', label: 'دیپلماسی', emoji: '🕊️' },
  { path: '/app/admin/ranking', label: 'رتبه‌بندی', emoji: '🏆' },
  { path: '/app/admin/currency', label: 'نرخ ارز', emoji: '💱' },
  { path: '/app/admin/vip-prices', label: 'قیمت VIP', emoji: '💎' },
  { path: '/app/admin/branding', label: 'برندینگ', emoji: '🏷️' },
  { path: '/app/admin/broadcast', label: 'اطلاع‌رسانی', emoji: '📣' },
  { path: '/app/admin/jobs', label: 'کران', emoji: '⏱️' },
  { path: '/app/admin/audit', label: 'گزارش‌ها', emoji: '📜' },
  { path: '/app/admin/settings', label: 'تنظیمات', emoji: '⚙️' },
];

export function Shell({ children }: { children: ReactNode }) {
  const { me, status, isAdmin, refresh, logout } = useAuth();
  const { path, navigate } = useRouter();
  const [menuOpen, setMenuOpen] = useState(false);

  // only a genuine in-flight check may block the screen; an anonymous visitor must reach <Login/>
  if (status === 'loading') return <Loading label="در حال ورود…" />;
  if (!me) return <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col px-3 pt-6">{children}</div>;

  // «حذف کامل کشور» توسط مدیر بازی → مدیر قبلی تا انتخاب کشور/گروهک جدید هیچ چیزی از بازی نمی‌بیند
  if (me.needsNationReset && !(isAdmin && path.startsWith('/app/admin'))) {
    return (
      <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col items-center justify-center px-6 text-center">
        <div className="text-5xl">🏳️</div>
        <p className="mt-4 text-base font-extrabold text-slate-100">هنوز کشوری انتخاب نکرده‌اید!</p>
        <p className="mt-2 text-[12px] leading-6 text-slate-300">برای شروع دوبارهٔ بازی، ابتدا کشور یا گروهک خود را انتخاب کنید.</p>
        <button className="ww-btn ww-btn-primary mt-6" onClick={() => tg.raw?.close?.()}>
          بازگشت به ربات و انتخاب کشور
        </button>
        <p className="mt-3 text-[10px] text-slate-500">در ربات /start بزنید و کشور یا گروهک خود را برگزینید؛ پس از انتخاب، این صفحه باز می‌شود.</p>
      </div>
    );
  }

  const nav = isAdmin && path.startsWith('/app/admin') ? ADMIN_NAV : PLAYER_NAV;
  const nations = me.nationIds ?? [];
  const view = me.view?.nation;
  const active = nations.length > 0;

  return (
    <div className="mx-auto flex min-h-full w-full max-w-3xl flex-col">
      <header className="sticky top-0 z-30 border-b border-white/10 bg-ink-950/85 backdrop-blur">
        <div className="flex items-center justify-between gap-2 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="grid h-9 w-9 shrink-0 place-items-center rounded-2xl border border-gold/30 bg-gradient-to-br from-gold/25 to-amber-700/20 text-lg shadow-[0_0_18px_-4px_rgba(240,180,41,0.5)]">🌍</span>
            <div className="min-w-0 leading-tight">
              <span className="ww-text-gradient block truncate text-[15px] font-black tracking-tight">{me.branding?.gameName ?? 'World War'}</span>
              <span className="block text-[9px] font-semibold uppercase tracking-[0.2em] text-slate-500">strategic command</span>
            </div>
            {isAdmin ? <Badge tone="warn">مدیر</Badge> : null}
          </div>
          <div className="flex items-center gap-1">
            {active ? (
              <button className="ww-btn ww-focus border-gold/20 bg-gold/10 text-gold-soft" onClick={() => navigate('/app/player/nation')}>
                <span className="text-base leading-none">{view?.flag ?? '🏳️'}</span>
                <span className="max-w-24 truncate">{view?.name ?? 'کشور'}</span>
              </button>
            ) : null}
            <button className="ww-btn ww-btn-ghost" onClick={() => setMenuOpen((v) => !v)} aria-label="منو">
              ⋯
            </button>
          </div>
        </div>

        {menuOpen ? (
          <div className="border-t border-white/10 px-3 py-2 text-xs">
            <div className="mb-2 flex items-center justify-between text-slate-400">
              <span>کاربر: {me.username ? `@${me.username}` : `#${fa(me.telegramId)}`}</span>
              <span>نقش: {me.role === 'super_admin' ? 'مدیر ارشد' : me.role === 'admin' ? 'مدیر' : 'بازیکن'}</span>
            </div>
            <div className="flex flex-wrap gap-1">
              {nations.length > 1 ? (
                <button
                  className="ww-btn"
                  onClick={async () => {
                    const current = me.activeNationId ?? nations[0];
                    const next = nations[(nations.indexOf(current) + 1) % nations.length];
                    await api.post('/auth/switch-nation', { nationId: next });
                    await refresh();
                    setMenuOpen(false);
                  }}
                >
                  🔄 تغییر کشور
                </button>
              ) : null}
              <button className="ww-btn" onClick={() => navigate('/app/profile')}>
                ⚙️ کشور من
              </button>
              <button
                className="ww-btn ww-btn-danger"
                onClick={async () => {
                  await logout();
                }}
              >
                خروج
              </button>
            </div>
          </div>
        ) : null}
      </header>

      <nav className="sticky top-[52px] z-20 overflow-x-auto border-b border-white/5 bg-ink-900/80 px-2 py-2 backdrop-blur" style={{ scrollbarWidth: 'none' }}>
        <div className="flex gap-1">
          {nav.map((item) => {
            const MANAGE_PREFIXES = ['/app/manage', '/app/soon', '/app/resources', '/app/market', '/app/trade', '/app/contracts', '/app/economy-hub', '/app/economy', '/app/industries', '/app/arsenal', '/app/army', '/app/security', '/app/population', '/app/rebuild'];
            const isActive = item.path === path || (item.path !== '/app/player' && item.path !== '/app/admin' && path.startsWith(item.path)) || (item.path === '/app/manage' && MANAGE_PREFIXES.some((pre) => path.startsWith(pre)));
            return (
              <button key={item.path} className={`ww-tab ww-focus ${isActive ? 'ww-nav-active' : 'hover:bg-white/5'}`} onClick={() => navigate(item.path)} aria-current={isActive ? 'page' : undefined}>
                <span className="ml-1">{item.emoji}</span>
                {item.label}
              </button>
            );
          })}
        </div>
      </nav>

      <main className="flex-1 px-3 pb-8 pt-3">{active || isAdmin ? children : <NoNation />}</main>
    </div>
  );
}

function NoNation() {
  const { me } = useAuth();
  const link = (me as { botDeepLink?: string } & Record<string, any>).branding;
  void link;
  return (
    <div className="mx-auto mt-10 max-w-md px-4 text-center">
      <div className="text-5xl">🏳️</div>
      <h2 className="mt-3 text-base font-bold">هنوز کشوری نساخته‌اید</h2>
      <p className="mt-2 text-sm leading-6 text-slate-300">
        ساخت کشور از داخل ربات انجام می‌شود: در تلگرام /start را بفرستید، نام کشور، نام رهبر و پرچم را انتخاب کنید. بعد از آن اقتصاد، ارتش، دیپلماسی و بیانیه‌ها همین‌جا باز می‌شوند.
      </p>
    </div>
  );
}
