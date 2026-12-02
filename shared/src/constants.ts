/**
 * World War — canonical game data.
 *
 * IMPORTANT (project rules):
 *  - Equipment PRICES are intentionally NOT defined here. `price: null` means
 *    "not configured by the admin" and the item is NOT purchasable.
 *    Seeding invented prices is forbidden (rule 12 of the brief).
 *  - Initial nation data below is taken verbatim from the game design document.
 */

export const COIN = '$';
export const CURRENCY_CODE = 'coin';

/** BC-based ordering used by the UI for the 18 required categories. */
export interface CategoryDef {
  key: string;
  labelFa: string;
  /** Label used on the shop grid buttons (2 columns). */
  shopLabelFa: string;
  emoji: string;
  /** Whether owning more of this category helps attack / defense. */
  role: 'offense' | 'defense' | 'economy' | 'support';
}

export const EQUIPMENT_CATEGORIES: readonly CategoryDef[] = [
  { key: 'tanks', labelFa: 'تانک‌ها', shopLabelFa: 'خرید تانک', emoji: '🪖', role: 'offense' },
  { key: 'ground_air_defense', labelFa: 'پدافند زمینی', shopLabelFa: 'خرید پدافند زمینی', emoji: '🛡️', role: 'defense' },
  { key: 'air_air_defense', labelFa: 'پدافند هوایی', shopLabelFa: 'خرید پدافند هوایی', emoji: '🛡️', role: 'defense' },
  { key: 'naval_air_defense', labelFa: 'پدافند دریایی', shopLabelFa: 'خرید پدافند دریایی', emoji: '⚓', role: 'defense' },
  { key: 'factories', labelFa: 'کارخانه‌ها', shopLabelFa: 'خرید کارخانه', emoji: '🏭', role: 'economy' },
  { key: 'mines', labelFa: 'معادن', shopLabelFa: 'خرید معدن', emoji: '⛏️', role: 'economy' },
  { key: 'apc', labelFa: 'نفربرها', shopLabelFa: 'خرید نفربر', emoji: '🚛', role: 'offense' },
  { key: 'rockets', labelFa: 'راکت‌ها', shopLabelFa: 'خرید راکت', emoji: '🚀', role: 'offense' },
  { key: 'helicopters', labelFa: 'هلیکوپترها', shopLabelFa: 'خرید هلیکوپتر', emoji: '🚁', role: 'offense' },
  { key: 'radars', labelFa: 'رادارها', shopLabelFa: 'خرید رادار', emoji: '📡', role: 'support' },
  { key: 'submarines', labelFa: 'زیردریایی‌ها', shopLabelFa: 'خرید زیردریایی', emoji: '🌊', role: 'offense' },
  { key: 'drones', labelFa: 'پهپادها', shopLabelFa: 'خرید پهپاد', emoji: '🛩️', role: 'offense' },
  { key: 'soldiers', labelFa: 'سربازها', shopLabelFa: 'خرید سرباز', emoji: '🪖', role: 'offense' },
  { key: 'artillery', labelFa: 'توپخانه', shopLabelFa: 'خرید توپخانه', emoji: '💥', role: 'offense' },
  { key: 'ships', labelFa: 'ناوها', shopLabelFa: 'خرید ناو', emoji: '🚢', role: 'offense' },
  { key: 'transport_aircraft', labelFa: 'هواپیماهای ترابری', shopLabelFa: 'خرید هواپیمای ترابری', emoji: '✈️', role: 'support' },
  { key: 'fighters', labelFa: 'جنگنده‌ها', shopLabelFa: 'خرید جنگنده', emoji: '🛫', role: 'offense' },
  { key: 'missiles', labelFa: 'موشک‌ها', shopLabelFa: 'خرید موشک', emoji: '🚀', role: 'offense' },
  { key: 'fuel', labelFa: 'سوخت نظامی', shopLabelFa: 'خرید سوخت نظامی', emoji: '⛽', role: 'support' },
] as const;

/** فهرست دسته‌های نظامی که زیر یک «خرید تجهیزات نظامی» در فروشگاه گروه‌بندی می‌شوند (هواپیماهای ترابری و موشک‌ها و …) */
export const MILITARY_CATEGORY_KEYS: readonly string[] = [
  'fighters',
  'transport_aircraft',
  'missiles',
  'ships',
  'tanks',
  'artillery',
  'ground_air_defense',
  'naval_air_defense',
  'air_air_defense',
  'drones',
  'submarines',
  'radars',
  'rockets',
  'soldiers',
  'fuel',
];

export interface ItemDef {
  code: string;
  nameFa: string;
  quantity: number;
  unitFa: string;
  /** null => price not set by the admin, purchase disabled. */
  price: number | null;
  /** Abstract game points (attack or defense value). null => not configured. */
  attackPoints: number | null;
  defensePoints: number | null;
  descriptionFa: string;
}

