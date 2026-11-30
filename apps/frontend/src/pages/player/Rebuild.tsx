import { useState } from 'react';
import { useApi } from '../../auth';
import { api, type ApiError } from '../../api';
import { fa, faDuration, useToast, Loading, ErrorBox, Modal } from '../../ui';
import { LightBackButton, LightCard, LightNote, LightSectionTitle, LightShell } from '../../components/Light';

interface ActiveProject {
  id: string;
  damagePercent: number;
  cost: number;
  startedAt: string;
  completesAt: string;
  progressPercent: number;
  remainingSeconds: number;
  remainingFa: string;
}
interface RepairSiteView {
  category: string;
  emoji: string;
  nameFa: string;
  actionLabel: string;
  descFa: string;
  damaged: boolean;
  damagePercent: number;
  incomePenaltyPercent: number;
  fullCost: number;
  repairCost: number;
  repairDurationSeconds: number;
  repairDurationFa: string;
  activeProjectId: string | null;
  activeProject: ActiveProject | null;
}
interface RepairProjectView {
  id: string;
  category: string;
  emoji: string;
  nameFa: string;
  damagePercent: number;
  cost: number;
  progressPercent: number;
  remainingSeconds: number;
  remainingFa: string;
}
interface ReconstructionState {
  treasury: number;
  incomeFactor: number;
  incomePenaltyPercent: number;
  damagedCount: number;
  activeProjectCount: number;
  sites: RepairSiteView[];
  projects: RepairProjectView[];
}

