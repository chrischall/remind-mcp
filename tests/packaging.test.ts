import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkPackaging, checkReleaseFiles } from '@chrischall/mcp-utils/test';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

describe('packaging', () => {
  it('passes the fleet packaging checks (manifest schema, server.json, tarball files, versions)', () => {
    // mint.yaml in `files`: an npm-sourced mcp-host registration reads the
    // TARBALL, and a missing mint.yaml yields a silently blank register wizard.
    expect(checkPackaging({ root, requireFiles: ['mint.yaml'] })).toEqual([]);
  });

  it('release-please rewrites every version-bearing file', () => {
    expect(checkReleaseFiles({ root })).toEqual([]);
  });

  it('declares the repository url npm --provenance validates against', () => {
    expect(pkg.repository?.url).toBe('git+https://github.com/chrischall/remind-mcp.git');
  });
});

describe('runtime dependencies', () => {
  // Every runtime dependency ships to each npx user. dotenv was never imported
  // and graphql-js was only a parser for a guard mcp-utils already provides
  // (isReadOnlyGraphqlDocument), so neither belongs here.
  it('carries no dependency the server does not use', () => {
    const deps = Object.keys(pkg.dependencies ?? {});
    expect(deps).not.toContain('dotenv');
    expect(deps).not.toContain('graphql');
  });
});
