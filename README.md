# 🌍 World War — بازی استراتژی چندنفره در تلگرام

مینی‌اپ تلگرام + ربات تلگرام؛ بک‌اند روی **Cloudflare Workers** (D1 + Static Assets + Cron) با **Hono** و **Zod**، فرانت با **React + Vite + Tailwind**. همه‌چیز روی free-plan کلودفلر جا می‌شود: بدون سرور همیشه‌روشن، بدون دیتابیس پولی، بدون CDN سوم.

> این README عمداً «صادق» نوشته شده: هر عددی که در UI نشان داده می‌شود سمت سرور محاسبه شده و هیچ جایی قیمت/درآمد/قدرت تصادفی ساخته نمی‌شود. اگر داده‌ای اندازه‌گیری‌شدنی نباشد (مثلاً CPU ثانیه‌ای Worker) در پنل صفر نمی‌شود، بلکه `—` و یادداشت «اندازه‌گیری نمی‌شود» می‌خورد.

---

## ۱. ساختار مخزن

```
shared/                پکیژ مشترک: ثابت‌ها + اسکیماهای zod (منبع حقیقت هر دو سمت)
apps/worker/
  src/api/routes/      auth · player · shop+war · diplomacy · statements · social · admin
  src/services/        economy · war engine · diplomacy · statements · admin · quota …
  src/bot/             آپدیت‌هندلر تلگرام، انبورдинگ، کیبورد، منوی کشور
  src/scheduled/       کران ۳۰ دقیقه‌ای (wars · expiry · ranking · loan announcements · housekeeping)
  migrations/          از 0001_init.sql تا 0021_nation_damage_and_industry.sql
  seeds/seed.sql       با npm run db:generate-seed تولید می‌شود (از STARTER_PACK در shared)
apps/frontend/         مینی‌اپ React (RTL، فارسی) — ۱۲ صفحه بازیکن + ۱۴ صفحه مدیریتی
scripts/               gen-seed · telegram-stub · smoke-local · check-access · setup-bot
tests/                 سوئیت vitest روی Miniflare و D1 محلی (ربات و تلگرام آزمایشی)
```

مسیرهای مینی‌اپ: بازیکن `/app/player`، مدیر `/app/admin` (هر کدام ۱۴ مسیر، lazy-loaded؛ ریکارتز فقط در صفحه اقتصاد دانلود می‌شود).

## ۲. شروع سریع — کاملاً آفلاین

```bash
npm install                                   # یک‌بار
npm run db:migrate:local && npm run db:seed:local   # D1 محلی: مایگریشن‌ها و دادهٔ اولیه
cp apps/worker/.dev.vars.example apps/worker/.dev.vars  # مقادیر پیش‌فرضِ توسعه کافی است
node scripts/telegram-stub.mjs &              # شبیه‌ساز آفلاین Bot API (برای شبکه فیلتر/سنجباکس)
npm run dev                                   # wrangler dev روی 127.0.0.1:8787 (API + مینی‌اپ built)
node scripts/smoke-local.mjs                  # ۳۷ چک سرتاسری؛ باید همه ✓ شوند
```

`wrangler dev` هم API و هم باندل `apps/frontend/dist` را از یک origin سرو می‌کند (قبلاً `npm run build`). در مرورگر عادی هم کار می‌کند: در `APP_ENV=development` لاگین با `POST /api/auth/dev-login {"telegramId":111111111}` انجام می‌شود و توکن Bearer برمی‌گردد؛ در پروداکشن این مسیر بسته است.

## ۳. اتصال تلگرام واقعی

1. از **@BotFather** توکن بگیرید؛ Domain مینی‌اپ را روی همان Worker ست کنید (`/newapp` یا Bot Settings).
2. مقدارها را در `.dev.vars` (محلی) یا `wrangler secret put` (از راه دور) بگذارید: `BOT_TOKEN`، `TELEGRAM_WEBHOOK_SECRET`، `APP_SECRET`، `ADMIN_TELEGRAM_IDS`.
3. `PUBLIC_BASE_URL=https://<worker-url> node scripts/setup-bot.mjs` — وب‌هوک را با `secret_token` ست می‌کند.
4. اگر تحویل وب‌هوک از شبکه شما ممکن نیست: `node scripts/setup-bot.mjs --poll` و سپس `POST /api/telegram/poll` با هدر `x-admin-secret` (فقط API واقعی تلگرام لازم دارد، نه فیلترشکن).

