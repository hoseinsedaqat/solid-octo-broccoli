import type { InlineKeyboardButton, KeyboardRow } from './telegram';
import { escapeHtml } from './telegram';
import { pager } from './ui';

const M = (text: string, data: string): InlineKeyboardButton => ({ text, callback_data: data });

export interface PickerNation {
  id: number;
  name: string;
  flag: string;
}

/** شبکهٔ شیشه‌ای ۲-ستونی از کشورهای «ثبت‌شده در دیتابیس» — طبق مشخصات پنل مدیریت */
export function nationGridRows(
  nations: PickerNation[],
  callbackPrefix: string,
  opts: { backCallback?: string; backLabel?: string; offset?: number; pageSize?: number; pagerPrefix?: string } = {},
): KeyboardRow<InlineKeyboardButton>[] {
  const offset = Number(opts.offset ?? 0);
  const pageSize = opts.pageSize ?? 20;
  const page = nations.slice(offset, offset + pageSize);
  const rows: KeyboardRow<InlineKeyboardButton>[] = [];
  const buttons = page.map((n) => M(`${n.flag} ${n.name}`.slice(0, 40), `${callbackPrefix}:${n.id}`));
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  if (nations.length > pageSize) rows.push(...pager(opts.pagerPrefix ?? callbackPrefix, offset, nations.length, pageSize));
  rows.push([M(opts.backLabel ?? '⬅️ بازگشت', opts.backCallback ?? 'm')]);
  return rows;
}

/** فهرست خلاصهٔ کشورها با پرچم — برای متن‌های تأیید */
export const nationLine = (n: PickerNation) => `${n.flag} <b>${escapeHtml(n.name)}</b> (#${n.id})`;
