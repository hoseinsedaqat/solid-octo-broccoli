import type { Db } from '../core/db';
import { sql } from '../core/sql';
import type { NationRow } from '../db/queries';
import type { SettingsBundle } from '../core/settings';
import { ensureNationExt } from '../db/queries';
import { populationState } from './populationService';
import { buildNationView } from './nationService';
import { securityState } from './securityService';
import { inventoryView } from './shopService';
import { formatNumber } from '../core/format';

const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

export interface NationalStatus {
  treasury: number;
  totalScore: number;
  worldRank: number;
  population: { total: number; children: number; youth: number; adults: number; elders: number };
  social: { satisfaction: number; health: number; education: number; welfare: number; employment: number; unemployment: number };
  political: { government: string; religion: string; security: number; stability: number };
  military: { power: number; readiness: number; defense: number };
  status: 'stable' | 'warning' | 'crisis';
}

export async function nationalStatus(db: Db, nation: NationRow, settings: SettingsBundle, env?: Partial<import('../types').Env>): Promise<NationalStatus> {
  const [ext, pop, view] = await Promise.all([ensureNationExt(db, nation.id), populationState(db, nation), buildNationView(db, nation, settings, { env })]);

  const total = pop.total;
  // ساختار جمعیتی پایدار و وابسته به سطح آموزش/بهداشت — همیشه جمعش برابر جمعیت کل است
  const childrenShare = clamp(0.24 - pop.hospitalLevel * 0.004, 0.15, 0.3);
  const youthShare = clamp(0.27 - pop.schoolLevel * 0.002, 0.2, 0.32);
  const eldersShare = clamp(0.09 + pop.hospitalLevel * 0.004, 0.06, 0.16);
  const children = Math.round(total * childrenShare);
  const youth = Math.round(total * youthShare);
  const elders = Math.round(total * eldersShare);
  const adults = Math.max(0, total - children - youth - elders);

  const hospital = Math.max(1, ext?.hospital_level ?? pop.hospitalLevel);
  const education = Math.max(1, ext?.education_level ?? pop.schoolLevel);
  const housing = Math.max(1, ext?.housing_level ?? pop.housingLevel);
  const police = Number(ext?.police ?? 0);
  const border = Number(ext?.border_level ?? 1);

  const health = clamp(Math.round(40 + hospital * 6), 5, 99);
  const educationScore = clamp(Math.round(35 + education * 6.5), 5, 99);
  const welfare = clamp(Math.round(38 + housing * 6), 5, 99);
  const employment = Math.round(pop.employmentRate * 100);
  const unemployment = 100 - employment;

  const security = clamp(Math.round(35 + police * 0.9 + border * 4.5), 5, 99);
  const stability = clamp(Math.round(Number(ext?.stability ?? 85)), 5, 99);
  const satisfaction = clamp(Math.round(Number(ext?.satisfaction ?? 85)), 5, 99);

  const readiness = clamp(Math.round(40 + (ext?.equipment_health ?? 85) * 0.45), 5, 99);
  const defense = clamp(Math.round(30 + view.military.defensePower / 10), 5, 99);
  const power = clamp(Math.round(Math.log10(Math.max(1, view.military.attackPower) + view.military.defensePower + 1) * 14), 5, 99);

  const socialAvg = (satisfaction + health + educationScore + welfare + employment) / 5;
  const overall = socialAvg * 0.5 + stability * 0.3 + security * 0.2;
  const status: NationalStatus['status'] = overall >= 60 ? 'stable' : overall >= 35 ? 'warning' : 'crisis';

  return {
    treasury: nation.treasury,
    totalScore: view.nation.totalScore,
    worldRank: view.nation.worldRank,
    population: { total, children, youth, adults, elders },
    social: { satisfaction, health, education: educationScore, welfare, employment, unemployment },
    political: { government: nation.government ?? 'جمهوری', religion: nation.religion ?? 'اسلام', security, stability },
    military: { power, readiness, defense },
    status,
  };
}

const STATUS_LABEL: Record<NationalStatus['status'], string> = {
  stable: 'پایدار',
  warning: 'هشدار',
  crisis: 'بحرانی',
};

export function formatNationalReport(nation: NationRow, s: NationalStatus): string {
  const statusFa = STATUS_LABEL[s.status];
  const fmt = (n: number) => formatNumber(n);
  return [
    `💰 <b>دارایی و وضعیت ملی کشور</b>`,
    ``,
    `${nation.flag} <b>گزارش وضعیت کشور ${escape(nation.name)}</b>`,
    ``,
    `وضعیت کشور: <b>${statusFa}</b>`,
    ``,
    `💵 دارایی مالی`,
    `پول نقد: <b>${fmt(s.treasury)} $</b>`,
    `موجودی خزانه: <b>${fmt(s.treasury)} $</b>`,
    `رتبه جهانی: <b>#${s.worldRank}</b> | امتیاز کل: <b>${fmt(s.totalScore)}</b>`,
    ``,
    `👥 جمعیت و مردم`,
    `جمعیت کل: <b>${fmt(s.population.total)} نفر</b>`,
    `👶 کودکان: ${fmt(s.population.children)} نفر`,
    `🧑 جوانان: ${fmt(s.population.youth)} نفر`,
    `👨‍💼 بزرگسالان: ${fmt(s.population.adults)} نفر`,
    `👴 سالمندان: ${fmt(s.population.elders)} نفر`,
    ``,
    `❤️ وضعیت اجتماعی`,
    `رضایت مردم: ${s.social.satisfaction}٪`,
    `🏥 وضعیت بهداشت: ${s.social.health}٪`,
    `🎓 سطح آموزش: ${s.social.education}٪`,
    `🏠 وضعیت رفاه: ${s.social.welfare}٪`,
    `💼 نرخ اشتغال: ${s.social.employment}٪`,
    `📉 نرخ بیکاری: ${s.social.unemployment}٪`,
    ``,
    `🏛️ وضعیت سیاسی`,
    `نوع حکومت: ${escape(s.political.government)}`,
    `دین رسمی: ${escape(s.political.religion)}`,
    `🛡️ امنیت داخلی: ${s.political.security}٪`,
    `⚖️ ثبات سیاسی: ${s.political.stability}٪`,
    ``,
    `🪖 قدرت نظامی`,
    `قدرت نظامی: ${s.military.power}٪`,
    `آمادگی ارتش: ${s.military.readiness}٪`,
    `توان دفاعی: ${s.military.defense}٪`,
  ].join('\n');
}

function escape(s: string): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
