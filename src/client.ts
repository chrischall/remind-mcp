import {
  EdgeBlockedError,
  McpToolError,
  RateLimitError,
  createThrottle,
  describeTransportFailure,
  detectEdgeBlock,
  fetchBounded,
  isTimeoutError,
  messageOf,
  parseRetryAfterMs,
  transportCauseCode,
  truncateErrorMessage,
  type Throttle,
} from '@chrischall/mcp-utils';
import {
  CookieSessionManager,
  createFileStatePersistence,
  resolveStateFile,
} from '@chrischall/mcp-utils/session';
import { isReadOnlyGraphqlDocument } from '@chrischall/mcp-utils/graphql';
import { ME_PROBE } from './queries.js';
import {
  REMIND_ORIGIN,
  captureRemindHeaders,
  createRemindTransport,
  sessionFromEnv,
  type HeaderCapturer,
  type RemindSession,
} from './session.js';

export interface GraphQLError {
  message: string;
  path?: (string | number)[];
  extensions?: { code?: string };
}
export interface GraphQLResponse<T = unknown> {
  data?: T | null;
  errors?: GraphQLError[];
}

/**
 * Remind answers an expired session with **HTTP 200** and a GraphQL error whose
 * message is `Unauthorized`, so expiry cannot be read off the status code. It
 * also returns that same shape for a field the *account* may not use (a parent
 * account asking for a teacher-only query), which is NOT an expiry — hence the
 * distinction below is drawn on the top-level `me` probe, not on any error.
 */
export function isUnauthorized(res: GraphQLResponse): boolean {
  return (res.errors ?? []).some(
    (e) => e.message === 'Unauthorized' || e.extensions?.code === 'unauthorized',
  );
}

/**
 * Remind refused the session itself — the replay after a re-capture was still
 * `Unauthorized`. Carries 401 so the healthcheck ladder reads it as
 * `credential_rejected`; Remind itself answers these with HTTP 200.
 */
export class RemindUnauthorizedError extends McpToolError {
  readonly status = 401;
  constructor(hint: string) {
    super('Remind rejected the request as unauthorized.', { hint });
    this.name = 'RemindUnauthorizedError';
  }
}

/**
 * Remind refused the REMIND_COOKIE/REMIND_CSRF_TOKEN pair and the browser
 * capture could not stand in. Only the operator can fix it, by refreshing the
 * env vars, so the hint says exactly that. Carries 401 like
 * {@link RemindUnauthorizedError}.
 */
export class RemindEnvSessionRejectedError extends McpToolError {
  readonly status = 401;
  constructor(cause: unknown) {
    super(
      'Remind rejected the session in REMIND_COOKIE/REMIND_CSRF_TOKEN (it has expired), ' +
        'and no fresh session could be captured from the browser.',
      {
        cause,
        hint:
          'Refresh REMIND_COOKIE and REMIND_CSRF_TOKEN from a signed-in remind.com tab and restart ' +
          `the server — or unset them and open ${REMIND_ORIGIN} in Chrome while signed in.`,
      },
    );
    this.name = 'RemindEnvSessionRejectedError';
  }
}

/** A non-2xx from /graphql with no GraphQL error body; carries the status. */
export class RemindHttpError extends McpToolError {
  constructor(readonly status: number) {
    super(`Remind GraphQL HTTP ${status}.`);
    this.name = 'RemindHttpError';
  }
}

type Fetch = typeof globalThis.fetch;

/**
 * How long a captured session may be reused from the cache before the browser
 * is asked for a fresh one. Long enough that an overnight cold start never
 * needs the tab; short enough that a cached jar does not outlive the browser
 * session it was lifted from indefinitely.
 */
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Upper bound on one GraphQL round-trip. Without it a stalled connection hangs
 * the tool (and the `me` probe that decides expiry) until the MCP client gives
 * up; the caller's own cancellation is honoured on top of it.
 */
export const GRAPHQL_TIMEOUT_MS = 30_000;

/** Minimum spacing between the starts of two requests to Remind. */
export const MIN_REQUEST_INTERVAL_MS = 250;
/** How many times a rate-limited (429) GraphQL read is sent again. Mutations never are. */
export const MAX_RATE_LIMIT_RETRIES = 2;
/** The wait before a retry when a 429 names none. */
export const DEFAULT_RATE_LIMIT_WAIT_MS = 2_000;
/**
 * The longest single wait a 429 may ask for and still be retried. Two of these
 * keep a rate-limited call inside about 25 s; a longer Retry-After is reported
 * at once rather than slept through.
 */
export const MAX_RATE_LIMIT_WAIT_MS = 10_000;

/** One GraphQL round-trip plus the verdict on whether it proved the session dead. */
interface Attempt {
  res: GraphQLResponse;
  expired: boolean;
}

