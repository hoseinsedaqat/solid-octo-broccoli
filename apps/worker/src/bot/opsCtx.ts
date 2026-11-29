import type { Db } from '../core/db';
import type { Env } from '../types';
import type { SettingsBundle } from '../core/settings';
import type { TelegramApi } from './telegram';

/** زیرمجموعهٔ ساختاری از BotCtx که بخش‌های جدید ربات استفاده می‌کنند (از چرخهٔ import جلوگیری می‌کند) */
export interface OpsCtx {
  db: Db;
  env: Env;
  tg: TelegramApi;
  settings: SettingsBundle;
  webAppUrl: string;
}
