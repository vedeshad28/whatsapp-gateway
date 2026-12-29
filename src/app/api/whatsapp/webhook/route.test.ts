import crypto from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ save: vi.fn(), process: vi.fn(), after: [] as Array<() => unknown> }));
vi.mock('@/lib/whatsapp/inbound', () => ({ saveIncoming: h.save, processIncoming: h.process }));
vi.mock('next/server', async (original) => ({
  ...(await original<typeof import('next/server')>()),
  after: (work: () => unknown) => h.after.push(work),
}));

import { POST } from './route';

function call(body: string, secret = 'test-meta-app-secret') {
  const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex');
  return POST(
    new Request('http://x/api/whatsapp/webhook', { method: 'POST', body, headers: { 'x-hub-signature-256': signature } })
  );
}
const BODY = JSON.stringify({ entry: [{ id: 'WABA', changes: [{ field: 'messages', value: {} }] }] });

describe('POST /api/whatsapp/webhook', () => {
  beforeEach(() => {
    h.after.length = 0;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('saves first, answers 200, then processes what it saved', async () => {
    h.save.mockResolvedValue(['e1']);
    expect((await call(BODY)).status).toBe(200);
    expect(h.process).not.toHaveBeenCalled();
    h.after[0]();
    expect(h.process).toHaveBeenCalledWith(['e1']);
  });

  it('asks Meta to send the call again when it cannot be saved', async () => {
    h.save.mockRejectedValue(new Error('database is down'));
    expect((await call(BODY)).status).toBe(500);
    expect(h.after).toHaveLength(0);
  });

  it('removes NUL characters, which Postgres refuses to store', async () => {
    h.save.mockResolvedValue([]);
    await call('{"entry":[{"id":"a\\u0000b"}]}');
    expect(h.save).toHaveBeenCalledWith({ entry: [{ id: 'ab' }] });
  });

  it('rejects a wrong signature without saving anything', async () => {
    expect((await call(BODY, 'other-secret')).status).toBe(401);
    expect(h.save).not.toHaveBeenCalled();
  });
});