export interface RemindClientOpts {
  /** Injectable for tests. Defaults to a receiver-safe wrapper around global fetch. */
  fetchImpl?: Fetch;
  /**
   * Replace the whole bridge bootstrap: return a session directly and no
   * transport is ever constructed.
   *
   * **Takes precedence over {@link transportFactory}** — supply one or the
   * other, not both. This one short-circuits the bootstrap entirely, so a
   * `transportFactory` passed alongside it is never reached.
   */
  captureSession?: () => Promise<RemindSession>;
  /**
   * Replace only the transport the bootstrap lifts headers from, keeping the
   * real capture logic. Ignored when {@link captureSession} is also given.
   */
  transportFactory?: () => Promise<{
    server: HeaderCapturer;
    /** Loads the bridge identity (`FetchproxyServer.listen()`); required before any capture. */
    start: () => Promise<void>;
    close: () => Promise<void>;
  }>;
  /**
   * Where the captured session is cached between runs. Defaults to
   * `$MCP_DATA_DIR`/`$HOME`; pass `null` to disable persistence entirely
   * (tests, and anyone who would rather re-capture each time).
   */
  sessionFile?: string | null;
  /** Minimum spacing between request starts (default {@link MIN_REQUEST_INTERVAL_MS}). */
  minIntervalMs?: number;
  /** Injectable wait used between rate-limit retries (tests). */
  sleep?: (ms: number) => Promise<void>;
}

export class RemindClient {
  /** Every request — probes included — goes through one throttle, so
   *  concurrent tool calls start at least `minIntervalMs` apart. */
  private readonly fetchImpl: Fetch;
  private readonly throttle: Throttle;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly sessions: CookieSessionManager<RemindSession, Attempt>;
  private readonly transportFactory: NonNullable<RemindClientOpts['transportFactory']>;
  /** Sessions already shown (this process) to authenticate as their bound account. */
  private readonly verified = new WeakSet<RemindSession>();
  /** Sessions that came from REMIND_COOKIE/REMIND_CSRF_TOKEN rather than a capture. */
  private readonly envSessions = new WeakSet<RemindSession>();
  /**
   * Set once Remind has refused the env-supplied pair. The env cannot change
   * within a process, so re-reading it would only replay the same dead pair;
   * every later login goes to the browser capture instead.
   */
  private envRejected = false;

