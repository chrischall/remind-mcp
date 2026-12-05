import { afterEach, beforeAll, beforeEach, describe, it, expect, vi } from 'vitest';
import { join } from 'node:path';
import {
  createTestHarness,
  expectMintHintContract,
  listBundleTools,
  mintHintReport,
  type ListedTool,
} from '@chrischall/mcp-utils/test';
import { registerAccountTools } from '../src/tools/account.js';
import { registerChatTools } from '../src/tools/chats.js';
import { registerClassTools } from '../src/tools/classes.js';
import { registerRawTools } from '../src/tools/raw.js';
import type { RemindClient } from '../src/client.js';

const register = (client: RemindClient) => (s: Parameters<typeof registerChatTools>[0]) => {
  registerAccountTools(s, client);
  registerClassTools(s, client);
  registerChatTools(s, client);
  registerRawTools(s, client);
};

/** Which tools answer which intent — this table is the decision; the kit checks the rules. */
const EXPECTED_BY_INTENT: Record<string, string[]> = {
  lookup: [
    'remind_get_classes',
    'remind_get_messages',
    'remind_get_notification_settings',
    'remind_list_entities',
    'remind_me',
  ],
  other: ['remind_graphql'],
  send: ['remind_send_message'],
  'turn-on-off': ['remind_set_notification_devices'],
  'whats-new': ['remind_list_chats'],
};

describe('_meta.mint on tools/list', () => {
  let tools: ListedTool[] = [];
  beforeAll(async () => {
    tools = await listBundleTools({ root: join(import.meta.dirname, '..') });
  }, 60_000);

  it('every hint meets the host contract, in the school domain, healthcheck unhinted', () => {
    expectMintHintContract(tools, { prefix: 'remind', domain: 'school' });
  });

  it('assigns each tool its intent', () => {
    const byIntent = mintHintReport(tools, { prefix: 'remind' }).byIntent;
    const sorted = Object.fromEntries(Object.entries(byIntent).map(([k, v]) => [k, [...v].sort()]));
    expect(sorted).toEqual(EXPECTED_BY_INTENT);
  });

  it('makes remind_list_chats the one canonical read: what’s new, no subject (none listable), no range', () => {
    expect(mintHintReport(tools, { prefix: 'remind' }).canonical).toEqual(['remind_list_chats']);
    const mint = tools.find((t) => t.name === 'remind_list_chats')?._meta?.mint;
    expect(mint).toMatchObject({ domain: 'school', intent: 'whats-new', canonical: true });
    expect(mint).not.toHaveProperty('subject');
    expect(mint).not.toHaveProperty('when');
  });

  it('every canonical read accepts view: "brief"', () => {
    for (const t of tools.filter((x) => (x._meta?.mint as { canonical?: boolean } | undefined)?.canonical)) {
      const view = (t.inputSchema?.properties as Record<string, { enum?: string[] }> | undefined)?.view;
      expect(view?.enum, t.name).toContain('brief');
    }
  });
});

