import { afterEach, describe, expect, it, vi } from 'vitest';
import { RateLimitError } from '@chrischall/mcp-utils';
import { RemindClient } from '../src/client.js';
import type { RemindSession } from '../src/session.js';

const SESSION: RemindSession = { cookie: 'a=1', csrfToken: 'tok', capturedAt: 'now' };
const capture = () => Promise.resolve(SESSION);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const ok = () => json({ data: { me: { uuid: 'u1' } } });
const tooMany = (retryAfter?: string) =>
  json({ errors: [{ message: 'Too Many Requests' }] }, 429, retryAfter === undefined ? {} : { 'retry-after': retryAfter });

/** Answers the account probe the first capture makes, then hands the caller's queries to `onQuery`. */
function server(onQuery: (n: number) => Response) {
  let n = 0;
  const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
    const { query } = JSON.parse(init.body as string) as { query: string };
    if (query.includes('RemindMeProbe')) return ok();
    n += 1;
    return onQuery(n);
  });
  return { fetchImpl, queries: () => n };
}

function clientFor(fetchImpl: unknown, sleeps: number[]) {
  return new RemindClient({
    fetchImpl: fetchImpl as never,
    captureSession: capture,
    sessionFile: null,
    minIntervalMs: 0,
    sleep: async (ms) => void sleeps.push(ms),
  });
}

describe('RemindClient — rate-limit back-off', () => {
  it('waits out Retry-After on a 429 and then succeeds', async () => {
    const s = server((n) => (n === 1 ? tooMany('3') : ok()));
    const sleeps: number[] = [];
    await expect(clientFor(s.fetchImpl, sleeps).graphql('query Q { me { uuid } }')).resolves.toEqual({ me: { uuid: 'u1' } });
    expect(s.queries()).toBe(2);
    expect(sleeps).toEqual([3000]);
  });

  it('uses a short default wait when the 429 names none', async () => {
    const s = server((n) => (n === 1 ? tooMany() : ok()));
    const sleeps: number[] = [];
    await clientFor(s.fetchImpl, sleeps).graphql('query Q { me { uuid } }');
    expect(sleeps).toEqual([2000]);
  });

  it('gives up after two retries with a rate-limit error', async () => {
    const s = server(() => tooMany('1'));
    const sleeps: number[] = [];
    const err = await clientFor(s.fetchImpl, sleeps).graphql('query Q { me { uuid } }').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfterSeconds).toBe(1);
    expect(s.queries()).toBe(3);
    expect(sleeps).toEqual([1000, 1000]);
  });

  it('does not wait at all when Retry-After is longer than a call can afford', async () => {
    const s = server(() => tooMany('120'));
    const sleeps: number[] = [];
    const err = await clientFor(s.fetchImpl, sleeps).graphql('query Q { me { uuid } }').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect((err as RateLimitError).retryAfterSeconds).toBe(120);
    expect(s.queries()).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('never re-sends a mutation refused with a 429', async () => {
    const s = server(() => tooMany('1'));
    const sleeps: number[] = [];
    const err = await clientFor(s.fetchImpl, sleeps)
      .graphql('mutation Send($input: PutMessageInput!) { putMessage(input: $input) { id } }', { input: {} })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(s.queries()).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it.each([401, 403])('never retries an HTTP %i', async (status) => {
    const s = server(() => new Response('nope', { status }));
    const sleeps: number[] = [];
    await expect(clientFor(s.fetchImpl, sleeps).graphql('query Q { me { uuid } }')).rejects.toThrow();
    expect(s.queries()).toBe(1);
    expect(sleeps).toEqual([]);
  });

  it('never retries an Unauthorized GraphQL answer through the back-off', async () => {
    const s = server(() => json({ errors: [{ message: 'Unauthorized' }] }));
    const sleeps: number[] = [];
    await expect(clientFor(s.fetchImpl, sleeps).graphql('query Q { me { uuid } }')).rejects.toThrow();
    expect(sleeps).toEqual([]);
  });

  it('really waits when no sleep is injected', async () => {
    vi.useFakeTimers();
    try {
      const s = server((n) => (n === 1 ? tooMany('2') : ok()));
      const client = new RemindClient({ fetchImpl: s.fetchImpl as never, captureSession: capture, sessionFile: null, minIntervalMs: 0 });
      const run = client.graphql('query Q { me { uuid } }');
      await vi.advanceTimersByTimeAsync(1999);
      expect(s.queries()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(run).resolves.toEqual({ me: { uuid: 'u1' } });
      expect(s.queries()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('RemindClient — request pacing', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('starts requests at least 250 ms apart by default, the account probe included', async () => {
    vi.useFakeTimers();
    const starts: number[] = [];
    const fetchImpl = vi.fn(async () => {
      starts.push(Date.now());
      return ok();
    });
    const client = new RemindClient({ fetchImpl: fetchImpl as never, captureSession: capture, sessionFile: null });
    const all = Promise.all([client.graphql('query A { me { uuid } }'), client.graphql('query B { me { uuid } }')]);
    await vi.runAllTimersAsync();
    await all;
    expect(starts.length).toBeGreaterThanOrEqual(3);
    for (let i = 1; i < starts.length; i += 1) expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(250);
  });
});
