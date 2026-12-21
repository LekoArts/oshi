import { createClient, type Client } from '@libsql/client';
import { vi } from 'vitest';
import { tempDbUrl } from '../helpers/temp-db';

export const memoryDb = (): Client => createClient({ url: ':memory:' });

/** A temp-file DB shared by several clients, simulating several instances on one database. */
export function sharedFileDb(count = 2): Client[] {
  const url = tempDbUrl();
  return Array.from({ length: count }, () => createClient({ url }));
}

export interface Call {
  url: URL;
  init: RequestInit;
  at: number;
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** fetch stub: records each call and answers with `respond(call, index)`. */
export function stubFetch(respond: (call: Call, i: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (input: string | URL | Request, init: RequestInit = {}) => {
    const call = { url: new URL(String(input)), init, at: Date.now() };
    calls.push(call);
    return respond(call, calls.length - 1);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

/** Advances fake timers in small steps until `p` settles. */
export async function drive<T>(p: Promise<T>, step = 10, maxMs = 10 * 60_000): Promise<T> {
  let done = false;
  p.then(
    () => (done = true),
    () => (done = true),
  );
  for (let t = 0; !done && t < maxMs; t += step) await vi.advanceTimersByTimeAsync(step);
  return p;
}

export const headersOf = (init: RequestInit) => new Headers(init.headers);
