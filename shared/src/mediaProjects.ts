/** Virtual film/game productions. Prices and income are in game dollars. */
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
const B = 1_000_000_000;
export const MEDIA_BUILD_SECONDS = 1_800;
export const MEDIA_PROJECTS: readonly MediaProjectDef[] = [
  { key: 'studio', category: 'game', nameFa: 'استودیو بازی‌سازی', emoji: '🎮', cost: 2 * B, dailyIncome: 300_000_000, unique: false },
  { key: 'dream_league_2026', category: 'game', nameFa: 'دریم لیگ ۲۰۲۶', emoji: '⚽', cost: 4 * B, dailyIncome: 600_000_000, unique: true },
  { key: 'delta_force', category: 'game', nameFa: 'دلتافورس', emoji: '🎯', cost: 5 * B, dailyIncome: 800_000_000, unique: true },
  { key: 'free_fire', category: 'game', nameFa: 'فری‌فایر', emoji: '🔥', cost: 6 * B, dailyIncome: 900_000_000, unique: true },
  { key: 'cod_mobile', category: 'game', nameFa: 'کالاف دیوتی موبایل', emoji: '🎮', cost: 10 * B, dailyIncome: 3 * B, unique: true },
  { key: 'pubg_mobile', category: 'game', nameFa: 'پابجی موبایل', emoji: '🎮', cost: 10 * B, dailyIncome: 3 * B, unique: true },
  { key: 'godal', category: 'film', nameFa: 'گودال', emoji: '🎬', cost: 1 * B, dailyIncome: 200_000_000, unique: true },
  { key: 'ramo', category: 'film', nameFa: 'رامو', emoji: '🎞️', cost: 1_200_000_000, dailyIncome: 300_000_000, unique: true },
  { key: 'silver_horizon', category: 'film', nameFa: 'Silver Horizon', emoji: '🎬', cost: 2 * B, dailyIncome: 400_000_000, unique: false },
  { key: 'silent_storm', category: 'film', nameFa: 'Silent Storm', emoji: '🎥', cost: 3 * B, dailyIncome: 600_000_000, unique: true },
  { key: 'neon_rift', category: 'film', nameFa: 'Neon Rift', emoji: '🎞️', cost: 4 * B, dailyIncome: 800_000_000, unique: true },
  { key: 'midnight_echo', category: 'film', nameFa: 'Midnight Echo', emoji: '🎬', cost: 5 * B, dailyIncome: 1 * B, unique: false },
  { key: 'nova_quest', category: 'film', nameFa: 'Nova Quest', emoji: '🎥', cost: 6 * B, dailyIncome: 1_200_000_000, unique: false },
  { key: 'frozen_echo', category: 'film', nameFa: 'Frozen Echo', emoji: '🎞️', cost: 7 * B, dailyIncome: 1_500_000_000, unique: false },
  { key: 'lunar_veil', category: 'film', nameFa: 'Lunar Veil', emoji: '🎬', cost: 10 * B, dailyIncome: 2_500_000_000, unique: false },
  { key: 'ghost_river', category: 'film', nameFa: 'Ghost River', emoji: '🎥', cost: 15 * B, dailyIncome: 3_700_000_000, unique: true },
  { key: 'crimson_twilight', category: 'film', nameFa: 'Crimson Twilight', emoji: '🎞️', cost: 20 * B, dailyIncome: 6 * B, unique: false },
  { key: 'sino', category: 'film', nameFa: 'سینو', emoji: '🎬', cost: 30 * B, dailyIncome: 10 * B, unique: false },
] as const;
export const mediaProjectDef = (key: string) => MEDIA_PROJECTS.find((p) => p.key === key);
