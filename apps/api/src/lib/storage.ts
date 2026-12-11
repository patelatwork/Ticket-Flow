import { createHash } from 'node:crypto';
import { CreateBucketCommand, GetObjectCommand, HeadBucketCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { env } from '../config/env.js';

/** The slice of S3 the app uses; tests substitute an in-memory implementation. */
export interface ObjectStorage {
  put(key: string, body: Buffer, contentType: string): Promise<void>;
  /** A short-lived GET URL the browser can open directly. */
  presignGet(key: string, ttlSeconds: number, downloadName: string): Promise<string>;
  ensureBucket(): Promise<void>;
}

/**
 * MinIO/S3. Two clients: one for the internal endpoint (uploads from the worker inside the
 * Docker network) and one whose endpoint is baked into presigned URLs, which must be
 * reachable from the user's browser (e.g. http://localhost:9000).
 */
export class S3ObjectStorage implements ObjectStorage {
  private readonly client: S3Client;
  private readonly presignClient: S3Client;

  constructor(private readonly bucket: string = env.S3_BUCKET) {
    const base = {
      region: env.S3_REGION,
      forcePathStyle: true, // MinIO
      credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
    };
    this.client = new S3Client({ ...base, endpoint: env.S3_ENDPOINT });
    this.presignClient = new S3Client({ ...base, endpoint: env.S3_PUBLIC_ENDPOINT ?? env.S3_ENDPOINT });
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    // PUT of the same key overwrites, so re-running an upload is idempotent.
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }));
  }

  presignGet(key: string, ttlSeconds: number, downloadName: string): Promise<string> {
    return getSignedUrl(
      this.presignClient,
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key,
        ResponseContentDisposition: `attachment; filename="${downloadName.replace(/[^\w.-]/g, '_')}"`,
      }),
      { expiresIn: ttlSeconds },
    );
  }

  async ensureBucket(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
    }
  }
}

export interface CloudinaryCredentials {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
}

/** Parses cloudinary://<api_key>:<api_secret>@<cloud_name> (the dashboard's "API environment variable"). */
export function parseCloudinaryUrl(value: string): CloudinaryCredentials {
  const url = new URL(value);
  if (url.protocol !== 'cloudinary:' || !url.username || !url.password || !url.hostname) {
    throw new Error('CLOUDINARY_URL must look like cloudinary://<api_key>:<api_secret>@<cloud_name>');
  }
  return {
    cloudName: url.hostname,
    apiKey: decodeURIComponent(url.username),
    apiSecret: decodeURIComponent(url.password),
  };
}

/**
 * Cloudinary's request signature: params sorted by name, joined as `k=v&k=v`, the API secret
 * appended, SHA-1 hex. `file`, `api_key`, `resource_type` and `cloud_name` are never signed.
 */
export function signCloudinaryParams(params: Record<string, string>, apiSecret: string): string {
  const toSign = Object.keys(params)
    .sort()
    .map((k) => `${k}=${params[k] ?? ''}`)
    .join('&');
  return createHash('sha1').update(toSign + apiSecret).digest('hex');
}

/**
 * Cloudinary, for hosts without S3. PDFs are stored as `raw` resources with delivery type
 * `authenticated`, so the public CDN URL refuses them; downloads go through a signed,
 * expiring URL on the API's download endpoint, the equivalent of an S3 presigned GET.
 * The storage key (e.g. tickets/<booking>/<ticket>.pdf) is the public_id, extension included,
 * as Cloudinary expects for raw files.
 */
export class CloudinaryObjectStorage implements ObjectStorage {
  private readonly creds: CloudinaryCredentials;

  constructor(
    cloudinaryUrl: string = env.CLOUDINARY_URL ?? '',
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {
    this.creds = parseCloudinaryUrl(cloudinaryUrl);
  }

  private apiUrl(path: string): string {
    return `https://api.cloudinary.com/v1_1/${encodeURIComponent(this.creds.cloudName)}/${path}`;
  }

  private timestamp(): string {
    return String(Math.floor(this.now() / 1000));
  }

  async put(key: string, body: Buffer, contentType: string): Promise<void> {
    // overwrite=true: re-running an upload replaces the same public_id, so retries are idempotent.
    const params = { overwrite: 'true', public_id: key, timestamp: this.timestamp(), type: 'authenticated' };
    const form = new FormData();
    for (const [k, v] of Object.entries(params)) form.append(k, v);
    form.append('api_key', this.creds.apiKey);
    form.append('signature', signCloudinaryParams(params, this.creds.apiSecret));
    form.append('file', new Blob([new Uint8Array(body)], { type: contentType }), key.split('/').pop() ?? 'file');

    const res = await this.fetchImpl(this.apiUrl('raw/upload'), {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => '')).slice(0, 500);
      throw new Error(`Cloudinary upload responded ${res.status}: ${detail}`);
    }
  }

  /**
   * Cloudinary names the download after the public_id (`<ticket-id>.pdf`), so `downloadName`
   * is not used here.
   */
  presignGet(key: string, ttlSeconds: number): Promise<string> {
    const nowSeconds = Math.floor(this.now() / 1000);
    const params = {
      attachment: 'true',
      expires_at: String(nowSeconds + ttlSeconds),
      public_id: key,
      timestamp: String(nowSeconds),
      type: 'authenticated',
    };
    const query = new URLSearchParams({
      ...params,
      api_key: this.creds.apiKey,
      signature: signCloudinaryParams(params, this.creds.apiSecret),
    });
    return Promise.resolve(`${this.apiUrl('raw/download')}?${query.toString()}`);
  }

  /** No bucket to create: checks the credentials instead, so a bad CLOUDINARY_URL shows up in the boot log. */
  async ensureBucket(): Promise<void> {
    const basic = Buffer.from(`${this.creds.apiKey}:${this.creds.apiSecret}`).toString('base64');
    const res = await this.fetchImpl(this.apiUrl('ping'), {
      headers: { authorization: `Basic ${basic}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Cloudinary ping responded ${res.status}`);
  }
}

export class InMemoryObjectStorage implements ObjectStorage {
  readonly objects = new Map<string, { body: Buffer; contentType: string }>();

  put(key: string, body: Buffer, contentType: string): Promise<void> {
    this.objects.set(key, { body, contentType });
    return Promise.resolve();
  }

  presignGet(key: string, ttlSeconds: number): Promise<string> {
    return Promise.resolve(`memory://${key}?expires=${ttlSeconds}`);
  }

  ensureBucket(): Promise<void> {
    return Promise.resolve();
  }
}

let storage: ObjectStorage | undefined;

export function setObjectStorage(next: ObjectStorage): void {
  storage = next;
}

export function createObjectStorage(): ObjectStorage {
  return env.STORAGE_DRIVER === 'cloudinary' ? new CloudinaryObjectStorage() : new S3ObjectStorage();
}

export function getObjectStorage(): ObjectStorage {
  storage ??= createObjectStorage();
  return storage;
}
