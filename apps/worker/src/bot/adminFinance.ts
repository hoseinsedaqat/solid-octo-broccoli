import { sql } from '../core/sql';
import { tehranDayKey, faDateLong, faTimeShort, nowSeconds } from '../core/format';
import { randomToken } from '../core/ids';
import { deliverRevenueNotice } from '../services/revenueNoticeService';
import { advanceGlobalProfit, confirmPayout, createPayoutPreview, deliverGlobalProfit, startGlobalProfit } from '../services/adminFinanceService';
import { escapeHtml, type InlineKeyboardButton, type KeyboardRow } from './telegram';
import { formatNumber } from './ui';
import type { OpsCtx } from './opsCtx';

const M = (text: string, callback_data: string): InlineKeyboardButton => ({ text, callback_data });
async function edit(ctx: OpsCtx, chat: number, message: number | null, text: string, inline: KeyboardRow<InlineKeyboardButton>[]) {
  if (message) await ctx.tg.editMessageText(chat, message, text, inline); else await ctx.tg.sendMessage(chat, text, { inline });
}
async function flow(ctx: OpsCtx, userId: number, state: string, data: Record<string, unknown>) {
  const now = nowSeconds();
  await ctx.db.run(sql`INSERT INTO bot_flow_states (user_id, state, nation_id, data, updated_at, expires_at)
    VALUES (${userId}, ${state}, NULL, ${JSON.stringify(data)}, ${now}, ${now + 3600})
    ON CONFLICT (user_id) DO UPDATE SET state=excluded.state, nation_id=NULL, data=excluded.data, updated_at=excluded.updated_at, expires_at=excluded.expires_at`);
}
async function menu(ctx: OpsCtx, chat: number, message: number | null) {
  await edit(ctx, chat, message, ['💰 <b>پرداخت و سود کشورها</b>', '',
    'پرداخت دلخواه به خزانهٔ واقعی همان کشور و دفتر مالی ثبت می‌شود. پرداخت همه شامل هر کشور فعالِ دارای مالک است.',
    'سود همه دوره‌های واقعیِ سررسیده و تولید منابع را فقط یک‌بار تسویه می‌کند؛ گزارش پس از موفقیت همه منتشر می‌شود.'].join('\n'), [
    [M('👤 پرداخت به کشور / بازیکن', 'adm:finance:one:0'), M('🌍 پرداخت مبلغ به همه', 'adm:finance:all')],
    [M('💰 دادن سود به همه', 'adm:finance:profit')],
    [M('📊 گزارش سود هر کشور', 'adm:finance:cycles:0')],
    [M('⚠️ پیام‌های سود نیازمند بررسی', 'adm:finance:unknown:0')],
    [M('📜 تاریخچهٔ پرداخت و گزارش', 'adm:finance:history')], [M('⬅️ پنل مدیریت', 'adm:home')],
  ]);
}
async function targets(ctx: OpsCtx, chat: number, message: number | null, page: number) {
  const offset = Math.max(0, Math.floor(page || 0)) * 10;
  const rows = await ctx.db.all<{ id: number; name: string; flag: string; telegram_user_id: number }>(sql`SELECT n.id,n.name,n.flag,u.telegram_user_id
    FROM nations n JOIN users u ON u.id=n.owner_user_id WHERE n.status NOT IN ('dissolved','banned') AND u.status='active' ORDER BY n.name LIMIT 11 OFFSET ${offset}`);
  const kb: KeyboardRow<InlineKeyboardButton>[] = rows.slice(0,10).map((r) => [M(`${r.flag} ${r.name} · ${r.telegram_user_id}`, `adm:finance:target:${r.id}`)]);
  const nav: InlineKeyboardButton[] = [];
  if (page > 0) nav.push(M('◀️ قبلی', `adm:finance:one:${page-1}`));
  if (rows.length > 10) nav.push(M('بعدی ▶️', `adm:finance:one:${page+1}`));
  if (nav.length) kb.push(nav);
  kb.push([M('🔎 جست‌وجو با شناسهٔ تلگرام بازیکن', 'adm:finance:lookup')], [M('⬅️ بازگشت', 'adm:finance')]);
  await edit(ctx, chat, message, '👤 <b>انتخاب مقصد</b>\n\nکشور یا صاحب آن را انتخاب کنید:', kb);
}
async function askAmount(ctx: OpsCtx, chat: number, message: number | null, userId: number, scope: 'all' | 'nation', nationId: number | null) {
  if (scope === 'nation') {
    const target = await ctx.db.first(sql`SELECT n.id FROM nations n JOIN users u ON u.id=n.owner_user_id WHERE n.id=${nationId}
      AND n.status NOT IN ('dissolved','banned') AND u.status='active'`);
    if (!target) throw new Error('کشور فعال دارای مالک پیدا نشد.');
  }
  await flow(ctx, userId, 'finance:amount', { scope, nationId });
  await edit(ctx, chat, message, scope === 'all' ? '💰 مبلغ دلاری پرداخت به <b>هر کشور</b> را به عدد وارد کنید:' : '💰 مبلغ دلاری پرداخت به کشور انتخاب‌شده را به عدد وارد کنید:',
    [[M('❌ لغو', 'adm:finance')]]);
}
async function history(ctx: OpsCtx, chat: number, message: number | null) {
  const rows = await ctx.db.all<{ id: string; amount: number; committed_at: number; nation_name: string; nation_flag: string; telegram_user_id: number }>(
    sql`SELECT a.id,a.amount,a.committed_at,t.nation_name,t.nation_flag,t.telegram_user_id FROM admin_payouts a JOIN admin_payout_targets t ON t.payout_id=a.id
      WHERE a.status='committed' ORDER BY a.committed_at DESC,a.id DESC,t.nation_id LIMIT 15`);
  const runs = await ctx.db.all<{ id: string; day: string; status: string; report_status: string; participant_count: number; pending: number; error: string | null }>(
    sql`SELECT r.id,r.day,r.status,r.report_status,r.participant_count,
      (SELECT COUNT(*) FROM global_profit_participants p WHERE p.run_id=r.id AND p.status='pending') AS pending,
      (SELECT p.last_error FROM global_profit_participants p WHERE p.run_id=r.id AND p.status='pending' AND p.last_error IS NOT NULL ORDER BY p.attempts DESC,p.nation_id LIMIT 1) AS error
      FROM global_profit_runs r ORDER BY r.started_at DESC LIMIT 5`);
  const text = ['📜 <b>تاریخچهٔ خصوصی پرداخت‌ها</b>', '', ...(rows.length ? rows.map((r) =>
    `• ${r.nation_flag} ${escapeHtml(r.nation_name)} · <code>${r.telegram_user_id}</code> · ${formatNumber(Number(r.amount))}$\n  ${faDateLong(Number(r.committed_at))} ${faTimeShort(Number(r.committed_at))} تهران · <code>${r.id}</code>`) : ['پرداختی ثبت نشده است.']),
    '', '<b>سود همه</b>', ...(runs.length ? runs.map((r) => `• ${r.day} · ${Number(r.participant_count)} کشور · ${r.status === 'ready' ? 'تسویه کامل' : `در حال تسویه (${Number(r.pending)} باقی‌مانده)`} · گزارش ${r.report_status}${r.error ? `\n  ⚠️ آخرین خطا: ${escapeHtml(r.error)} (تلاش خودکار ادامه دارد)` : ''}`) : ['گزارشی ثبت نشده است.'])].join('\n');
  const kb: KeyboardRow<InlineKeyboardButton>[] = runs.filter((r) => r.report_status === 'unknown').map((r) => [M('⚠️ بررسی گزارش مبهم', `adm:finance:check:${r.id}`)]);
  kb.push([M('⬅️ بازگشت', 'adm:finance')]);
  await edit(ctx, chat, message, text, kb);
}
async function cycles(ctx: OpsCtx, chat:number, message:number|null, pageNumber:number) {
  const page = Number.isSafeInteger(pageNumber) ? Math.min(100000,Math.max(0,pageNumber)) : 0;
  const rows = await ctx.db.all<{
    cycle_id:number; nation_name:string; nation_flag:string; cycle_end:number; mine_income:number; factory_income:number;
    other_income:number; gross_amount:number; tax_amount:number; maintenance_amount:number; net_amount:number;
    treasury_before:number; treasury_after:number; status:string; last_error:string|null;
  }>(sql`SELECT cycle_id,nation_name,nation_flag,cycle_end,mine_income,factory_income,other_income,gross_amount,
    tax_amount,maintenance_amount,net_amount,treasury_before,treasury_after,status,last_error FROM revenue_cycle_reports
    ORDER BY cycle_id DESC LIMIT 5 OFFSET ${page*4}`);
  const fmt=(n:number)=>`${formatNumber(Number(n))}$`;
  const text=['📊 <b>گزارش واقعی سود کشورها</b>','', ...(rows.length ? rows.slice(0,4).flatMap(r=>[
    `${r.nation_flag} <b>${escapeHtml(r.nation_name)}</b> · دوره #${r.cycle_id}`,
    `⛏️ معدن: ${fmt(r.mine_income)} · 🏭 کارخانه: ${fmt(r.factory_income)}`,
    `🏗️ سایر ساختمان‌ها، شهر و رسانه: ${fmt(r.other_income)}`,
    `جمع درآمد: ${fmt(r.gross_amount)} · مالیات: ${fmt(r.tax_amount)} · نگهداری: ${fmt(r.maintenance_amount)}`,
    `تغییر خزانه: ${fmt(r.net_amount)} · قبل: ${fmt(r.treasury_before)} · بعد: ${fmt(r.treasury_after)}`,
    `پیام خصوصی: ${r.status}${r.last_error ? ` · ⚠️ ${escapeHtml(r.last_error)}` : ''}`,''
  ]) : ['هنوز دوره‌ای ثبت نشده است.'])].join('\n');
  const nav:InlineKeyboardButton[]=[];
  if(page>0) nav.push(M('⬅️ جدیدتر',`adm:finance:cycles:${page-1}`));
  if(rows.length>4) nav.push(M('قدیمی‌تر ➡️',`adm:finance:cycles:${page+1}`));
  const kb:KeyboardRow<InlineKeyboardButton>[]=[];
  for (const r of rows.slice(0,4).filter((r)=>r.status==='unknown'))
    kb.push([M(`⚠️ بررسی پیام مبهم دوره #${r.cycle_id}`,`adm:finance:cycfix:${r.cycle_id}`)]);
  if(nav.length) kb.push(nav);
  kb.push([M('⬅️ بازگشت','adm:finance')]);
  await edit(ctx,chat,message,text,kb);
}
/** A separate paginated queue avoids hiding old ambiguous deliveries behind
 * large numbers of successfully sent reports. */
