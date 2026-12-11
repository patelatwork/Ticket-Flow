import { describe, expect, it } from 'vitest';
import { BrevoMailer, parseAddress } from '../src/modules/notifications/notifications.service.js';

describe('parseAddress', () => {
  it('splits "Name <email>"', () => {
    expect(parseAddress('TicketFlow <tickets@example.com>')).toEqual({ name: 'TicketFlow', email: 'tickets@example.com' });
  });
  it('accepts a bare address', () => {
    expect(parseAddress(' tickets@example.com ')).toEqual({ email: 'tickets@example.com' });
  });
  it('drops an empty display name', () => {
    expect(parseAddress('<tickets@example.com>')).toEqual({ email: 'tickets@example.com' });
  });
});

describe('BrevoMailer', () => {
  const message = { to: 'fan@example.com', subject: 'Your tickets', text: 'See you there' };

  it('posts the message to the transactional email API with the key header', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{"messageId":"1"}', { status: 201 }));
    }) as unknown as typeof fetch;

    await new BrevoMailer('key-123', fakeFetch).send(message);

    expect(calls).toHaveLength(1);
    const call = calls[0];
    expect(call?.url).toBe('https://api.brevo.com/v3/smtp/email');
    expect((call?.init.headers as Record<string, string>)['api-key']).toBe('key-123');
    expect(JSON.parse(call?.init.body as string)).toEqual({
      sender: { name: 'TicketFlow', email: 'tickets@ticketflow.dev' },
      to: [{ email: 'fan@example.com' }],
      subject: 'Your tickets',
      textContent: 'See you there',
    });
  });

  it('throws on a non-2xx response so the job retries', async () => {
    const fakeFetch = (() => Promise.resolve(new Response('{"code":"unauthorized"}', { status: 401 }))) as unknown as typeof fetch;
    await expect(new BrevoMailer('bad', fakeFetch).send(message)).rejects.toThrow(/Brevo responded 401/);
  });
});
