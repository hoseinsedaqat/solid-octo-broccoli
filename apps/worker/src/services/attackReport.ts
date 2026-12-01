import { normalizeAttackType, attackTypeLabelFa, attackTypeNameFa, type AttackType } from '@ww/shared';
import { escapeHtml } from '../bot/telegram';

export interface AttackEquipmentEntry {
  categoryKey?: string | null;
  quantity: number;
  emoji?: string;
  nameFa?: string;
}

export interface AttackReportInput {
  type: string | null | undefined;
  stage: 'launch' | 'result';
  fired: number;
  intercepted?: number;
  hit?: number;
  attacker: { name: string; flag: string };
  defender: { name: string; flag: string };
  equipment: AttackEquipmentEntry[];
  /** خط عملکرد دفاعی (فقط مرحلهٔ result) */
  defenseLine?: string;
  /** خطوط خسارت (فقط مرحلهٔ result) */
  damageLines?: string[];
}

/** گروه‌بندی «نیروهای به‌کاررفته» به تفکیک نوع عملیات — مطابق مشخصات: زمینی=تانک و پیاده، هوایی=جنگنده و موشک، دریایی=تجهیزات دریایی */
const UNIT_GROUPS: Record<AttackType, Array<{ label: string; cats: string[] }>> = {
  land: [
    { label: '🪖 تانک و نفربر', cats: ['tanks', 'apc'] },
    { label: '👥 نیروی پیاده', cats: ['soldiers'] },
    { label: '🧨 توپخانه', cats: ['artillery'] },
    { label: '🚀 راکت', cats: ['rockets'] },
  ],
  air: [
    { label: '✈️ جنگنده', cats: ['fighters'] },
    { label: '🚁 بالگرد', cats: ['helicopters'] },
    { label: '🛸 پهپاد', cats: ['drones'] },
    { label: '🚀 موشک', cats: ['missiles'] },
  ],
  naval: [
    { label: '🚢 ناو', cats: ['ships'] },
    { label: '⚓ زیردریایی', cats: ['submarines'] },
    { label: '🚀 موشک', cats: ['missiles'] },
  ],
};

/** «نیروهای به‌کاررفته» به تفکیک دسته — صفرها حذف می‌شوند */
export function unitBreakdownFa(type: string | null | undefined, equipment: AttackEquipmentEntry[]): string[] {
  const t = normalizeAttackType(type) ?? 'air';
  const sums = new Map<string, number>();
  for (const e of equipment) {
    const key = e.categoryKey ?? '';
    sums.set(key, (sums.get(key) ?? 0) + (Number(e.quantity) || 0));
  }
  return UNIT_GROUPS[t]
    .map((g) => ({ label: g.label, n: g.cats.reduce((s, c) => s + (sums.get(c) ?? 0), 0) }))
    .filter((g) => g.n > 0)
    .map((g) => `${g.label}: <b>${g.n.toLocaleString('en-US')}</b>`);
}

/**
 * گزارش حمله برای کانال رسمی Worldwar140 — فشرده ولی کامل (≤۱۰۲۴ نویسه برای کپشن رسانه).
 * همیشه شامل: نوع حمله، پرچم + نام کشور مهاجم و مدافع، تفکیک واحدها، و آمار عملیات.
 */
export function buildAttackReport(input: AttackReportInput): { title: string; body: string } {
  const t = normalizeAttackType(input.type) ?? 'air';
  const label = attackTypeLabelFa(t);
  const attacker = `${input.attacker.flag} <b>${escapeHtml(input.attacker.name)}</b>`;
  const defender = `${input.defender.flag} <b>${escapeHtml(input.defender.name)}</b>`;
  const breakdown = unitBreakdownFa(t, input.equipment);

  const head = [
    `⚔️ <b>مهاجم:</b> ${attacker}`,
    `🛡️ <b>هدف:</b> ${defender}`,
    `نوع عملیات: ${label}`,
    '',
    '🪖 <b>نیروهای به‌کاررفته:</b>',
    ...(breakdown.length ? breakdown : ['—']),
  ];

  if (input.stage === 'launch') {
    return {
      title: `🚨 حملهٔ ${attackTypeNameFa(t)} گزارش شد!`,
      body: [
        ...head,
        '',
        `🚀 شلیک‌شده: <b>${input.fired.toLocaleString('en-US')} فروند</b>`,
        '🛡️ وضعیت دفاع: <b>در انتظار واکنش مدافع</b>',
        '',
        '📰 سامانهٔ دفاعی کشور هدف از حمله مطلع شده و فرصت واکنش دارد.',
      ].join('\n'),
    };
  }

  const fired = input.fired;
  const intercepted = input.intercepted ?? 0;
  const hit = input.hit ?? Math.max(0, fired - intercepted);
  return {
    title: '🚀 گزارش نهایی برخورد موشکی',
    body: [
      ...head,
      '',
      `📊 شلیک‌شده: <b>${fired.toLocaleString('en-US')}</b> · 🚫 رهگیری: <b>${intercepted.toLocaleString('en-US')}</b> · 💥 اصابت: <b>${hit.toLocaleString('en-US')}</b>`,
      ...(input.defenseLine ? [`🛡️ دفاع: ${input.defenseLine}`] : []),
      '',
      '💥 <b>خسارات وارده:</b>',
      ...(input.damageLines ?? []),
    ].join('\n'),
  };
}
