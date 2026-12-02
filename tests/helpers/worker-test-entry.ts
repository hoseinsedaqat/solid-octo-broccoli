import worker from '../../apps/worker/src/index';
import type { Env } from '../../apps/worker/src/types';

/**
 * Run the actual worker and webhook, but wait for their waitUntil work before
 * the test receives a response. A fixed sleep after the webhook's fast 200 is
 * not a completion signal and made busy CI runners intermittently race D1 or
 * the Telegram recorder. Production keeps returning immediately.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const pending: Promise<unknown>[] = [];
    const testCtx = {
      waitUntil(promise: Promise<unknown>) {
        pending.push(promise);
        ctx.waitUntil(promise);
      },
      passThroughOnException() { ctx.passThroughOnException(); },
      props: ctx.props,
    } as ExecutionContext;
    const response = await worker.fetch!(request, env, testCtx);
    // A task may add another waitUntil while it is running.
    for (let i = 0; i < pending.length; i++) await pending[i];
    return response;
  },
  scheduled: worker.scheduled,
};
