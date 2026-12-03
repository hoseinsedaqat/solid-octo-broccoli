/** Virtual film/game productions. Prices and income are in game dollars.
 * Existing projects retain their recorded cost and daily income; these values
 * apply only to projects started after the catalogue changes. */
export type MediaProjectCategory = 'game' | 'film';
export interface MediaProjectDef {
  key: string;
  category: MediaProjectCategory;
  nameFa: string;
  emoji: string;
  cost: number;
  dailyIncome: number;
  unique: boolean;
}
export const MEDIA_BUILD_SECONDS = 1_800;
export const MEDIA_PROJECTS: readonly MediaProjectDef[] = [
  { key: 'studio', category: 'game', nameFa: 'استودیو بازی‌سازی', emoji: '🎮', cost: 1_000_000, dailyIncome: 120_000, unique: false },
  { key: 'dream_league_2026', category: 'game', nameFa: 'دریم لیگ ۲۰۲۶', emoji: '⚽', cost: 2_000_000, dailyIncome: 220_000, unique: true },
  { key: 'delta_force', category: 'game', nameFa: 'دلتافورس', emoji: '🎯', cost: 2_500_000, dailyIncome: 300_000, unique: true },
  { key: 'free_fire', category: 'game', nameFa: 'فری‌فایر', emoji: '🔥', cost: 3_000_000, dailyIncome: 380_000, unique: true },
  { key: 'cod_mobile', category: 'game', nameFa: 'کالاف دیوتی موبایل', emoji: '🎮', cost: 5_000_000, dailyIncome: 650_000, unique: true },
  { key: 'pubg_mobile', category: 'game', nameFa: 'پابجی موبایل', emoji: '🎮', cost: 5_500_000, dailyIncome: 750_000, unique: true },
  { key: 'godal', category: 'film', nameFa: 'گودال', emoji: '🎬', cost: 1_500_000, dailyIncome: 180_000, unique: true },
  { key: 'ramo', category: 'film', nameFa: 'رامو', emoji: '🎞️', cost: 2_000_000, dailyIncome: 250_000, unique: true },
  { key: 'silver_horizon', category: 'film', nameFa: 'Silver Horizon', emoji: '🎬', cost: 2_500_000, dailyIncome: 300_000, unique: false },
  { key: 'silent_storm', category: 'film', nameFa: 'Silent Storm', emoji: '🎥', cost: 3_000_000, dailyIncome: 380_000, unique: true },
  { key: 'neon_rift', category: 'film', nameFa: 'Neon Rift', emoji: '🎞️', cost: 3_500_000, dailyIncome: 450_000, unique: true },
  { key: 'midnight_echo', category: 'film', nameFa: 'Midnight Echo', emoji: '🎬', cost: 4_500_000, dailyIncome: 550_000, unique: false },
  { key: 'nova_quest', category: 'film', nameFa: 'Nova Quest', emoji: '🎥', cost: 5_500_000, dailyIncome: 650_000, unique: false },
  { key: 'frozen_echo', category: 'film', nameFa: 'Frozen Echo', emoji: '🎞️', cost: 6_500_000, dailyIncome: 800_000, unique: false },
  { key: 'lunar_veil', category: 'film', nameFa: 'Lunar Veil', emoji: '🎬', cost: 8_000_000, dailyIncome: 1_000_000, unique: false },
  { key: 'ghost_river', category: 'film', nameFa: 'Ghost River', emoji: '🎥', cost: 9_000_000, dailyIncome: 1_200_000, unique: true },
  { key: 'crimson_twilight', category: 'film', nameFa: 'Crimson Twilight', emoji: '🎞️', cost: 11_000_000, dailyIncome: 1_500_000, unique: false },
  { key: 'sino', category: 'film', nameFa: 'سینو', emoji: '🎬', cost: 14_000_000, dailyIncome: 1_900_000, unique: false },
] as const;
export const mediaProjectDef = (key: string) => MEDIA_PROJECTS.find((p) => p.key === key);