اولین `/start admin` از شناسه داخل `ADMIN_TELEGRAM_IDS` → **مدیر اصلی** ساخته می‌شود (قابل مسدود/تنزل نیست تا پنل قفل نشود).

📄 هر متغیر از کجا می‌آید (BotFather، D1 database_id، نمونه‌های پرشده برای Dashboard): **[`docs/env-guide.md`](docs/env-guide.md)**.

## ۴. دیپلوی روی Cloudflare

راهنمای تازه‌کارها: [`docs/deploy-steps.md`](docs/deploy-steps.md). برای یک بازی موجود، ترتیب امن شامل **بکاپ ← مایگریشن ۰۰۲۱ ← build ← deploy** و بررسی کانال/پرچم در [`docs/upgrade-0021.md`](docs/upgrade-0021.md) آمده است. این دستورها را مدیر روی کامپیوتر خودش اجرا می‌کند؛ از اجرای دوبارهٔ seed روی بازی موجود بدون بررسی خودداری کنید.

## ۵. مدل بازی — عددها از کجا می‌آیند؟

- **خزانهٔ کشور تازه:** VIP ۲۰M، متوسط ۱۵M، معمولی و گروهک هرکدام ۱۴M دلار؛ خزانهٔ کشور قدیمی ریست نمی‌شود.
- **درآمد:** پایهٔ ۵۰۰k/۳۵۰k/۲۵۰k/۲۵۰k در چرخهٔ پیش‌فرض، به‌علاوهٔ درآمد کارخانه‌ها و معادن خریداری‌شدهٔ فعال؛ سهم بستهٔ اولیه دوبار شمرده نمی‌شود. درآمد چرخهٔ کامل‌شده با دکمهٔ بانک مطالبه می‌شود و همان چرخه دوبار پرداخت نمی‌شود.
- **ساختمان‌های اقتصادی:** دقیقاً ۱۰ معدن و ۱۵ کارخانه با قیمت و درآمد روزانهٔ فهرست [`docs/economy-balance.md`](docs/economy-balance.md) قابل فروش‌اند. بقیه از فروش خارج می‌شوند ولی موجودی قبلی حفظ می‌شود.
- **وام:** یک وام فعال، امکان پرداخت جزئی، ممنوعیت وام تازه تا تسویهٔ کامل؛ ثبت خبر و صف اعلان با خود وام اتمیک است. ارسال نامطمئن تلگرام نیاز به بررسی مدیر دارد و تضمین بی‌قید «دقیقاً یک بار» ممکن نیست.
- **جنگ و خسارت:** سه نوع حمله پس از انتخاب و تأیید مدیر باز یا بسته می‌شوند؛ مسیرهای قدیمی و وب نیز کنترل می‌شوند. درصد خسارت ۰–۱۰۰ ذخیره می‌شود و تنها ۱۰۰٪ «فتح شده» است.
- **بیانیه:** پرچم کشور به‌صورت عکس در کانال و نام کشور بدون ایموجی تکراری در متن می‌آید؛ برای عکس، آدرس عمومی مدیا لازم است.
- **رتبه‌بندی:** ترتیب جهان بر پایهٔ قدرت نظامی است؛ خرید آمار را بازمحاسبه می‌کند.
- **Idempotency:** کلیدهای `rev:<nation>:<cycle>`، `buy:<nation>:<clientKey>`، `starter:<nation>` و `revenue_cycles(nation_id,cycle_index)` جلوی اعمال دوبارهٔ همان چرخه یا خرید را می‌گیرند.

## ۶. پنل مدیریت (۱۴ صفحه)

