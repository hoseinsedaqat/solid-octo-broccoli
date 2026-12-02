import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FLAG_CHOICES } from '@ww/shared';
import { FLAG_IMAGE_CODES, SYMBOL_FLAG_IMAGE_KEYS } from '../../apps/worker/src/services/flagAssets';
import { flagEmojiToIso, flagPhotoUrl } from '../../apps/worker/src/services/mediaService';

const directory = join(process.cwd(), 'apps/frontend/public/media/flags');
const base = { MEDIA_BASE_URL: 'https://media.example' };

function validPng(name: string) {
  const image = readFileSync(join(directory, name));
  expect(image.subarray(0, 8).toString('hex'), name).toBe('89504e470d0a1a0a');
  expect(image.readUInt32BE(16), name).toBeGreaterThan(0);
  expect(image.readUInt32BE(20), name).toBeGreaterThan(0);
}

describe('country and symbol flag assets', () => {
  it('ships a readable image for every supported country and custom symbol', () => {
    expect(FLAG_IMAGE_CODES.size).toBeGreaterThanOrEqual(250);
    for (const code of FLAG_IMAGE_CODES) validPng(`${code}.png`);
    for (const code of SYMBOL_FLAG_IMAGE_KEYS) validPng(`custom-${code}.png`);
    validPng('_group.png');
  });

  it('maps real flags and every predefined game symbol to its own image', () => {
    expect(flagEmojiToIso('🇩🇪')).toBe('de');
    expect(flagPhotoUrl(base, '🇩🇪')).toBe('https://media.example/media/flags/de.png');
    expect(flagPhotoUrl(base, '🇮🇷')).toBe('https://media.example/media/flags/ir.png');
    for (const flag of FLAG_CHOICES) {
      expect(flagPhotoUrl(base, flag), flag).toMatch(/\/media\/flags\/custom-.*\.png$/);
    }
    expect(flagPhotoUrl({}, '🇩🇪')).toBeNull();
    expect(flagPhotoUrl(base, 'نامشخص')).toBe('https://media.example/media/flags/_group.png');
  });
});
