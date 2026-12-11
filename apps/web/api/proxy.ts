import { proxy } from './_lib/proxy.js';

/**
 * /api/* and /admin/queues/* -> API_ORIGIN (see vercel.json). Web-standard handlers on Vercel's
 * Node runtime; one per method, all the same proxy.
 */
declare const process: { env: Record<string, string | undefined> };

const handle = (request: Request): Promise<Response> => proxy(request, { API_ORIGIN: process.env.API_ORIGIN });

export const GET = handle;
export const HEAD = handle;
export const POST = handle;
export const PUT = handle;
export const PATCH = handle;
export const DELETE = handle;
export const OPTIONS = handle;
