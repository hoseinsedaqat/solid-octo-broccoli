-- 0014: محدودیت «بازیکن پس از حذف کشور توسط مدیر» — دسترسی فقط تا انتخاب کشور/گروهک جدید بسته می‌ماند
ALTER TABLE users ADD COLUMN needs_nation_reset INTEGER NOT NULL DEFAULT 0;
