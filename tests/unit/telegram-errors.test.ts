import { describe, expect, it } from 'vitest';
import { TelegramApi } from '../../apps/worker/src/bot/telegram';

function client(description: string) {
  const fetcher = (async () => new Response(JSON.stringify({ ok: false, error_code: 400, description }), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
  return new TelegramApi('test', 'https://telegram.test', fetcher);
}

describe('Telegram edit errors', () => {
  it('ignores only an unchanged message', async () => {
    expect(await client('Bad Request: message is not modified').editMessageText(1, 2, 'x')).toBeNull();
  });
  it('does not hide invalid HTML or revoked permissions', async () => {
    await expect(client("Bad Request: can't parse entities").editMessageText(1, 2, 'x')).rejects.toThrow("can't parse entities");
    await expect(client('Forbidden: bot is not an administrator').editMessageText(1, 2, 'x')).rejects.toThrow('administrator');
  });
});
