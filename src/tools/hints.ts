import { mintMeta } from '@chrischall/mcp-utils/mint';

/**
 * `_meta.mint` context-group hints for every Remind tool: all of them are in
 * the `school` domain. Remind has no listable subjects (the session is one
 * account), so no hint here names a `subject`.
 */
export const schoolMeta = mintMeta('school');