async function unknownNotices(ctx: OpsCtx, chat: number, message: number | null, pageNumber: number) {
  const page = Number.isSafeInteger(pageNumber) ? Math.min(100000, Math.max(0, pageNumber)) : 0;
  const rows = await ctx.db.all<{ cycle_id:number; nation_name:string; nation_flag:string; telegram_user_id:number|null }>(
    sql`SELECT cycle_id,nation_name,nation_flag,telegram_user_id FROM revenue_cycle_reports
      WHERE status='unknown' ORDER BY cycle_id DESC LIMIT 9 OFFSET ${page * 8}`,
  );
  const keyboard: KeyboardRow<InlineKeyboardButton>[] = rows.slice(0, 8).map((r) => [
    M(`⚠️ ${r.nation_flag} ${r.nation_name} · #${r.cycle_id}`.slice(0, 60), `adm:finance:cycfix:${r.cycle_id}`),
  ]);
  const nav: InlineKeyboardButton[] = [];
  if (page > 0) nav.push(M('⬅️ جدیدتر', `adm:finance:unknown:${page - 1}`));
  if (rows.length > 8) nav.push(M('قدیمی‌تر ➡️', `adm:finance:unknown:${page + 1}`));
  if (nav.length) keyboard.push(nav);
  keyboard.push([M('⬅️ پرداخت و سود', 'adm:finance')]);
  await edit(ctx, chat, message,
    rows.length ? '⚠️ <b>پیام‌های سود با وضعیت نامشخص</b>\n\nبرای بررسی هر دوره، کشور را انتخاب کنید.'
      : '✅ پیام سود نامشخصی در این صفحه نیست.', keyboard);
}
export async function handleAdminFinance(ctx: OpsCtx, cb: { id: string; message?: { chat: { id: number }; message_id: number } }, actor: { userId: number; telegramId: number }, rest: string[]) {
  if (rest[0] !== 'finance') return false;
  const chat = cb.message?.chat.id ?? actor.telegramId; const message = cb.message?.message_id ?? null;
  const answer = (text?: string, alert = false) => ctx.tg.answerCallbackQuery(cb.id, text, alert);
  try {
    if (chat !== actor.telegramId) throw new Error('این پنل فقط در گفت‌وگوی خصوصی مدیر اصلی فعال است.');
    const sub = rest[1] ?? ''; const arg = rest[2] ?? '';
    if (!sub) {
      await ctx.db.run(sql`DELETE FROM bot_flow_states WHERE user_id=${actor.userId} AND state LIKE 'finance:%'`);
      await menu(ctx, chat, message);
    } else if (sub === 'one') await targets(ctx, chat, message, Number(arg) || 0);
    else if (sub === 'target' && Number.isSafeInteger(Number(arg)) && Number(arg) > 0) await askAmount(ctx, chat, message, actor.userId, 'nation', Number(arg));
    else if (sub === 'all') await askAmount(ctx, chat, message, actor.userId, 'all', null);
    else if (sub === 'lookup') { await flow(ctx, actor.userId, 'finance:lookup', {}); await edit(ctx, chat, message, '🔎 شناسهٔ عددی تلگرام بازیکن را وارد کنید:', [[M('❌ لغو','adm:finance')]]); }
    else if (sub === 'history') await history(ctx, chat, message);
    else if (sub === 'cycles') await cycles(ctx,chat,message,Number(arg)||0);
    else if (sub === 'unknown') await unknownNotices(ctx,chat,message,Number(arg)||0);
    else if (sub === 'cycfix' && Number.isSafeInteger(Number(arg)) && Number(arg)>0) {
      const row=await ctx.db.first<{nation_name:string;telegram_user_id:number|null;cycle_end:number}>(sql`SELECT nation_name,telegram_user_id,cycle_end
        FROM revenue_cycle_reports WHERE cycle_id=${Number(arg)} AND status='unknown'`);
      if(!row) throw new Error('این پیام دیگر نیازمند بررسی نیست.');
      await edit(ctx,chat,message,`⚠️ وضعیت پیام خصوصی دورهٔ #${arg} برای ${escapeHtml(row.nation_name)} مبهم است.\nشناسهٔ بازیکن: <code>${row.telegram_user_id ?? 'نامشخص'}</code>\nپایان دوره: ${faDateLong(Number(row.cycle_end))} ${faTimeShort(Number(row.cycle_end))} تهران\n\nابتدا با بازیکن بررسی کنید و منتظر پایان درخواست قبلی بمانید. تصمیم فقط وضعیت پیام را تغییر می‌دهد، نه سود یا خزانه.`,[
        [M('✅ بازیکن پیام را دریافت کرده','adm:finance:cycr:p:'+arg)],
        [M('📤 دریافت نشده؛ ارسال مجدد','adm:finance:cycr:a:'+arg)], [M('⬅️ پیام‌های نامشخص','adm:finance:unknown:0')]]);
    } else if (sub === 'cycr' && ['p','a'].includes(arg) && Number.isSafeInteger(Number(rest[3])) && Number(rest[3])>0) {
      const cycleId=Number(rest[3]), now=nowSeconds(), review=randomToken(16);
      const decision=arg==='p'?'delivered':'pending';
      const results=await ctx.db.batch([
        sql`UPDATE revenue_cycle_reports SET status=${decision},next_attempt_at=${now},claim_token=${review},claimed_at=NULL,
          last_error=${arg==='p'?'verified_by_admin':null} WHERE cycle_id=${cycleId} AND status='unknown' RETURNING cycle_id`,
        sql`INSERT INTO audit_logs(actor_user_id,actor_telegram_id,action,target_type,target_id,after_json,created_at)
          SELECT ${actor.userId},${actor.telegramId},'revenue.notice_review','revenue_cycle',cycle_id,
            json_object('decision',${decision}),${now} FROM revenue_cycle_reports WHERE cycle_id=${cycleId} AND claim_token=${review}`,
      ]);
      if(!results[0]?.results?.length) throw new Error('پیام قبلاً بررسی شده است.');
      if(arg==='a') await deliverRevenueNotice(ctx.db,ctx.env,cycleId,now);
      await unknownNotices(ctx,chat,message,0);
    } else if (sub === 'yes' && /^[a-z0-9]{16}$/.test(arg)) {
      const out = await confirmPayout(ctx.db, actor, arg);
      await edit(ctx, chat, message, `✅ پرداخت ${out.replay ? 'قبلاً' : 'با موفقیت'} ثبت شد.\nبه هر کشور: ${formatNumber(out.amount)}$\nتعداد: ${formatNumber(out.count)}\nشناسه: <code>${out.id}</code>`,
        [[M('📜 تاریخچه','adm:finance:history')],[M('⬅️ بازگشت','adm:finance')]]);
    } else if (sub === 'no' && /^[a-z0-9]{16}$/.test(arg)) {
      await ctx.db.batch([
        sql`UPDATE admin_payouts SET status='cancelled' WHERE admin_user_id=${actor.userId} AND request_token=${arg} AND status='preview'`,
        sql`DELETE FROM bot_flow_states WHERE user_id=${actor.userId} AND state='finance:payout_confirm' AND json_valid(data) AND json_extract(data,'$.token')=${arg}`,
      ]); await menu(ctx, chat, message);
    } else if (sub === 'profit') {
      const now = nowSeconds();
      const old = await ctx.db.first<{ id: string; status: string }>(sql`SELECT id,status FROM global_profit_runs WHERE day=${tehranDayKey(now)}`);
      if (old) { await edit(ctx,chat,message,`این چرخه قبلاً ثبت شده است. وضعیت: ${old.status === 'ready' ? 'تسویه کامل' : 'در حال تسویه'}\nشناسه: <code>${old.id}</code>`,[[M('📜 تاریخچه','adm:finance:history')],[M('⬅️ بازگشت','adm:finance')]]); }
      else {
        const count = Number((await ctx.db.first<{ n: number }>(sql`SELECT COUNT(*) AS n FROM nations n JOIN users u ON u.id=n.owner_user_id WHERE n.status IN ('active','at_war') AND u.status='active'`))?.n ?? 0);
        if (!count) throw new Error('کشور فعال دارای مالک پیدا نشد.');
        const token = randomToken(16); await flow(ctx, actor.userId, 'finance:profit_confirm', { token, cutoff: now, count });
        await edit(ctx,chat,message,`💹 <b>پیش‌نمایش سود همه</b>\n\nتعداد کشورها: ${formatNumber(count)}\nزمان مبنا: ${faDateLong(now)} ${faTimeShort(now)} تهران\n\nفقط دوره‌های سررسیدهٔ پرداخت‌نشده و تولید واقعی همان دوره‌ها تسویه می‌شوند. گزارش پس از موفقیت تمام کشورها ارسال می‌شود.`,
          [[M('✅ اجرای قطعی',`adm:finance:profy:${token}`),M('❌ لغو','adm:finance')]]);
      }
    } else if (sub === 'profy' && /^[a-z0-9]{16}$/.test(arg)) {
      const f = await ctx.db.first<{ data: string }>(sql`SELECT data FROM bot_flow_states WHERE user_id=${actor.userId} AND state='finance:profit_confirm'
        AND (expires_at IS NULL OR expires_at>${nowSeconds()}) AND json_valid(data) AND json_extract(data,'$.token')=${arg}`);
      let id: string;
      if (f) {
        const d = JSON.parse(f.data) as { cutoff: number; count: number };
        id = (await startGlobalProfit(ctx.db, actor, arg, Number(d.cutoff), Number(d.count))).id;
      } else {
        const old = await ctx.db.first<{ id: string }>(sql`SELECT id FROM global_profit_runs WHERE admin_user_id=${actor.userId} AND request_token=${arg}`);
        if (!old) throw new Error('پیش‌نمایش منقضی شده است.'); id = old.id;
      }
      const result = await advanceGlobalProfit(ctx.db, ctx.env, ctx.settings, id);
      const row = await ctx.db.first<{ report_status: string }>(sql`SELECT report_status FROM global_profit_runs WHERE id=${id}`);
      await edit(ctx,chat,message,`${result.ready ? '✅ تسویه کامل شد.' : '⏳ تسویه در جریان است و خودکار ادامه پیدا می‌کند.'}\nوضعیت: ${result.ready ? 'تسویه کامل' : 'در حال تسویه؛ ادامه خودکار'}\nگزارش: ${result.ready ? row?.report_status : 'پس از تسویهٔ کامل'}\nشناسه: <code>${id}</code>`,[[M('📜 تاریخچه','adm:finance:history')],[M('⬅️ بازگشت','adm:finance')]]);
    } else if (sub === 'check' && /^[a-f0-9-]{36}$/.test(arg)) {
      const r = await ctx.db.first(sql`SELECT id FROM global_profit_runs WHERE id=${arg} AND report_status='unknown'`);
      if (!r) throw new Error('گزارش نیازمند بررسی نیست.');
      await edit(ctx,chat,message,`⚠️ وضعیت ارسال گزارش مبهم است. پس از بررسی کانال انتخاب کنید:\n<code>${arg}</code>`,[
        [M('✅ گزارش در کانال موجود است',`adm:finance:rv:p:${arg}`)], [M('📤 در کانال موجود نیست؛ ارسال مجدد',`adm:finance:rv:a:${arg}`)], [M('⬅️ تاریخچه','adm:finance:history')]]);
    } else if (sub === 'rv' && ['p','a'].includes(arg) && /^[a-f0-9-]{36}$/.test(rest[3] ?? '')) {
      const id = rest[3]!; const now = nowSeconds();
      const updated = await ctx.db.first(sql`UPDATE global_profit_runs SET report_status=${arg === 'p' ? 'delivered' : 'pending'}, report_next_at=${now},
        report_error=${arg === 'p' ? 'verified_by_admin' : null}, report_claim=NULL, report_claimed_at=NULL WHERE id=${id} AND report_status='unknown' RETURNING id`);
      if (!updated) throw new Error('گزارش قبلاً بررسی شده است.');
      if (arg === 'a') await deliverGlobalProfit(ctx.db,ctx.env,id,now);
      await history(ctx,chat,message);
    } else throw new Error('گزینهٔ پرداخت نامعتبر است.');
    await answer(); return true;
  } catch (err) { await answer(err instanceof Error ? err.message : 'خطای پرداخت.', true); return true; }
}
function digits(text: string) {
  return text.replace(/[۰-۹]/g,(d)=>String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d))).replace(/[٠-٩]/g,(d)=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[٬,،\s]/g,'');
}
export async function handleAdminFinanceText(ctx: OpsCtx, actor: { userId: number; telegramId: number }, chat: number, state: string, data: string | null, text: string) {
  if (chat !== actor.telegramId) { await ctx.tg.sendMessage(chat,'این بخش فقط در گفت‌وگوی خصوصی مدیر اصلی است.'); return { handled:'finance:private' }; }
  try {
    if (!/^\d+$/.test(digits(text))) throw new Error('لطفاً عدد صحیح مثبت وارد کنید.');
    const value = Number(digits(text)); if (!Number.isSafeInteger(value) || value <= 0) throw new Error('عدد واردشده معتبر نیست.');
    if (state === 'finance:lookup') {
      const target = await ctx.db.first<{ id: number; name: string; flag: string }>(sql`SELECT n.id,n.name,n.flag FROM nations n JOIN users u ON u.id=n.owner_user_id
        WHERE u.telegram_user_id=${value} AND u.status='active' AND n.status NOT IN ('dissolved','banned') ORDER BY n.id LIMIT 1`);
      if (!target) throw new Error('کشور فعال برای این بازیکن پیدا نشد.');
      await flow(ctx,actor.userId,'finance:amount',{scope:'nation',nationId:Number(target.id)});
      await ctx.tg.sendMessage(chat,`💰 مقصد: ${target.flag} ${escapeHtml(target.name)}\nمبلغ دلاری را وارد کنید:`,{inline:[[M('❌ لغو','adm:finance')]]});
      return { handled:'finance:found' };
    }
    const d = JSON.parse(data ?? '{}') as { scope: 'all' | 'nation'; nationId: number | null };
    const token = randomToken(16); const preview = await createPayoutPreview(ctx.db,actor,d.scope,d.nationId,value,token);
    const target = preview.scope === 'all' ? `همهٔ ${formatNumber(preview.count)} کشور فعال دارای مالک` : `${preview.first?.nation_flag ?? ''} ${escapeHtml(preview.first?.nation_name ?? '')} · <code>${preview.first?.telegram_user_id ?? ''}</code>`;
    await ctx.tg.sendMessage(chat,`⚠️ <b>تأیید نهایی پرداخت</b>\n\nمقصد: ${target}\nمبلغ هر کشور: ${formatNumber(value)} دلار\nجمع کل: ${formatNumber(preview.total)} دلار\n\nپرداخت وارد خزانهٔ واقعی و دفتر مالی می‌شود.`,
      {inline:[[M('✅ پرداخت قطعی',`adm:finance:yes:${token}`),M('❌ لغو',`adm:finance:no:${token}`)]]});
    return { handled:'finance:preview' };
  } catch (err) {
    await ctx.tg.sendMessage(chat,`⚠️ ${escapeHtml(err instanceof Error ? err.message : 'ورودی نامعتبر است.')}\nدوباره تلاش کنید.`,{inline:[[M('❌ لغو','adm:finance')]]});
    return { handled:'finance:invalid' };
  }
}