داشبورد (شمارنده‌ها + کیفیت داده: آیتم بی‌قیمت/نام تکراری) · کشورها (تغییر خزانه/درآمد/موجودی، انحلال با تایپ DISSOLVE) · کاربران (نقش، بن با دلیل، RBAC دانه‌درشت ۱۲ بخش×خواندنی/نوشتنی) · تجهیزات (ویرایش + قیمت‌گذاری تک و گروهی + فروش) · بسته‌های اولیه · اقتصاد (قواعد + گردش پول + سلامت چرخه) · جنگ (پارامترهای نبرد + توقف/پایان دستی) · دیپلماسی (قواعد + انحلال اتحاد) · رتبه‌بندی (ویرایش کامل نقشه وزن‌ها — چون POST این بخش جایش را replace می‌کند) · برندینگ · اطلاع‌رسانی (بیانیه سراسری + مدیریت درخواست‌ها) · کران (اجرای دستی job‌ها + خروجی/بازگردانی پشتیبان) · ممیزی (audit با فیلتر) · تنظیمات (feature flags، کوئتا، پروفایل).

## ۷. تست‌ها و صحت‌سنجی

```bash
npm test -- --maxWorkers=1 --minWorkers=1   # Vitest + Miniflare/D1؛ مسیر واقعی ربات و API
npm run typecheck                           # بررسی TypeScript هر دو workspace
npm run build                               # ساخت مینی‌اپ و فایل‌های مدیا
```

تست‌ها شبکهٔ واقعی تلگرام و استقرار Cloudflare را شبیه‌سازی می‌کنند؛ نتیجهٔ آن‌ها به‌معنی آزمایش روی کانال و دیتابیس واقعی نیست. پس از استقرار دستی، بررسی‌های [`docs/upgrade-0021.md`](docs/upgrade-0021.md) را با حساب آزمایشی انجام دهید.

## ۸. شبکه فیلتر (ایران) — نکات عمدی طراحی

- `telegram-web-app.js` **self-host** است (`apps/frontend/public/`)؛ ارجاع به CDN تلگرام در `index.html` وجود ندارد و اگر بود، با بلاک شدن telegram.org کل بازی می‌مرد. این فایل کوچک دادهٔ ورود را از خودِ آدرس مینی‌اپ می‌خواند — با همان شکل تلگرام: کلید `tgWebAppData` که در **fragment** می‌آید و `?`/`#` هر دو یک کوئری پیوسته می‌سازند (`/app/player#tgWebAppData=…&tgWebAppPlatform=android`). اگر فرگمنت حذف شده باشد، از `performance.getEntriesByType('navigation')` و در نهایت از کش `sessionStorage` برمی‌گرداند و اگر نبود، از پل `web_view_data_request` استفاده می‌کند؛ یعنی ورود بدون هیچ درخواست شبکه‌ای به بیرون انجام می‌شود. تستش در `tests/unit/miniapp-bridge.test.ts` است.
- هیچ فایل CSS/JS از googledapis/jsdelivr درخواست نمی‌شود؛ Tailwind در باندل inline است.
- API و مینی‌اپ یک origin هستند (همان Worker) → بدون preflight، بدون CORS.
- برای توسعه آفلاین: `scripts/telegram-stub.mjs` هر فراخوانی Bot API را با `TELEGRAM_API_BASE` محلی جواب می‌دهد و در `.wrangler/telegram-stub.jsonl` ضبط می‌کند؛ `scripts/check-access.mjs` گزارش می‌دهد کدام دامنه از نقطه شما باز است.
- کران ۳۰ دقیقه‌ای برای جنگ‌ها و صف اعلان‌ها؛ «گذر زمان» درآمد در تست با جابه‌جایی `income_anchor_at` شبیه‌سازی می‌شود.

## ۹. امنیت — به‌طور خلاصه

`initData` با کلید HMAC-SHA256 (کلید = `HMAC_SHA256("WebAppData", BOT_TOKEN)`، `auth_date` حداکثر ۲۴ ساعت) تأیید می‌شود؛ توکن سشن ۷ روزه و فقط sha256 آن در دیتابیس است. ریت‌لییت ماندگار برای خرید/جنگ/دیپلماسی/بیانیه. موجودی خزانه integer دلار با `CHECK (treasury >= 0)`؛ ورودی‌ها همه با zodِ `shared`؛ لاگ مدیریتی روی هر اقدام نوشتنی.

---

**چطور شروع کنم؟** بند ۲ را اجرا کنید، مرورگر را روی `http://127.0.0.1:8787/app/player` بگذارید، با dev-login وارد شوید و از ربات (یا همان صفحه «کشور من») کشور بسازید. بقیه‌اش بازی است.


