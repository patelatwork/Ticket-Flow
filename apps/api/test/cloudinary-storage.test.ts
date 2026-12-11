import { describe, expect, it } from 'vitest';
import { CloudinaryObjectStorage, parseCloudinaryUrl, signCloudinaryParams } from '../src/lib/storage.js';

const URL_ENV = 'cloudinary://key-123:secret-456@demo-cloud';
const NOW = 1_700_000_000_000;

describe('parseCloudinaryUrl', () => {
  it('reads key, secret and cloud name', () => {
    expect(parseCloudinaryUrl(URL_ENV)).toEqual({ cloudName: 'demo-cloud', apiKey: 'key-123', apiSecret: 'secret-456' });
  });
  it('rejects other schemes', () => {
    expect(() => parseCloudinaryUrl('https://key:secret@demo')).toThrow(/cloudinary:\/\//);
  });
});

describe('signCloudinaryParams', () => {
  it("matches Cloudinary's documented example", () => {
    // https://cloudinary.com/documentation/authentication_signatures
    const params = { eager: 'w_400,h_300,c_pad|w_260,h_200,c_crop', public_id: 'sample_image', timestamp: '1315060510' };
    expect(signCloudinaryParams(params, 'abcd')).toBe('bfd09f95f331f558cbd1320e67aa8d488770583e');
  });
});

describe('CloudinaryObjectStorage', () => {
  it('uploads a signed, authenticated raw file that overwrites on retry', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fakeFetch = ((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(new Response('{}', { status: 200 }));
    }) as unknown as typeof fetch;

    await new CloudinaryObjectStorage(URL_ENV, fakeFetch, () => NOW).put('tickets/b1/t1.pdf', Buffer.from('%PDF'), 'application/pdf');

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('https://api.cloudinary.com/v1_1/demo-cloud/raw/upload');
    const form = calls[0]?.init.body as FormData;
    const signed = { overwrite: 'true', public_id: 'tickets/b1/t1.pdf', timestamp: '1700000000', type: 'authenticated' };
    for (const [k, v] of Object.entries(signed)) expect(form.get(k)).toBe(v);
    expect(form.get('api_key')).toBe('key-123');
    expect(form.get('signature')).toBe(signCloudinaryParams(signed, 'secret-456'));
    const file = form.get('file') as File;
    expect(await file.text()).toBe('%PDF');
  });

  it('throws on a non-2xx upload so the job retries', async () => {
    const fakeFetch = (() => Promise.resolve(new Response('{"error":{"message":"Invalid Signature"}}', { status: 401 }))) as unknown as typeof fetch;
    const storage = new CloudinaryObjectStorage(URL_ENV, fakeFetch, () => NOW);
    await expect(storage.put('k.pdf', Buffer.from('x'), 'application/pdf')).rejects.toThrow(/401.*Invalid Signature/);
  });

  it('builds an expiring, signed download URL', async () => {
    const url = new URL(await new CloudinaryObjectStorage(URL_ENV, fetch, () => NOW).presignGet('tickets/b1/t1.pdf', 300));

    expect(`${url.origin}${url.pathname}`).toBe('https://api.cloudinary.com/v1_1/demo-cloud/raw/download');
    const q = Object.fromEntries(url.searchParams);
    const signed = {
      attachment: 'true',
      expires_at: '1700000300',
      public_id: 'tickets/b1/t1.pdf',
      timestamp: '1700000000',
      type: 'authenticated',
    };
    expect(q).toEqual({ ...signed, api_key: 'key-123', signature: signCloudinaryParams(signed, 'secret-456') });
  });
});
