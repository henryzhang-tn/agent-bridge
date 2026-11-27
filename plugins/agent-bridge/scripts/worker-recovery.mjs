// Classify only structured runtime evidence. A bare HTTP 429, token counter or
// free-form assistant text is not proof that a subscription quota is exhausted.
export function classifyFailure(value = {}) {
  const error = value.error && typeof value.error === 'object' ? value.error : value;
  const info = error.codexErrorInfo;
  const raw = (typeof info === 'string' ? info : Object.keys(info || {})[0]) ||
    error.code || (typeof value.error === 'string' ? value.error : '') ||
    (!['result', 'error', 'assistant'].includes(error.type) ? error.type : '') || '';
  const code = String(raw).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 100);
  const key = code.replace(/[-_]/g, '').toLowerCase();
  let kind = 'unknown', retryable = false;
  if (['insufficientquota', 'quotaexceeded', 'quotaexhausted', 'usagelimitexceeded', 'creditbalanceexhausted', 'quota', 'accountquota'].includes(key)) kind = 'quota_exhausted';
  else if (['ratelimit', 'ratelimiterror', 'ratelimitexceeded', 'ratelimited', 'overloadederror', '429'].includes(key)) { kind = 'rate_limited'; retryable = true; }
  else if (['authenticationfailed', 'authenticationerror', 'nativeauthenticationunavailable', 'unauthorized', 'invalidapikey', 'nativeaccountbridgerequired', '401', 'auth', 'accountsigninrequired', 'accounttokeninvalid', 'missingcredential', 'invalidcredential'].includes(key)) kind = 'authentication';
  else if (['controlrpctimeout', 'codexconfigurationrpctimeout', 'codexconfigurationbudgetexhausted', 'configurationrpctimeout', 'rpctimeout', 'etimedout', 'timeout'].includes(key)) { kind = 'timeout'; retryable = true; }
  else if (['runtimestartupfailed', 'enoent', 'eacces', 'emptymodelcatalog'].includes(key)) kind = 'startup';
  const resetAt = error.reset_at || error.resetsAt;
  return { kind, code: code || null, retryable: error.retryable === false ? false : retryable,
    ...(typeof error.stage === 'string' && /^[a-zA-Z0-9_/-]{1,80}$/.test(error.stage) ? { stage: error.stage } : {}),
    ...(kind === 'quota_exhausted' && (typeof resetAt === 'number' || (typeof resetAt === 'string' && !Number.isNaN(Date.parse(resetAt)))) ? { reset_at: resetAt } : {}) };
}

export function recoveryPlan(state, host) {
  const failure = state.failure || { kind: 'unknown', code: null, retryable: false };
  const codexNative = state.worker === 'codex' && state.destination?.authMode === 'chatgpt' &&
    state.destination?.provider === 'openai' && state.destination?.endpoint === 'https://chatgpt.com/backend-api/codex' && host === 'codex';
  return {
    job: state.job, failure, automaticReplay: false,
    quota: { remaining: null, source: 'not_inferred_from_token_usage' },
    reset: {
      supported: failure.kind === 'quota_exhausted' && codexNative,
      mechanism: codexNative ? 'host_official_tool' : 'unavailable',
      confirmationRequiredPerUse: true,
      ...(codexNative ? { inspectTool: 'mcp__codex_app.get_usage_limits', resetTool: 'mcp__codex_app.consume_usage_reset',
        requirements: ['Verify the tool and worker use the same signed-in account.',
          'Read fresh usage and show reset availability to the user; each redemption requires explicit confirmation.',
          'Reuse one idempotency key if the reset outcome is uncertain.',
          'After reset/alreadyRedeemed, verify fresh remaining quota before recording and continuing the original task.'] } : {}),
    },
    nextAction: failure.kind === 'quota_exhausted'
      ? (codexNative ? 'Ask for one reset using the official host tools, verify it, then continue the original task with its checkpoint and unchanged goal history.'
        : 'No supported active-reset interface is registered. Report the provider reset time if known; wait or obtain explicit authorization to switch worker.')
      : failure.kind === 'rate_limited' ? 'Respect provider backoff; do not consume a subscription reset.'
        : failure.kind === 'authentication' ? 'Repair the selected native login or explicit API configuration; do not silently change billing routes.'
          : 'Inspect the failing stage. Retry only a bounded, proven-safe control operation; preserve request IDs after uncertain dispatch.',
  };
}
