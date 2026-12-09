const NESTED = /^(CLAUDECODE$|CLAUDE_CODE_(SESSION_ID|CHILD_SESSION|SESSION_ATTENDED|MESSAGING_|ENTRYPOINT|CHILD_NOTES_DIR|EXECPATH))/;

/** Environment for harness child processes, without the variables that mark a nested Claude Code session. */
export function childEnv(base: Record<string, string | undefined> = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !NESTED.test(k)) out[k] = v;
  return out;
}