/** «🏗️ بازسازی و ترمیم کشور» — تعمیر زیرساخت‌های واقعاً آسیب‌دیده با هزینهٔ متناسب با خسارت (آینهٔ ربات) */
export function RebuildPage() {
  const toast = useToast();
  const state = useApi<ReconstructionState>('/player/reconstruction');
  const [confirm, setConfirm] = useState<RepairSiteView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const data = state.data;
  const treasury = data?.treasury ?? 0;

  async function repair(site: RepairSiteView) {
    setBusy(site.category);
    try {
      const res = await api.post<{ completed: boolean; nameFa: string; cost: number }>('/player/reconstruction/repair', { category: site.category });
      toast(res.completed ? `✅ ${site.emoji} ${site.nameFa} کاملاً بازسازی شد!` : `🚧 بازسازی ${site.nameFa} آغاز شد.`, 'ok');
      setConfirm(null);
      await state.reload();
    } catch (err) {
      toast((err as ApiError).message ?? 'خطایی رخ داد.', 'err');
    } finally {
      setBusy(null);
    }
  }

  return (
    <LightShell title="بازسازی کشور" emoji="🏗️">
      <p className="-mt-1 mb-3 px-1 text-[11px] leading-5 text-[#6b7280]">جنگ و بلایای طبیعی به زیرساخت‌های کشور آسیب می‌زنند. فقط بخش‌هایی که واقعاً آسیب دیده‌اند قابل بازسازی‌اند؛ یک کشور سالم چیزی برای تعمیر ندارد.</p>

      {state.loading ? <Loading label="در حال دریافت وضعیت بازسازی…" /> : null}
      {state.error ? <ErrorBox message={state.error} onRetry={state.reload} /> : null}

      {data ? (
        <>
          {/* خلاصه */}
          <div className="grid grid-cols-3 gap-2 text-center">
            {[
              { label: 'موجودی خزانه', value: `${fa(data.treasury)}`, emoji: '💰' },
              { label: 'آسیب فعال', value: `${fa(data.damagedCount)} بخش`, emoji: '🩹' },
              { label: 'پروژهٔ باز', value: `${fa(data.activeProjectCount)}`, emoji: '⏳' },
            ].map((s) => (
              <div key={s.label} className="rounded-2xl border border-black/5 bg-white p-2.5 shadow-sm">
                <div className="text-lg leading-none">{s.emoji}</div>
                <div className="mt-1 text-[11px] font-black tabular-nums">{s.value}</div>
                <div className="text-[9px] text-[#6b7280]">{s.label}</div>
              </div>
            ))}
          </div>

          {/* افت درآمد ملی */}
          {data.incomePenaltyPercent > 0 ? (
            <div className="mt-3 rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-center">
              <div className="text-[10px] font-bold text-red-400">افت درآمد ملی به دلیل خسارت</div>
              <div className="mt-0.5 text-2xl font-black tabular-nums text-red-500">{fa(data.incomePenaltyPercent)}٪</div>
              <div className="text-[9px] text-red-400">تا تکمیل بازسازی هر بخش، افت درآمد آن برقرار است؛ پس از بازسازی کامل به حالت عادی برمی‌گردد.</div>
            </div>
          ) : (
            <div className="mt-3 rounded-2xl border border-[#16a34a]/30 bg-[#16a34a]/5 px-4 py-3 text-center text-[11px] font-bold text-[#16a34a]">
              ✅ زیرساخت‌های کشور سالم است؛ افت درآمدی بابت خسارت وجود ندارد.
            </div>
          )}

          {/* پروژه‌های در حال بازسازی */}
          {data.projects.length > 0 ? (
            <section className="mt-3">
              <LightSectionTitle>پروژه‌های در حال بازسازی ⏳</LightSectionTitle>
              <div className="space-y-1.5">
                {data.projects.map((p) => (
                  <LightCard key={p.id} className="!p-3">
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <b className="truncate">{p.emoji} {p.nameFa} — بازسازی {fa(p.damagePercent)}٪ آسیب</b>
                      <span className="shrink-0 tabular-nums text-[#6b7280]">{p.remainingFa}</span>
                    </div>
                    <div className="mt-1.5 h-2.5 overflow-hidden rounded-full bg-black/10">
                      <div className="h-full rounded-full bg-[#16a34a] transition-all" style={{ width: `${p.progressPercent}%` }} />
                    </div>
                  </LightCard>
                ))}
              </div>
            </section>
          ) : null}

          {/* هفت بخش بازسازی */}
          <section className="mt-3">
            <LightSectionTitle>بخش‌های بازسازی 🏗️</LightSectionTitle>
            <div className="grid grid-cols-2 gap-2.5">
              {data.sites.map((s) => {
                const active = Boolean(s.activeProject);
                return (
                  <button
                    key={s.category}
                    onClick={() => (s.damaged && !active ? setConfirm(s) : undefined)}
                    disabled={!s.damaged || active}
                    className={`relative flex flex-col items-center gap-1 overflow-hidden rounded-2xl border p-3 pb-2.5 text-center shadow-sm transition active:scale-[0.98] ${
                      s.damaged ? 'border-black/5 bg-white hover:border-black/15' : 'border-black/5 bg-white/60'
                    }`}
                  >
                    {s.damaged ? (
                      <span className="absolute left-1.5 top-1.5 rounded-full bg-red-100 px-2 py-0.5 text-[9px] font-bold text-red-500">{fa(s.damagePercent)}٪ آسیب</span>
                    ) : (
                      <span className="absolute left-1.5 top-1.5 rounded-full bg-[#16a34a]/10 px-2 py-0.5 text-[9px] font-bold text-[#16a34a]">سالم ✅</span>
                    )}
                    <span className="pointer-events-none absolute -bottom-4 -right-3 select-none text-7xl opacity-[0.07]">{s.emoji}</span>
                    <span className="text-5xl leading-none drop-shadow">{s.emoji}</span>
                    <span className="mt-0.5 text-[13px] font-extrabold text-[#111827]">{s.actionLabel}</span>
                    <span className="min-h-8 text-[9px] leading-4 text-[#6b7280]">{s.descFa}</span>
                    <span
                      className={`mt-0.5 rounded-full px-3 py-1 text-[9px] font-bold tabular-nums ${
                        active ? 'bg-amber-100 text-amber-600' : s.damaged ? 'bg-[#111111] text-white' : 'bg-black/5 text-[#9ca3af]'
                      }`}
                    >
                      {active ? `⏳ ${fa(s.activeProject?.progressPercent ?? 0)}٪ — در حال بازسازی…` : s.damaged ? `بازسازی — ${fa(s.repairCost)}$` : 'بدون آسیب'}
                    </span>
                    {s.damaged && !active ? <span className="text-[8px] tabular-nums text-[#9ca3af]">زمان: {faDuration(s.repairDurationSeconds)}</span> : null}
                  </button>
                );
              })}
            </div>
          </section>
          <LightNote>هزینه و زمان هر تعمیر با شدت خسارت ثبت‌شده متناسب است. تا پایان پروژه، آسیب این بخش درآمد ملی را کم می‌کند؛ پس از تکمیل، درآمد به حالت عادی بازمی‌گردد.</LightNote>
        </>
      ) : null}

      {/* تأیید تعمیر */}
      <Modal
        open={Boolean(confirm)}
        title={confirm ? `${confirm.emoji} ${confirm.actionLabel}` : ''}
        onClose={() => setConfirm(null)}
        footer={
          confirm ? (
            <>
              <button className="rounded-xl border border-red-400 px-4 py-2 text-[12px] font-bold text-red-500" onClick={() => setConfirm(null)}>انصراف ❌</button>
              <button
                className="rounded-xl bg-[#16a34a] px-5 py-2 text-[12px] font-extrabold text-white disabled:opacity-40"
                disabled={busy === confirm.category || treasury < confirm.repairCost}
                onClick={() => void repair(confirm)}
              >
                {busy === confirm.category ? 'در حال ثبت…' : '✅ تأیید و تعمیر'}
              </button>
            </>
          ) : undefined
        }
      >
        {confirm ? (
          <div className="space-y-2 text-[12px] leading-7 text-[#374151]">
            <p>{confirm.descFa}</p>
            <div className="flex items-center justify-between rounded-xl bg-black/5 px-3 py-2">
              <span className="text-[#6b7280]">شدت خسارت</span>
              <b className="tabular-nums text-red-500">{fa(confirm.damagePercent)}٪</b>
            </div>
            <div className="flex items-center justify-between rounded-xl bg-black/5 px-3 py-2">
              <span className="text-[#6b7280]">هزینهٔ تعمیر</span>
              <b className="tabular-nums">{fa(confirm.repairCost)}$</b>
            </div>
            <div className="flex items-center justify-between rounded-xl bg-black/5 px-3 py-2">
              <span className="text-[#6b7280]">زمان بازسازی</span>
              <b>{confirm.repairDurationFa}</b>
            </div>
            <div className="flex items-center justify-between rounded-xl bg-black/5 px-3 py-2">
              <span className="text-[#6b7280]">افت درآمد تا تکمیل</span>
              <b className="tabular-nums text-red-500">{fa(confirm.incomePenaltyPercent)}٪</b>
            </div>
            <div className="flex items-center justify-between rounded-xl bg-black/5 px-3 py-2">
              <span className="text-[#6b7280]">خزانهٔ شما پس از پرداخت</span>
              <b className={`tabular-nums ${treasury - confirm.repairCost < 0 ? 'text-red-500' : ''}`}>{fa(treasury - confirm.repairCost)}$</b>
            </div>
            {treasury < confirm.repairCost ? <p className="text-[11px] font-bold text-red-500">موجودی ناکافی است.</p> : null}
          </div>
        ) : null}
      </Modal>

      <div className="mt-3 flex flex-col gap-2">
        <LightBackButton label="بازگشت به مدیریت کشور" to="/app/manage" />
      </div>
    </LightShell>
  );
}
