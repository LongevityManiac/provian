/**
 * reportSessionIdHealth posts one provider's hourly page-shape tally to the relay under device auth.
 * RED controls: no device credentials sends nothing; a refused or failed post resolves false and never throws.
 */
import { describe, it, expect, vi } from 'vitest';
import { ProvianClient } from './ProvianClient';

const report = { schema: 'desktop_session_ids/v1' as const, provider: 'chatgpt', shapes: [{ shape: '/c/:id', pages: 2, pages_with_id: 2 }] };

function client(creds = true) {
  const c = new ProvianClient(creds
    ? { relayUrl: 'https://relay.test', deviceKey: 'pdk_x', deviceSecret: 'pds_x', deviceId: 'dev_t' }
    : { relayUrl: 'https://relay.test' });
  const fetch = vi.spyOn(c as unknown as { fetchWithTimeout: (url: string, init: RequestInit) => Promise<Response> }, 'fetchWithTimeout');
  return { c, fetch };
}

describe('reportSessionIdHealth', () => {
  it('posts the report as is, with device auth, to the capture route', async () => {
    const { c, fetch } = client();
    fetch.mockResolvedValue(new Response(null, { status: 204 }));
    expect(await c.reportSessionIdHealth(report)).toBe(true);
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe('https://relay.test/v1/capture/desktop-session-ids');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual(report);
    expect((init.headers as Record<string, string>).Authorization ?? (init.headers as Record<string, string>).authorization).toBeTruthy();
  });
  it('RED: without device credentials nothing is sent', async () => {
    const { c, fetch } = client(false);
    expect(await c.reportSessionIdHealth(report)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('RED: a refused or failed post resolves false and never throws', async () => {
    const { c, fetch } = client();
    fetch.mockResolvedValueOnce(new Response('{}', { status: 400 }));
    expect(await c.reportSessionIdHealth(report)).toBe(false);
    fetch.mockRejectedValueOnce(new Error('offline'));
    expect(await c.reportSessionIdHealth(report)).toBe(false);
  });
});
