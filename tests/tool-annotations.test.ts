import { describe, it, expect, beforeAll } from 'vitest';
import { join } from 'node:path';
import { annotationProblems, listBundleTools, type ListedTool } from '@chrischall/mcp-utils/test';

const root = join(import.meta.dirname, '..');

describe('every tool declares truthful annotations', () => {
  let tools: ListedTool[] = [];
  beforeAll(async () => {
    tools = await listBundleTools({ root });
  }, 60_000);

  it('passes the fleet annotation rules (each tool talks to remind.com, so all are open-world)', () => {
    expect(annotationProblems(tools, { requireOpenWorld: true })).toEqual([]);
  });

  it('holds the destructive set at its measured size', () => {
    // Only remind_send_message, which reaches real people and cannot be unsent.
    const destructive = tools
      .filter((t) => t.annotations?.readOnlyHint === false && t.annotations?.destructiveHint === true)
      .map((t) => t.name);
    expect(destructive).toEqual(['remind_send_message']);
  });
});