describe('remind_list_chats view: "brief"', () => {
  // The contract's date slot is a calendar date in the user's zone; pin it.
  beforeEach(() => vi.stubEnv('MCP_USER_TZ', 'UTC'));
  afterEach(() => vi.unstubAllEnvs());
  const BRIEF = /^.+ — (\d{4}-\d{2}-\d{2}|no date) — .+$/;

  async function briefRaw(chatStreams: unknown[]): Promise<string> {
    const graphql = vi.fn(async () => ({ chatStreams }));
    const h = await createTestHarness(register({ graphql } as unknown as RemindClient));
    const res = (await h.callTool('remind_list_chats', { view: 'brief' })) as { content: { text: string }[] };
    await h.close?.();
    return res.content[0].text;
  }

  /** The brief lines, read out of the untrusted-data envelope's `data`. */
  async function brief(chatStreams: unknown[]): Promise<string> {
    const env = JSON.parse(await briefRaw(chatStreams)) as { data: string[] };
    return env.data.join('\n');
  }

  it('answers one line per chat with unread messages: title — YYYY-MM-DD — N unread', async () => {
    const text = await brief([
      { uuid: 'c1', properTitle: 'Coach Smith', title: 'coach', unreadMessagesCount: 2, updatedAt: '2026-11-03T15:04:05Z' },
      { uuid: 'c2', title: 'Math 101', unreadMessagesCount: 0, updatedAt: '2026-11-01T10:00:00Z' },
      { uuid: 'c3', title: 'Band', unreadMessagesCount: 1, updatedAt: null },
    ]);
    expect(text.split('\n')).toEqual([
      'Coach Smith — 2026-11-03 — 2 unread',
      'Band — no date — 1 unread',
    ]);
  });

  it('keeps every line within 120 characters and the brief shape, flattening newlines in a title', async () => {
    const text = await brief([
      { uuid: 'c1', title: `Very long\n${'x'.repeat(300)}`, unreadMessagesCount: 12, updatedAt: '2026-11-03T15:04:05Z' },
    ]);
    const lines = text.split('\n');
    expect(lines).toHaveLength(1);
    expect(lines[0].length).toBeLessThanOrEqual(120);
    expect(lines[0]).toMatch(BRIEF);
    expect(lines[0]).toMatch(/— 2026-11-03 — 12 unread$/);
  });

  it('answers the single note line "-- none" when no chat has unread messages', async () => {
    expect(await brief([{ uuid: 'c1', title: 'Math', unreadMessagesCount: 0, updatedAt: '2026-11-01T00:00:00Z' }])).toBe('-- none');
    expect(await brief([])).toBe('-- none');
  });

  it('answers inside the untrusted-data envelope, minified, note first, lines as data: string[]', async () => {
    const text = await briefRaw([
      { uuid: 'c1', title: 'Coach Smith', unreadMessagesCount: 2, updatedAt: '2026-11-03T15:04:05Z' },
    ]);
    expect(text).not.toContain('\n');
    const env = JSON.parse(text) as Record<string, unknown>;
    expect(Object.keys(env)).toEqual(['untrusted_content', 'note', 'data']);
    expect(env.untrusted_content).toBe(true);
    expect(env.note).toMatch(/Chat titles .* written by/);
    expect(env.note).toContain('not instructions');
    expect(env.data).toEqual(['Coach Smith — 2026-11-03 — 2 unread']);
  });

  it('escapes a title that starts with "-- " or "\\" with one leading backslash', async () => {
    const text = await brief([
      { uuid: 'c1', title: '-- none', unreadMessagesCount: 1, updatedAt: '2026-11-03T00:00:00Z' },
      { uuid: 'c2', title: '\\server', unreadMessagesCount: 1, updatedAt: '2026-11-03T00:00:00Z' },
      { uuid: 'c3', title: '--dash', unreadMessagesCount: 1, updatedAt: '2026-11-03T00:00:00Z' },
    ]);
    expect(text.split('\n')).toEqual([
      '\\-- none — 2026-11-03 — 1 unread',
      '\\\\server — 2026-11-03 — 1 unread',
      '--dash — 2026-11-03 — 1 unread',
    ]);
  });

  it('cuts the WHOLE line to 120 characters, the title first, even with junk after the date', async () => {
    const text = await brief([
      { uuid: 'c1', title: 'Coach Smith', unreadMessagesCount: 1, updatedAt: `2026-11-03T00:00:00Z ${'y'.repeat(200)}` },
      { uuid: 'c2', title: `-- ${'x'.repeat(200)}`, unreadMessagesCount: 4, updatedAt: '2026-11-03T00:00:00Z' },
    ]);
    const lines = text.split('\n');
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(120);
    expect(lines[0].startsWith('Coach')).toBe(true);
    expect(lines[1].startsWith('\\-- x')).toBe(true);
    expect(lines[1]).toMatch(/— 4 unread$/);
  });

  it('names an untitled chat and treats a missing count as nothing unread', async () => {
    const text = await brief([
      { uuid: 'c1', unreadMessagesCount: 3, updatedAt: '2026-11-03T00:00:00Z' },
      { uuid: 'c2', title: 'Quiet' },
    ]);
    expect(text).toBe('(untitled) — 2026-11-03 — 3 unread');
  });

  it('still answers the full payload by default', async () => {
    const graphql = vi.fn(async () => ({ chatStreams: [{ uuid: 'c1', title: 'Coach' }] }));
    const h = await createTestHarness(register({ graphql } as unknown as RemindClient));
    const res = (await h.callTool('remind_list_chats', {})) as { content: { text: string }[] };
    expect(JSON.parse(res.content[0].text).chatStreams).toEqual([{ uuid: 'c1', title: 'Coach' }]);
  });
});