/** The starter pack, exactly as specified in the design document. */
export const STARTER_PACK: Readonly<Record<string, readonly ItemDef[]>> = {
  tanks: [
    { code: 'm1_abrams', nameFa: 'M1 Abrams', quantity: 100, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'تانک اصلی میدان نبرد' },
    { code: 'leopard_2a7', nameFa: 'Leopard 2A7', quantity: 50, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'تانک سبک و چابک' },
  ],
  ground_air_defense: [
    { code: 'patriot', nameFa: 'Patriot', quantity: 20, unitFa: 'واحد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'سامت پدافند زمینی' },
    { code: 's400', nameFa: 'S-400', quantity: 10, unitFa: 'واحد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'سامت پدافند زمینی' },
  ],
  air_air_defense: [
    { code: 'f35_ad', nameFa: 'F-35', quantity: 5, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'پدافند هوایی (ثبت جدا از دسته جنگنده‌ها)' },
    { code: 'f22_ad', nameFa: 'F-22', quantity: 3, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'پدافند هوایی (ثبت جدا از دسته جنگنده‌ها)' },
  ],
  naval_air_defense: [
    { code: 'aegis', nameFa: 'Aegis', quantity: 5, unitFa: 'واحد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'سامت پدافند دریایی' },
    { code: 'aster_30', nameFa: 'Aster 30', quantity: 10, unitFa: 'واحد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'سامت پدافند دریایی' },
  ],
  factories: [
    { code: 'steel_plant', nameFa: 'کارخانه فولاد', quantity: 2, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'تولید درآمد کارخانه‌ای' },
    { code: 'aircraft_plant', nameFa: 'کارخانه هواپیماسازی', quantity: 1, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'تولید درآمد کارخانه‌ای' },
  ],
  mines: [
    { code: 'gold_mine', nameFa: 'معدن طلا', quantity: 2, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'تولید درآمد معدنی' },
    { code: 'iron_mine', nameFa: 'معدن آهن', quantity: 3, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'تولید درآمد معدنی' },
  ],
  apc: [
    { code: 'm113_apc', nameFa: 'M113 APC', quantity: 100, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'نفربر زرهی' },
    { code: 'stryker_icv', nameFa: 'Stryker ICV', quantity: 50, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'نفربر زرهی' },
  ],
  rockets: [
    { code: 'hydra_70', nameFa: 'Hydra 70', quantity: 100, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'راکت هوا‌به‌زمین' },
    { code: 's8_rocket', nameFa: 'S-8 Rocket', quantity: 50, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'راکت هوا‌به‌زمین' },
  ],
  helicopters: [
    { code: 'ah64_apache', nameFa: 'AH-64 Apache', quantity: 10, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'هلیکوپتر تهاجمی' },
    { code: 'mi28_havoc', nameFa: 'Mi-28 Havoc', quantity: 5, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'هلیکوپتر تهاجمی' },
  ],
  radars: [
    { code: 'an_tpy2', nameFa: 'AN/TPY-2', quantity: 5, unitFa: 'دستگاه', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'رادار هشدار زودهنگام' },
    { code: 'an_spy6', nameFa: 'AN/SPY-6', quantity: 3, unitFa: 'دستگاه', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'رادار هشدار زودهنگام' },
  ],
  submarines: [
    { code: 'virginia_class', nameFa: 'Virginia-class', quantity: 2, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'زیردریایی' },
    { code: 'kilo_class', nameFa: 'Kilo-class', quantity: 3, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'زیردریایی' },
  ],
  drones: [
    { code: 'mq9_reaper', nameFa: 'MQ-9 Reaper', quantity: 10, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'پهپاد رزمی' },
    { code: 'bayraktar_tb2', nameFa: 'Bayraktar TB2', quantity: 20, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'پهپاد رزمی' },
  ],
  soldiers: [
    { code: 'infantry', nameFa: 'سرباز پیاده', quantity: 10000, unitFa: 'نفر', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'نیروی انسانی پایه' },
    { code: 'rangers', nameFa: 'تکاور', quantity: 2000, unitFa: 'نفر', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'نیروی ویژه رزمی' },
    { code: 'special_forces', nameFa: 'نیروی ویژه', quantity: 500, unitFa: 'نفر', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'نیروی ویژه' },
    { code: 'snipers', nameFa: 'تک‌تیرانداز', quantity: 300, unitFa: 'نفر', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'تک‌تیرانداز' },
  ],
  artillery: [
    { code: 'pzh2000', nameFa: 'PzH 2000', quantity: 10, unitFa: 'دستگاه', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'توپخانه خودکشش' },
    { code: 'k9_thunder', nameFa: 'K9 Thunder', quantity: 15, unitFa: 'دستگاه', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'توپخانه خودکشش' },
  ],
  ships: [
    { code: 'gerald_r_ford', nameFa: 'Gerald R. Ford', quantity: 1, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'ناو هواپیمابر' },
    { code: 'nimitz', nameFa: 'Nimitz', quantity: 1, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'ناو هواپیمابر' },
  ],
  transport_aircraft: [
    { code: 'c17_globemaster', nameFa: 'C-17 Globemaster III', quantity: 5, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'هواپیمای ترابری سنگین' },
    { code: 'c130j_super_hercules', nameFa: 'C-130J Super Hercules', quantity: 10, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'هواپیمای ترابری تاکتیکی' },
  ],
  fighters: [
    { code: 'f22_raptor', nameFa: 'F-22 Raptor', quantity: 5, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'جنگنده (ثبت جدا از دسته پدافند هوایی)' },
    { code: 'f35_lightning2', nameFa: 'F-35 Lightning II', quantity: 10, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'جنگنده (ثبت جدا از دسته پدافند هوایی)' },
    { code: 'su57', nameFa: 'Su-57', quantity: 5, unitFa: 'فروند', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'جنگنده' },
  ],
  missiles: [
    { code: 'df41', nameFa: 'DF-41', quantity: 5, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'موشک بالستیک' },
    { code: 'tomahawk', nameFa: 'Tomahawk', quantity: 20, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'موشک کروز' },
    { code: 'brahmos', nameFa: 'BrahMos', quantity: 10, unitFa: 'عدد', price: null, attackPoints: null, defensePoints: null, descriptionFa: 'موشک کروز' },
  ],
};

/**
 * درآمد پایه روزانه کشور بر اساس نوع کشور (تعادل جدید اقتصاد — نوامبر ۲۰۲۶):
 * VIP ۵۰۰k · متوسط ۳۵۰k · معمولی ۲۵۰k · گروهک ۲۵۰k — هر ۲۴ ساعت واریز می‌شود.
 * کارخانه‌ها و معادن علاوه بر این مقدار، جداگانه محاسبه و اضافه می‌شوند.
 * ساخت کشور با این درآمد آغاز می‌شود؛ درآمد کشورهای قدیمی با مایگریشن ۰۰۱۸ همین مقدار نشست می‌خورد (بر اساس tier کاتالوگ).
 */
export const TIER_BASE_DAILY_INCOME = {
  vip: 500_000,
  medium: 350_000,
  regular: 250_000,
  group: 250_000,
} as const;
export type CountryTierKey = keyof typeof TIER_BASE_DAILY_INCOME;

/** سهم کارخانه/معدن از درآمد پایه (۶۰٪/۴۰٪) — فقط برای نمایش دو بخش «کارخانه» و «معدن» */
export function splitTierBaseIncome(base: number): { factory: number; mine: number } {
  const factory = Math.round(base * 0.6);
  return { factory, mine: base - factory };
}

export interface StarterEconomyDef {
  treasury: number;
  factoryIncome: number;
  mineIncome: number;
  /** seconds between automatic revenue credits */
  incomeCycleSeconds: number;
}

export const STARTER_ECONOMY: StarterEconomyDef = {
  treasury: 14_000_000,
  factoryIncome: 50_000,
  mineIncome: 30_000,
  incomeCycleSeconds: 24 * 60 * 60,
};

/**
 * بودجهٔ اولیهٔ خزانه بر اساس نوع کشور (به‌روزرسانی نهایی نوامبر ۲۰۲۶):
 * VIP ۲۰M · متوسط ۱۵M · معمولی ۱۴M · گروهک ۱۴M — فقط برای کشورهای تازه‌ساخت اعمال می‌شود؛
 * خزانهٔ کشورهای موجود به‌صورت خودکار تغییر نمی‌کند.
 */
export const TIER_STARTER_TREASURY: Readonly<Record<CountryTierKey, number>> = {
  vip: 20_000_000,
  medium: 15_000_000,
  regular: 14_000_000,
  group: 14_000_000,
} as const;

/** سطح دسترسی (برای قید «min_tier» تجهیزات): گروهک ۰ < معمولی ۱ < متوسط ۲ < VIP ۳ */
export const TIER_RANK: Readonly<Record<CountryTierKey, number>> = {
  group: 0,
  regular: 1,
  medium: 2,
  vip: 3,
} as const;

export const TIER_LABEL_FA: Readonly<Record<CountryTierKey, string>> = {
  vip: 'VIP',
  medium: 'متوسط',
  regular: 'معمولی',
  group: 'گروهک',
} as const;

/**
 * incomeCycleSeconds = 86400 (24h). Total income = factory + mine = 80000.
 *
 * The design document gives the income of a starter nation as SECTION TOTALS
 * (50 000 from factories, 30 000 from mines) but never prices a single plant, so
 * the per-unit growth values are DERIVED from the starter pack instead of invented:
 *   factory unit = 50 000 / 3 factories  = 16 667 / cycle
 *   mine unit    = 30 000 / 5 mines       = 6 000 / cycle
 * A starter nation therefore earns exactly 50 000 + 30 000 = 80 000 per cycle, and
 * every factory/mine bought beyond the starter pack adds the derived unit value.
 * Both values stay admin-configurable (economy_settings) if the balance should change.
 */
function starterUnitCount(category: string): number {
  const list = (STARTER_PACK as Record<string, readonly ItemDef[] | undefined>)[category];
  return (list ?? []).reduce((sum, item) => sum + item.quantity, 0);
}

export const FACTORY_COUNT_IN_STARTER = starterUnitCount('factories'); // 2 steel + 1 aircraft = 3
export const MINE_COUNT_IN_STARTER = starterUnitCount('mines'); // 2 gold + 3 iron = 5
export const DERIVED_FACTORY_INCOME_PER_UNIT = FACTORY_COUNT_IN_STARTER > 0 ? Math.round(STARTER_ECONOMY.factoryIncome / FACTORY_COUNT_IN_STARTER) : 0; // 16667
export const DERIVED_MINE_INCOME_PER_UNIT = MINE_COUNT_IN_STARTER > 0 ? Math.round(STARTER_ECONOMY.mineIncome / MINE_COUNT_IN_STARTER) : 0; // 6000

/** Flags offered at onboarding (emoji only -> no paid image assets). */
export const FLAG_CHOICES = [
  '🏳️', '🏴', '🟦🟨🟥', '🟩🟨🟥', '⬛⬜🟥', '🟥⬜🟦', '🟨🟩', '🟦🟥',
  '🔵🟡', '🟢⚪🔴', '🟣🟠', '⚪🔵', '🌙⭐', '🦅', '🐉', '🛡️',
] as const;

export const RELATION_STATUSES = ['neutral', 'friend', 'ally', 'enemy', 'negotiating', 'peace_treaty'] as const;
export type RelationStatus = (typeof RELATION_STATUSES)[number];

export const RELATION_LABELS_FA: Record<RelationStatus, string> = {
  neutral: 'بی‌طرف',
  friend: 'دوست',
  ally: 'متحد',
  enemy: 'دشمن',
  negotiating: 'در حال مذاکره',
  peace_treaty: 'دارای پیمان صلح',
};

export const ROLES = ['player', 'admin', 'super_admin'] as const;
export type Role = (typeof ROLES)[number];

export const NATIONALITY_STATUS = ['active', 'frozen', 'banned', 'at_war', 'in_alliance'] as const;
export type NationStatus = (typeof NATIONALITY_STATUS)[number];

/** 🛢️ منابع طبیعی کشور — ذخایر پیش‌فرض، موجودی اولیه و قیمت جهانی (اعداد بازیکن قابل تغییر نیستند؛ فقط ادمین می‌تواند قالب بانکی را عوض کند) */
export const RESOURCES = [
  { key: 'oil', emoji: '🛢️', nameFa: 'نفت', unitFa: 'بشکه', reserve: 500_000, stock: 500_000, market: 10, extractCost: 500, capacity: 5_000, wells: 5 },
  { key: 'gas', emoji: '🔥', nameFa: 'گاز طبیعی', unitFa: 'واحد', reserve: 800_000, stock: 800_000, market: 8, extractCost: 700, capacity: 8_000, wells: 6 },
  { key: 'iron', emoji: '⛏️', nameFa: 'آهن', unitFa: 'تن', reserve: 300_000, stock: 300_000, market: 10, extractCost: 600, capacity: 6_000, wells: 4 },
  { key: 'gold', emoji: '🥇', nameFa: 'طلا', unitFa: 'واحد', reserve: 50_000, stock: 50_000, market: 1_000, extractCost: 1_500, capacity: 1_000, wells: 2 },
  { key: 'uranium', emoji: '☢️', nameFa: 'اورانیوم', unitFa: 'واحد', reserve: 2_000, stock: 2_000, market: 5_000, extractCost: 2_500, capacity: 200, wells: 1 },
  { key: 'diamond', emoji: '💎', nameFa: 'الماس', unitFa: 'واحد', reserve: 1_000, stock: 1_000, market: 5_000, extractCost: 3_000, capacity: 100, wells: 1 },
] as const;
export type ResourceKey = (typeof RESOURCES)[number]['key'];
export const RESOURCE_KEYS: readonly string[] = RESOURCES.map((r) => r.key);
/** محصول پالایش (انبار مشترک، نوع جدا) */
export const REFINED_PRODUCTS = [
  { key: 'fuel', emoji: '⛽', nameFa: 'سوخت', unitFa: 'واحد' },
  { key: 'steel', emoji: '⚙️', nameFa: 'فولاد', unitFa: 'واحد' },
  { key: 'energy', emoji: '⚡', nameFa: 'انرژی', unitFa: 'واحد' },
] as const;
export const REFINERY_RECIPES = [
  { key: 'oil_to_fuel', emoji: '⛽', inputKey: 'oil', inputQty: 1_000, outputKey: 'fuel', outputQty: 800, cost: 300, minutes: 30 },
  { key: 'iron_to_steel', emoji: '⚙️', inputKey: 'iron', inputQty: 1_000, outputKey: 'steel', outputQty: 800, cost: 300, minutes: 30 },
  { key: 'gas_to_energy', emoji: '⚡', inputKey: 'gas', inputQty: 1_000, outputKey: 'energy', outputQty: 800, cost: 300, minutes: 30 },
] as const;
/** شرکای تجاری خارجی (فقط برای نمایش و لاگ) */
export const TRADE_PARTNERS = [
  { key: 'russia', flag: '🇷🇺', nameFa: 'روسیه' },
  { key: 'saudi', flag: '🇸🇦', nameFa: 'عربستان' },
  { key: 'iraq', flag: '🇮🇶', nameFa: 'عراق' },
  { key: 'emirates', flag: '🇦🇪', nameFa: 'امارات' },
] as const;
export const IMPORT_SHIPPING_FEE = 2_000;
export const CONTRACT_TERM_DAYS = 7;
export const CONTRACT_TYPES = [
  { key: 'oil', emoji: '🛢️', nameFa: 'قرارداد نفتی' },
  { key: 'gas', emoji: '🔥', nameFa: 'قرارداد گازی' },
  { key: 'mineral', emoji: '⛏️', nameFa: 'قرارداد مواد معدنی' },
  { key: 'supply', emoji: '📦', nameFa: 'قرارداد تأمین منابع' },
] as const;
export const BUDGET_POTS = [
  { key: 'military', emoji: '🛡️', nameFa: 'بودجه نظامی' },
  { key: 'construction', emoji: '🏗️', nameFa: 'بودجه ساخت‌وساز' },
  { key: 'industry', emoji: '🏭', nameFa: 'بودجه صنایع' },
  { key: 'public', emoji: '💵', nameFa: 'بودجه عمومی' },
] as const;

/** وزارت ساخت‌وساز: سازه‌های یک‌بارساخت — ارقام و جوایز اینجا تغییر می‌کنند (عددها با پادگان/نیروی هوایی توازن داده می‌شوند؛ در صورت تغییر نظام، همین‌جا عوض کنید) */
/** categoryFa: برچسب دسته‌بندی برای گزارش‌های کانال («پروژه‌ی …») */
export const BUILDINGS = [
  { key: 'barracks', emoji: '🪖', nameFa: 'پادگان نظامی', descFa: 'آموزش و جذب سرباز', cost: 10_000, durationSeconds: 7_200, categoryFa: 'پروژه‌ی نظامی', grant: { kind: 'units', templateCode: 'rangers', quantity: 1000 } },
  { key: 'airbase', emoji: '🛩️', nameFa: 'پایگاه هوایی', descFa: 'استقرار جنگنده‌ها', cost: 20_000, durationSeconds: 10_800, categoryFa: 'پروژه‌ی هوایی', grant: { kind: 'units', templateCode: 'su57', quantity: 3 } },
  { key: 'factory', emoji: '🏭', nameFa: 'کارخانه نظامی', descFa: 'تولید تجهیزات نظامی', cost: 30_000, durationSeconds: 9_000, categoryFa: 'پروژه‌ی صنعتی', grant: { kind: 'units', templateCode: 'leopard_2a7', quantity: 25 } },
  { key: 'navalbase', emoji: '⚓', nameFa: 'پایگاه دریایی', descFa: 'استقرار ناوها و زیردریایی‌ها', cost: 25_000, durationSeconds: 10_800, categoryFa: 'پروژه‌ی دریایی', grant: { kind: 'units', templateCode: 'nimitz', quantity: 1 } },
  { key: 'shelter', emoji: '🛡️', nameFa: 'پناهگاه نظامی', descFa: 'افزایش مقاومت کشور', cost: 15_000, durationSeconds: 7_200, categoryFa: 'پروژه‌ی دفاعی', grant: { kind: 'fortification', quantity: 2 } },
  { key: 'radar', emoji: '📡', nameFa: 'مرکز رادار', descFa: 'افزایش شناسایی تهدیدها', cost: 13_000, durationSeconds: 5_400, categoryFa: 'پروژه‌ی امنیتی', grant: { kind: 'units', templateCode: 'an_spy6', quantity: 3 } },
] as const;
/** سطح ارتقای یک ساختمان بعدی — هزینه = ۶۰٪ هزینه پایهٔ ساخت × سطح فعلی */
export const BUILDING_UPGRADE_COST_FACTOR = 0.6;
export const BUILDING_MAX_LEVEL = 10;
export const MAX_CONCURRENT_PROJECTS = 3;
export type BuildingKey = (typeof BUILDINGS)[number]['key'];

export const BUILDING_KEYS: readonly string[] = BUILDINGS.map((b) => b.key);

/**
 * بازسازی کشور: دسته‌های آسیب ساختاری که فقط پس از «خسارت واقعی» (جنگ /
 * فاجعه طبیعی / حملهٔ مدیر) قابل تعمیر هستند. یک بخش سالم هرگز قابل «بازسازی» نیست.
 *
 * هزینهٔ بازسازی کامل (۱۰۰٪ آسیب) و مدت زمان کامل هر دسته اینجا است —
 * هزینهٔ واقعی با درصد آسیب خطی محاسبه می‌شود (ceil) و حداقل ۱$ است.
 * incomeWeight: سهم این دسته از کل افت درآمد ملی وقتی ۱۰۰٪ آسیب دیده باشد؛
 * مجموع وزن‌ها دقیقاً RECONSTRUCTION_MAX_INCOME_LOSS است (۰٫۵ = حداکثر ۵۰٪ افت درآمد).
 */
export const RECONSTRUCTION_MAX_INCOME_LOSS = 0.5;
export const RECONSTRUCTION_CATEGORIES = ['cities', 'hospitals', 'factories', 'roads', 'power_plants', 'farmland', 'infrastructure'] as const;
export type ReconstructionCategory = (typeof RECONSTRUCTION_CATEGORIES)[number];

export interface ReconstructionCategoryDef {
  key: ReconstructionCategory;
  emoji: string;
  /** نام نمایشی کوتاه دسته */
  nameFa: string;
  /** برچسب دکمهٔ بازسازی — همان عبارتِ کاربر */
  actionLabel: string;
  descFa: string;
  /** هزینهٔ بازسازی از صفر تا صد (۱۰۰٪) */
  fullCost: number;
  /** ثانیه‌های لازم برای بازسازی کامل (۱۰۰٪) — مدت واقعی با درصد آسیب خطی است */
  fullDurationSeconds: number;
  /** وزن افت درآمد ملی در ۱۰۰٪ آسیب */
  incomeWeight: number;
}

export const RECONSTRUCTION_DEFS: readonly ReconstructionCategoryDef[] = [
  { key: 'cities', emoji: '🏙️', nameFa: 'شهرها', actionLabel: 'بازسازی شهرها', descFa: 'مسکن، خدمات شهری و مراکز جمعیتی', fullCost: 300_000, fullDurationSeconds: 21_600, incomeWeight: 0.04 },
  { key: 'hospitals', emoji: '🏥', nameFa: 'بیمارستان‌ها', actionLabel: 'ترمیم بیمارستان‌ها', descFa: 'مراکز درمانی و بهداشت', fullCost: 350_000, fullDurationSeconds: 18_000, incomeWeight: 0.05 },
  { key: 'factories', emoji: '🏭', nameFa: 'کارخانه‌ها', actionLabel: 'بازسازی کارخانه‌ها', descFa: 'خطوط تولید و واحدهای صنعتی', fullCost: 450_000, fullDurationSeconds: 28_800, incomeWeight: 0.14 },
  { key: 'roads', emoji: '🛣️', nameFa: 'جاده‌ها', actionLabel: 'ترمیم جاده‌ها', descFa: 'بزرگراه‌ها و مسیرهای مواصلاتی', fullCost: 200_000, fullDurationSeconds: 14_400, incomeWeight: 0.05 },
  { key: 'power_plants', emoji: '⚡', nameFa: 'نیروگاه‌ها', actionLabel: 'ترمیم نیروگاه‌ها', descFa: 'شبکهٔ برق و تولید انرژی', fullCost: 400_000, fullDurationSeconds: 25_200, incomeWeight: 0.08 },
  { key: 'farmland', emoji: '🌾', nameFa: 'زمین‌های کشاورزی', actionLabel: 'احیای زمین‌های کشاورزی', descFa: 'اراضی زراعی و آبیاری', fullCost: 150_000, fullDurationSeconds: 18_000, incomeWeight: 0.05 },
  { key: 'infrastructure', emoji: '🌉', nameFa: 'زیرساخت‌ها', actionLabel: 'بازسازی زیرساخت‌ها', descFa: 'زیرساخت حیاتی کشور (پل، سد، شبکه)', fullCost: 500_000, fullDurationSeconds: 36_000, incomeWeight: 0.09 },
] as const;

/** هزینهٔ بازسازی = ceil(fullCost × pct / 100)؛ ۱۲۰ ثانیه/۱ دلار کف محافظتی است */
export function reconstructionCost(fullCost: number, damagePercent: number): number {
  const pct = Math.min(100, Math.max(0, Number(damagePercent) || 0));
  return Math.max(1, Math.ceil((fullCost * pct) / 100));
}

/** مدت بازسازی = max(۱۲۰ ثانیه, ceil(fullDuration × pct / 100))؛ در حالت BUILD_SPEED=0 صفر (تکمیل آنی) */
export function reconstructionDurationSeconds(fullDurationSeconds: number, damagePercent: number, speedFactor = 1): number {
  const pct = Math.min(100, Math.max(0, Number(damagePercent) || 0));
  const factor = Number.isFinite(speedFactor) ? Math.max(0, speedFactor) : 1;
  if (factor === 0) return 0;
  return Math.max(120, Math.round((fullDurationSeconds * pct * factor) / 100));
}

/** بانک مرکزی: وام بانکی — ارقام روی صفحه‌های ربات؛ تغییر فقط اینجا */
export const BANK_LOAN = {
  options: [5000, 10000, 20000] as const,
  interestRate: 0.10,
  termDays: 7,
} as const;

export const TRANSACTION_TYPES = [
  'starter_grant',
  'revenue',
  'purchase',
  'admin_credit',
  'admin_debit',
  'admin_correction',
  'war_indemnity',
  'war_cost',
  'tax',
  'maintenance',
  'battle_loss_compensation',
  'prize',
  'loan_disbursement',
  'loan_repayment',
  'resource_extract',
  'refinery',
  'resource_sale',
  'trade_import',
  'trade_export',
  'contract',
  'budget_transfer',
] as const;
export type TransactionType = (typeof TRANSACTION_TYPES)[number];

export const TRANSACTION_TYPE_LABELS_FA: Record<TransactionType, string> = {
  starter_grant: 'دارایی اولیه کشور',
  revenue: 'درآمد دوره‌ای',
  purchase: 'خرید تجهیزات',
  admin_credit: 'افزایش توسط مدیر',
  admin_debit: 'کاهش توسط مدیر',
  admin_correction: 'اصلاح مالی مدیر',
  war_indemnity: 'غرامت جنگ',
  war_cost: 'هزینه جنگ',
  tax: 'مالیات',
  maintenance: 'هزینه نگهداری',
  battle_loss_compensation: 'جبران خسارت',
  prize: 'جایزه شانسی روزانه',
  loan_disbursement: 'دریافت وام بانکی',
  loan_repayment: 'تسویه وام بانکی',
  resource_extract: 'استخراج منابع',
  refinery: 'پالایش منابع',
  resource_sale: 'فروش منابع',
  trade_import: 'واردات تجاری',
  trade_export: 'صادرات تجاری',
  contract: 'قرارداد منابع',
  budget_transfer: 'انتقال بودجه',
};

export const WAR_STATUS = ['proposed', 'accepted', 'active', 'peace_requested', 'ended', 'cancelled', 'stopped_by_admin'] as const;
export type WarStatus = (typeof WAR_STATUS)[number];

export const WAR_STATUS_LABELS_FA: Record<WarStatus, string> = {
  proposed: 'در انتظار پذیرش',
  accepted: 'پذیرفته‌شده',
  active: 'فعال',
  peace_requested: 'درخواست صلح',
  ended: 'پایان‌یافته',
  cancelled: 'لغوشده',
  stopped_by_admin: 'متوقف‌شده توسط مدیر',
};

export const REQUEST_STATUS = ['pending', 'accepted', 'rejected', 'cancelled', 'expired'] as const;
export type RequestStatus = (typeof REQUEST_STATUS)[number];

export const DIPLOMACY_REQUEST_KINDS = ['friendship', 'alliance', 'peace', 'non_aggression', 'war', 'message', 'dissolve'] as const;
export type DiplomacyRequestKind = (typeof DIPLOMACY_REQUEST_KINDS)[number];

export const DIPLOMACY_KIND_LABELS_FA: Record<DiplomacyRequestKind, string> = {
  friendship: 'درخواست دوستی',
  alliance: 'درخواست اتحاد',
  peace: 'درخواست صلح',
  non_aggression: 'پیمان عدم تجاوز',
  war: 'اعلام جنگ',
  message: 'پیام دیپلماتیک',
  dissolve: 'لغو روابط',
};

export const STATEMENT_STATUS = ['draft', 'pending_review', 'published', 'rejected', 'removed'] as const;
export type StatementStatus = (typeof STATEMENT_STATUS)[number];

export const STATEMENT_STATUS_LABELS_FA: Record<StatementStatus, string> = {
  draft: 'پیش‌نویس',
  pending_review: 'در انتظار تأیید مدیر',
  published: 'منتشرشده',
  rejected: 'ردشده',
  removed: 'حذف‌شده',
};

/** Ranking metrics; weights are admin-configurable via game_settings. */
export const RANKING_METRICS = [
  'treasury',
  'military_power',
  'income',
  'equipment_count',
  'war_wins',
  'economic_score',
] as const;
export type RankingMetric = (typeof RANKING_METRICS)[number];

export const RANKING_LABELS_FA: Record<RankingMetric, string> = {
  treasury: 'ثروتمندترین کشور',
  military_power: 'قوی‌ترین کشور',
  income: 'بیشترین درآمد',
  equipment_count: 'بیشترین تجهیزات',
  war_wins: 'بیشترین پیروزی',
  economic_score: 'بهترین عملکرد اقتصادی',
};

export const DEFAULT_RANKING_WEIGHTS: Record<RankingMetric, number> = {
  treasury: 1,
  military_power: 1,
  income: 1,
  equipment_count: 0.5,
  war_wins: 1,
  economic_score: 1,
};

/**
 * Abstract per-category power weights. These are *structural defaults* for the
 * battle engine (not prices) and are fully editable by the admin in
 * /app/admin → «ضرایب نبرد». Equipment rows keep their own attack/defense
 * points as NULL until the admin sets them; while NULL, the category weight is
 * used so that the game can run at all.
 */
export const DEFAULT_CATEGORY_POWER_WEIGHTS: Record<string, number> = {
  tanks: 10, ground_air_defense: 8, air_air_defense: 9, naval_air_defense: 7,
  factories: 0, mines: 0, apc: 3, rockets: 2, helicopters: 6, radars: 4,
  submarines: 12, drones: 4, soldiers: 0.2, artillery: 8, ships: 30,
  transport_aircraft: 1, fighters: 12, missiles: 15,
};

export const DEFAULT_BATTLE_PARAMS = {
  /** controlled randomness range: 1 ± warRandomness */
  warRandomness: 0.15,
  /** share of the enemy pool destroyed per round */
  damagePerRound: 0.08,
  maxRounds: 12,
  /** attacker advantage multiplier */
  attackerAdvantage: 1.05,
  /** defender (home) advantage multiplier */
  defenderAdvantage: 1.1,
  /** manpower -> points factor (used when soldiers have no explicit points) */
  manpowerFactor: 0.2,
  /** radar support bonus ratio applied to defense */
  radarSupportBonus: 0.05,
  /** alliance defense sharing ratio */
  allianceSupportRatio: 0.25,
  /** coin indemnity per destroyed power point */
  indemnityPerPoint: 100,
  /** flat entry cost multiplier of treasury */
  warEntryTaxRate: 0,
  minWarDurationSeconds: 3600,
  warCooldownSeconds: 6 * 3600,
  maxActiveWarsPerNation: 1,
  maxAttackersPerTarget: 1,
  peaceCooldownSeconds: 12 * 3600,
} as const;

export type BattleParams = typeof DEFAULT_BATTLE_PARAMS;

/** Country-management rate limits, admin-configurable. */
export const DEFAULT_PROFILE_RULES = {
  renameCooldownSeconds: 7 * 24 * 3600,
  leaderRenameCooldownSeconds: 7 * 24 * 3600,
  flagChangeCooldownSeconds: 24 * 3600,
  maxNationsPerUser: 1,
} as const;

/** Diplomacy limits, admin-configurable. */
export const DEFAULT_DIPLOMACY_RULES = {
  maxPendingRequestsPerNation: 20,
  maxFriends: 30,
  maxAllianceMembers: 12,
  requestExpirySeconds: 72 * 3600,
  allowNeutralAttacks: true,
} as const;

/** Economy rules, admin-configurable. */
export const DEFAULT_ECONOMY_RULES = {
  incomeCycleSeconds: STARTER_ECONOMY.incomeCycleSeconds,
  factoryIncomePerUnit: DERIVED_FACTORY_INCOME_PER_UNIT,
  mineIncomePerUnit: DERIVED_MINE_INCOME_PER_UNIT,
  /** tax on gross revenue, ratio 0..1 */
  taxRate: 0,
  /** maintenance per cycle, ratio of a configured upkeep base */
  maintenanceRate: 0,
  /** per-unit upkeep by category (admin-filled) */
  maintenancePerUnit: {} as Record<string, number>,
  /** max cycles credited in one cron run (catch-up cap) */
  maxCatchupCycles: 3,
  /** minimum treasury allowed (DB CHECK mirrors 0) */
  minTreasury: 0,
  negativeBalanceAllowed: false,
  globalMultiplier: 1,
} as const;

export type EconomyRules = typeof DEFAULT_ECONOMY_RULES;

/** Game sections that can be toggled on/off by the admin. */
export const FEATURE_FLAGS = {
  warEnabled: true,
  shopEnabled: true,
  diplomacyEnabled: true,
  statementsEnabled: true,
  statementsRequireApproval: false,
  attacksRequireVictimApproval: true,
  miniAppEnabled: true,
  // کنترل مستقل «وضعیت جنگ‌ها» از پنل ادمین — هر نوع حمله را برای همهٔ بازیکنان باز/بسته می‌کند
  // (فقط حمله‌های تازه را مسدود می‌کند؛ تاریخچه و گزارش‌ها دست‌نخورده می‌مانند)
  groundAttackEnabled: true,
  airAttackEnabled: true,
  navalAttackEnabled: true,
} as const;

/** نوع همهٔ پرچم‌ها به‌صورت boolean (مستقل از literal type پیش‌فرض «true») */
export type FeatureFlagsMap = { [K in keyof typeof FEATURE_FLAGS]: boolean };

export const GAME_SETTING_KEYS = {
  battle: 'battle_params',
  economy: 'economy_rules',
  profile: 'profile_rules',
  diplomacy: 'diplomacy_rules',
  features: 'feature_flags',
  rankingWeights: 'ranking_weights',
  categoryWeights: 'category_power_weights',
  branding: 'branding',
  quota: 'quota_guard',
} as const;

export const DEFAULT_BRANDING = {
  gameName: 'World War',
  welcomeTitle: '🌍 به World War خوش آمدید!',
  welcomeText:
    '🌍 به World War خوش آمدید!\n\nکشور خود را بسازید، اقتصاد آن را توسعه دهید، ارتش بچینید و در جنگ‌های جهانی شرکت کنید.\nبرای شروع «ایجاد کشور» را بزنید.',
  nationNamePrompt: '✍️ نام کشور خود را ارسال کنید (۳ تا ۳۰ نویسه، یکتا):',
  leaderNamePrompt: '✍️ نام رئیس کشور را ارسال کنید (۲ تا ۴۰ نویسه):',
  flagPrompt: '🚩 پرچم کشور خود را انتخاب کنید:',
  statementPrompt:
    '📜 صدور بیانیه\n\nلطفاً متن بیانیه خود را ارسال کنید.\n\nبیانیه شما پس از ثبت، به عنوان موضع رسمی کشور شما منتشر خواهد شد.\n\n✍️ متن بیانیه را در یک پیام ارسال کنید.',
} as const;

export type Branding = typeof DEFAULT_BRANDING;

/** Quota guard thresholds (free plan), admin-configurable. */
export const DEFAULT_QUOTA_GUARD = {
  /** stop non-essential cron work above this share of the daily D1 read limit */
  d1RowsDailySoftLimit: 5_000_000,
  cronFailuresBeforePause: 5,
  warnAtPercent: 80,
} as const;

export const ROUTES = {
  playerRoot: '/app/player',
  adminRoot: '/app/admin',
  apiRoot: '/api',
  webhook: '/api/telegram/webhook',
} as const;

export const PLAYER_PAGES = [
  'dashboard', 'economy', 'military', 'marketplace', 'country', 'war',
  'defense', 'diplomacy', 'statements', 'rankings', 'settings',
] as const;
export type PlayerPage = (typeof PLAYER_PAGES)[number];

export const PLAYER_PAGE_META: Record<PlayerPage, { labelFa: string; emoji: string }> = {
  dashboard: { labelFa: 'داشبورد', emoji: '🏠' },
  economy: { labelFa: 'اقتصاد', emoji: '💰' },
  military: { labelFa: 'دارایی نظامی', emoji: '🎖️' },
  marketplace: { labelFa: 'فروشگاه', emoji: '🛒' },
  country: { labelFa: 'مدیریت کشور', emoji: '🛡️' },
  war: { labelFa: 'جنگ', emoji: '⚔️' },
  defense: { labelFa: 'دفاع', emoji: '🛡️' },
  diplomacy: { labelFa: 'دیپلماسی', emoji: '🌐' },
  statements: { labelFa: 'بیانیه‌ها', emoji: '📜' },
  rankings: { labelFa: 'رتبه‌بندی', emoji: '📊' },
  settings: { labelFa: 'تنظیمات', emoji: '⚙️' },
};

export const ADMIN_PAGES = [
  'overview', 'users', 'nations', 'economy', 'shop', 'categories', 'wars',
  'diplomacy', 'statements', 'settings', 'audit', 'quota', 'backup', 'roles',
] as const;
export type AdminPage = (typeof ADMIN_PAGES)[number];

export const ADMIN_PAGE_META: Record<AdminPage, { labelFa: string; emoji: string }> = {
  overview: { labelFa: 'داشبورد', emoji: '📊' },
  users: { labelFa: 'کاربران', emoji: '👥' },
  nations: { labelFa: 'کشورها', emoji: '🌍' },
  economy: { labelFa: 'اقتصاد', emoji: '💰' },
  shop: { labelFa: 'فروشگاه', emoji: '🛒' },
  categories: { labelFa: 'دسته‌بندی‌ها', emoji: '🗂️' },
  wars: { labelFa: 'جنگ‌ها', emoji: '⚔️' },
  diplomacy: { labelFa: 'دیپلماسی', emoji: '🌐' },
  statements: { labelFa: 'بیانیه‌ها', emoji: '📜' },
  settings: { labelFa: 'تنظیمات بازی', emoji: '⚙️' },
  audit: { labelFa: 'Audit Log', emoji: '🧾' },
  quota: { labelFa: 'سهمیه', emoji: '📈' },
  backup: { labelFa: 'پشتیبان‌گیری', emoji: '💾' },
  roles: { labelFa: 'نقش‌ها', emoji: '🔐' },
};

/** Admin permission sections (mirrors admin_permissions.resource). */
export const ADMIN_SECTIONS = [
  'users', 'nations', 'economy', 'shop', 'wars', 'diplomacy',
  'statements', 'settings', 'roles', 'backup', 'quota', 'audit',
] as const;
export type AdminSection = (typeof ADMIN_SECTIONS)[number];

export const MAX_STATEMENT_CHARS = 1200;
export const MIN_STATEMENT_CHARS = 10;

/* ----------------- آرایش دفاعی (مرکز فرماندهی دفاع) ----------------- */
/**
 * The 12 tiles of the defense-arrangement screen. 'fortification' is a special token:
 * it commits the nation's fortification-level bonus (nation_settings.fortification_level)
 * rather than a unit category.
 */
export const DEFENSE_ARRANGEMENT = [
  { key: 'tanks', labelFa: 'تانک', emoji: '🚜' },
  { key: 'soldiers', labelFa: 'سرباز', emoji: '🪖' },
  { key: 'ground_air_defense', labelFa: 'پدافند زمینی', emoji: '🛡️' },
  { key: 'apc', labelFa: 'نفربر', emoji: '🚛' },
  { key: 'air_air_defense', labelFa: 'پدافند هوایی', emoji: '🛡️' },
  { key: 'missiles', labelFa: 'موشک دفاعی', emoji: '🚀' },
  { key: 'helicopters', labelFa: 'هلیکوپتر', emoji: '🚁' },
  { key: 'fighters', labelFa: 'جنگنده', emoji: '✈️' },
  { key: 'naval_air_defense', labelFa: 'پدافند دریایی', emoji: '⚓' },
  { key: 'ships', labelFa: 'ناو جنگی', emoji: '🚢' },
  { key: 'fortification', labelFa: 'استحکامات دفاعی', emoji: '🏰' },
  { key: 'radars', labelFa: 'رادار', emoji: '📡' },
] as const;
export type DefenseArrangementKey = (typeof DEFENSE_ARRANGEMENT)[number]['key'];
export const DEFENSE_ARRANGEMENT_KEYS: readonly string[] = DEFENSE_ARRANGEMENT.map((d) => d.key);
export const DEFENSE_FORTIFICATION_TOKEN = 'fortification';

/* ----------------- جایزه شانسی روزانه ----------------- */
/** display catalogue (shared by the Mini App and the bot); weights live server-side */
export const DAILY_PRIZES = [
  { key: 'aster30_10', emoji: '🛡️', labelFa: '۱۰ پدافند Aster 30', kind: 'equipment' },
  { key: 'soldiers_500', emoji: '🪖', labelFa: '۵۰۰ سرباز تکاور', kind: 'equipment' },
  { key: 'su57_5', emoji: '✈️', labelFa: '۵ جنگنده SU-57', kind: 'equipment' },
  { key: 'nimitz_1', emoji: '🚢', labelFa: '۱ ناو هواپیمابر Nimitz', kind: 'equipment' },
  { key: 'df41_2', emoji: '🚀', labelFa: '۲ موشک DF-41', kind: 'equipment' },
  { key: 'coins_5000', emoji: '💰', labelFa: '۵۰۰۰$', kind: 'coins' },
  { key: 'coins_800', emoji: '💰', labelFa: '۸۰۰$', kind: 'coins' },
] as const;
export type DailyPrizeKey = (typeof DAILY_PRIZES)[number]['key'];

/**
 * «پروژه‌های عظیم ملی» — ۸ سازهٔ درآمدزا برای «🏗️ وزارت ساخت‌وساز».
 * تک‌مرحله‌ای (بدون ارتقا)؛ درآمد روزانه از لحظهٔ تکمیل به چرخهٔ درآمد ملی اضافه می‌شود.
 * هزینه ← درآمد روزانه (طبق مشخصات ۲۰۲۶-۱۲):
 */
export interface EconomicProjectDef {
  key: string;
  emoji: string;
  nameFa: string;
  descFa: string;
  cost: number;
  /** ثانیه‌های ساخت — همهٔ پروژه‌ها ۶ ساعت (BUILD_SPEED=0 در تست‌ها آنی می‌شود) */
  durationSeconds: number;
  dailyIncome: number;
  categoryFa: string;
}

export const ECONOMIC_PROJECTS: readonly EconomicProjectDef[] = [
  { key: 'airport', emoji: '✈️', nameFa: 'فرودگاه بین‌المللی', descFa: 'اتصال کشور به شریان‌های هوایی جهان', cost: 700_000, durationSeconds: 21_600, dailyIncome: 1_000_000, categoryFa: 'پروژهٔ ملی' },
  { key: 'seaport', emoji: '🚢', nameFa: 'بندر تجاری', descFa: 'دروازهٔ مبادلات تجاری و دریایی', cost: 900_000, durationSeconds: 21_600, dailyIncome: 1_200_000, categoryFa: 'پروژهٔ ملی' },
  { key: 'university', emoji: '🎓', nameFa: 'دانشگاه ملی', descFa: 'نیروی انسانی متخصص و دانش‌بنیان', cost: 500_000, durationSeconds: 21_600, dailyIncome: 900_000, categoryFa: 'پروژهٔ ملی' },
  { key: 'tech_center', emoji: '💻', nameFa: 'مرکز فناوری', descFa: 'قطب فناوری و اقتصاد دیجیتال', cost: 800_000, durationSeconds: 21_600, dailyIncome: 1_400_000, categoryFa: 'پروژهٔ ملی' },
  { key: 'mall', emoji: '🏬', nameFa: 'مرکز خرید بزرگ', descFa: 'موتور تجارت و مصرف داخلی', cost: 400_000, durationSeconds: 21_600, dailyIncome: 900_000, categoryFa: 'پروژهٔ ملی' },
  { key: 'hydro_dam', emoji: '⚡', nameFa: 'سد و نیروگاه برق‌آبی', descFa: 'انرژی پاک و پایدار ملی', cost: 700_000, durationSeconds: 21_600, dailyIncome: 1_100_000, categoryFa: 'پروژهٔ ملی' },
  { key: 'hotel', emoji: '🏨', nameFa: 'هتل بین‌المللی', descFa: 'گردشگری لوکس و ورود ارز', cost: 350_000, durationSeconds: 21_600, dailyIncome: 900_000, categoryFa: 'پروژهٔ ملی' },
  { key: 'hsr', emoji: '🚄', nameFa: 'راه‌آهن سریع‌السیر', descFa: 'اتصال سریع مراکز جمعیتی؛ ظرفیت شهر را +۱ می‌کند', cost: 600_000, durationSeconds: 21_600, dailyIncome: 1_000_000, categoryFa: 'پروژهٔ ملی' },
] as const;
export const ECONOMIC_PROJECT_KEYS: readonly string[] = ECONOMIC_PROJECTS.map((p) => p.key);

/** کلید راه‌آهن — هر «سطح» ساخته‌شده ظرفیت شهر را یک شهر بالا می‌برد */
export const CITY_CAPACITY_RAILWAY_KEY = 'hsr';

/** «🏙️ ساخت شهر اختصاصی» — نام آزاد، پیش‌نمایش، تأیید؛ ساخت ۲۴ ساعته */
export const CITY_COST = 1_000_000;
export const CITY_DAILY_INCOME = 900_000;
export const CITY_BUILD_SECONDS = 86_400;
export const CITY_BASE_CAPACITY = 1;
export const CITY_NAME_MIN = 2;
export const CITY_NAME_MAX = 40;
