export function resolveCallerIdentity({ as, owner, env = process.env } = {}) {
  let caller = as;
  if (!caller) {
    // Local-hub gives each agy task a durable ID.  It must take precedence
    // because an agy subprocess may otherwise inherit a launcher identity.
    if (env.LOCAL_HUB_AGY_ID) caller = "agy";
    else if (env.CLAUDE_CODE_SESSION_ID) caller = "claude";
    else if (env.CODEX_THREAD_ID) caller = "codex";
  }

  let resolvedOwner = owner;
  if (!resolvedOwner) {
    if (caller === "agy" && env.LOCAL_HUB_AGY_ID) resolvedOwner = `other:agy-${env.LOCAL_HUB_AGY_ID}`;
    else if (caller === "claude" && env.CLAUDE_CODE_SESSION_ID) resolvedOwner = `claude:${env.CLAUDE_CODE_SESSION_ID}`;
    else if (caller === "codex" && env.CODEX_THREAD_ID) resolvedOwner = `codex:${env.CODEX_THREAD_ID}`;
  }
  return { caller, owner: resolvedOwner };
}