  constructor(opts: RemindClientOpts = {}) {
    this.transportFactory = opts.transportFactory ?? (() => createRemindTransport());
    // A bare `fetch` reference called as `this.fetchImpl(...)` binds the wrong
    // receiver and throws "Illegal invocation" on older undici. Wrap it.
    const inner: Fetch = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.throttle = createThrottle({ minIntervalMs: opts.minIntervalMs ?? MIN_REQUEST_INTERVAL_MS });
    this.fetchImpl = (input, init) => this.throttle(() => inner(input, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    const capture = opts.captureSession ?? (() => this.bootstrapViaBridge());
    this.sessions = new CookieSessionManager<RemindSession, Attempt>({
      // A captured session is stamped with the account it authenticates as, so
      // a cached copy can later be checked against that account (attempt()).
      // An env session is the operator's explicit choice and is left unbound.
      login: async () => {
        const env = this.envRejected ? undefined : sessionFromEnv();
        if (env) {
          this.envSessions.add(env);
          return env;
        }
        try {
          return await this.bindAccount(await capture());
        } catch (err) {
          throw this.envRejected ? new RemindEnvSessionRejectedError(err) : err;
        }
      },
      // A failed re-login normally surfaces the original Unauthorized, whose
      // hint points at the browser. When the dead session was the env pair,
      // the actionable failure is the env one — surface that instead.
      onReplayLoginError: (err) => {
        if (err instanceof RemindEnvSessionRejectedError) throw err;
      },
      maxAgeMs: SESSION_MAX_AGE_MS,
      // Expiry is decided inside the call (see attempt()), where the session is
      // in hand to probe with; invalidating on any Unauthorized would discard a
      // valid persisted session whenever a parent touched a teacher-only field.
      isExpired: (attempt) => attempt.expired,
      // Without this the bridge capture re-runs on every cold start, and that
      // capture can only complete while the signed-in tab happens to make a
      // /graphql request — so a hosted child restarting overnight would hang
      // rather than reconnect. Cached, the browser is needed once.
      persistence: opts.sessionFile === null ? undefined : createFileStatePersistence({
        filePath:
          opts.sessionFile ??
          resolveStateFile({ envVar: 'REMIND_SESSION_FILE', fileName: 'session.json', subdir: '.remind-mcp' }),
        // Only an account-bound record is restorable: an unbound one (an env
        // session, a legacy file, a capture whose `me` probe failed) cannot be
        // shown to belong to anyone, so it is re-captured instead. A record with
        // no clock counts as infinitely old rather than freshly minted.
        validate: (raw) => {
          const r = raw as { session?: Partial<RemindSession>; sessionAt?: number } | null;
          if (!r?.session?.cookie || !r.session.csrfToken || !r.session.accountUuid) return null;
          return { session: r.session as RemindSession, sessionAt: r.sessionAt ?? 0 };
        },
      }),
    });
  }

  /**
   * One-time credential lift from the signed-in tab; not on the hot path.
   * Both headers ride the SAME next request, so the two captures must be armed
   * concurrently — awaiting them in series would arm the second only after the
   * request that satisfied the first had already gone by.
   */
  private async bootstrapViaBridge(): Promise<RemindSession> {
    const transport = await this.transportFactory();
    try {
      // `@fetchproxy/server` refuses every verb ("ensureConnected called
      // before listen()") until listen() has loaded the bridge identity, and
      // the transport's start() is what calls it. The port still binds lazily
      // on the capture itself, so starting here costs nothing at boot.
      await transport.start();
      return await captureRemindHeaders(transport.server);
    } finally {
      await transport.close().catch(() => {});
    }
  }

  /** Stamp a freshly captured session with its `me.uuid`; unbound if that cannot be read. */
  private async bindAccount(session: RemindSession): Promise<RemindSession> {
    let accountUuid: string | undefined;
    try {
      const probe = await this.post<{ me?: { uuid?: string } | null }>(session, ME_PROBE, {});
      if (!isUnauthorized(probe)) accountUuid = probe.data?.me?.uuid ?? undefined;
    } catch {
      // Leave it unbound: usable now, but never restored from the cache.
    }
    const bound: RemindSession = { ...session, accountUuid };
    if (!accountUuid) delete bound.accountUuid;
    this.verified.add(bound);
    return bound;
  }

  /** Run a GraphQL document, replaying exactly once if the session expired. */
  async graphql<T = unknown>(
    query: string,
    variables: Record<string, unknown> = {},
  ): Promise<T> {
    const { res } = await this.sessions.withSession(async (session) => {
      const attempt = await this.attempt(session, query, variables);
      if (attempt.expired && this.envSessions.has(session)) this.envRejected = true;
      return attempt;
    });
    if (res.errors?.length) {
      const first = res.errors[0];
      if (isUnauthorized(res)) {
        throw new RemindUnauthorizedError(
          'Either the captured session expired, or this account lacks access to that data ' +
            '(scheduled messages and org admin queries are owner/teacher-only). ' +
            `Open ${REMIND_ORIGIN} in Chrome while signed in and retry.`,
        );
      }
      throw new McpToolError(
        truncateErrorMessage(`Remind GraphQL error: ${first.message}`),
        { hint: first.path ? `Failed at: ${first.path.join('.')}` : undefined },
      );
    }
    if (res.data == null) throw new McpToolError('Remind returned no data for that query.');
    return res.data as T;
  }

  /**
   * Run the document and judge whether an `Unauthorized` means the session is
   * dead. Remind uses the same error for a field this account may not use, so
   * an error scoped to a field other than `me` is checked against a minimal
   * `me` probe on the same session: only if that is also refused is it expiry.
   */
  private async attempt(
    session: RemindSession,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<Attempt> {
    // A session restored from the cache is used only once a `me` probe shows it
    // still authenticates as the account it was captured for. Anything else —
    // another account, or no account — is treated as expiry and re-captured.
    if (session.accountUuid && !this.verified.has(session)) {
      let probe: GraphQLResponse<{ me?: { uuid?: string } | null }>;
      try {
        probe = await this.post(session, ME_PROBE, {});
      } catch (err) {
        // A CDN/WAF block says nothing about the session either; surface it as
        // what it is rather than as a failed verification.
        if (err instanceof EdgeBlockedError) throw err;
        // Could not tell (network blip, interstitial). Like the probe below, keep
        // the session rather than discard a valid cache — but it stays unverified,
        // so the caller's query is not sent on it; the next call probes again.
        // Re-capturing here would need the browser mid-outage and drop the cache.
        throw new McpToolError(
          `Could not verify the cached Remind session: ${messageOf(err)}`,
          { cause: err, hint: 'The session was kept; retry once remind.com is reachable.' },
        );
      }
      if (probe.data?.me?.uuid !== session.accountUuid) {
        return { res: { errors: [{ message: 'Unauthorized' }] }, expired: true };
      }
      this.verified.add(session);
    }
    const res = await this.post(session, query, variables);
    if (!isUnauthorized(res)) return { res, expired: false };
    const sessionWide = (res.errors ?? []).some(
      (e) => isUnauthorized({ errors: [e] }) && (!e.path?.length || e.path[0] === 'me'),
    );
    if (sessionWide) return { res, expired: true };
    let probe: GraphQLResponse<{ me?: { uuid?: string } | null }>;
    try {
      probe = await this.post(session, ME_PROBE, {});
    } catch {
      // Could not tell; keep the session and surface the original error.
      return { res, expired: false };
    }
    return { res, expired: isUnauthorized(probe) || !probe.data?.me?.uuid };
  }

  /**
   * {@link postOnce}. A READ (a document with no mutation) Remind answers 429
   * is sent again — at most {@link MAX_RATE_LIMIT_RETRIES} times, after the
   * Retry-After it names. A mutation is never re-sent: its 429 throws
   * RateLimitError at once. Only 429: every other status, and every GraphQL
   * `Unauthorized`, is the session manager's to judge.
   */
  private async post<T>(
    session: RemindSession,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<GraphQLResponse<T>> {
    const retries = isReadOnlyGraphqlDocument(query) ? MAX_RATE_LIMIT_RETRIES : 0;
    for (let attempt = 0; ; attempt += 1) {
      const result = await this.postOnce<T>(session, query, variables);
      if (!('retryAfter' in result)) return result.parsed;
      const header = result.retryAfter;
      const seconds = header === null ? NaN : Number(header.trim());
      const asked = Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
      if (attempt >= retries || (asked !== undefined && asked * 1000 > MAX_RATE_LIMIT_WAIT_MS)) {
        throw new RateLimitError('Remind', asked);
      }
      await this.sleep(parseRetryAfterMs(header, { defaultMs: DEFAULT_RATE_LIMIT_WAIT_MS, capMs: MAX_RATE_LIMIT_WAIT_MS }));
    }
  }

  /** One GraphQL POST: the parsed answer, or the Retry-After of a 429. */
  private async postOnce<T>(
    session: RemindSession,
    query: string,
    variables: Record<string, unknown>,
  ): Promise<{ parsed: GraphQLResponse<T> } | { retryAfter: string | null }> {
    let response: { status: number; ok: boolean; headers: Headers; body: string };
    try {
      // fetchBounded keeps the timer armed through the body read (a body that
      // stalls after the headers is bounded too) and folds in the caller's
      // cancellation, so a cancelled tool call drops its request.
      response = await fetchBounded(
        `${REMIND_ORIGIN}/graphql`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json',
            cookie: session.cookie,
            'x-csrf-token': session.csrfToken,
          },
          body: JSON.stringify({ query, variables }),
        },
        { timeoutMs: GRAPHQL_TIMEOUT_MS, service: 'Remind', fetchImpl: this.fetchImpl },
      );
    } catch (err) {
      if (isTimeoutError(err)) {
        throw new McpToolError(
          `${REMIND_ORIGIN}/graphql did not answer within ${GRAPHQL_TIMEOUT_MS / 1000}s.`,
          { cause: err, hint: 'remind.com is slow or unreachable; retry shortly.' },
        );
      }
      // undici's bare `TypeError('fetch failed')`: name the host, the cause
      // code and a hint keyed to it (DNS, TLS, refused, an egress proxy's
      // refusal). Anything else that never got a response keeps the generic
      // wrap, with the first code on its cause chain.
      const described = describeTransportFailure(err, `${REMIND_ORIGIN}/graphql`, 'Remind');
      if (described) throw described;
      const code = transportCauseCode(err);
      throw new McpToolError(
        `Could not reach ${REMIND_ORIGIN}/graphql${code ? ` (${code})` : ''}.`,
        { cause: err, hint: 'Check network access and that remind.com egress is allowed.' },
      );
    }
    if (response.status === 429) return { retryAfter: response.headers.get('retry-after') };
    const text = response.body;
    // A CDN/WAF refusal page is not Remind's answer: the session was never
    // judged, so it must not read as "signed out" (which sends someone to
    // re-capture a session that is fine). Thrown, not returned as expired, so
    // the session manager keeps the session (chrischall/mcp-host#1015).
    const edge = detectEdgeBlock({ body: text, headers: response.headers, status: response.status });
    if (edge) {
      throw new EdgeBlockedError(response.status, edge.vendor, { service: 'Remind', method: 'POST', path: '/graphql' });
    }
    let parsed: GraphQLResponse<T>;
    try {
      parsed = JSON.parse(text) as GraphQLResponse<T>;
    } catch {
      // A non-JSON 2xx here is an interstitial or an HTML error page.
      throw new McpToolError(
        `Remind returned non-JSON (HTTP ${response.status}) for a GraphQL call.`,
        { hint: 'Usually a signed-out session — reload remind.com in Chrome and retry.' },
      );
    }
    if (!response.ok && !parsed.errors) {
      throw new RemindHttpError(response.status);
    }
    return { parsed };
  }
}
