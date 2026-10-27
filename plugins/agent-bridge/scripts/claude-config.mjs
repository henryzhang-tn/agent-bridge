import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { entryFor } from './workers.mjs';
const authenticationError = message => Object.assign(new Error(message), {
  failure: { kind: 'authentication', code: 'native_authentication_unavailable', stage: 'auth/status', retryable: false },
});

// Read configuration, never OAuth credentials. Explicit API configuration wins
// in auto mode; switching billing routes requires an explicit configuration change.
export function configuredClaude(env = process.env) {
  const profile = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  const settingsPath = env.CLAUDE_WORKER_SETTINGS || path.join(profile, 'settings.json');
  const settings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : {};
  if (env.CLAUDE_WORKER_SETTINGS && !fs.existsSync(settingsPath)) throw new Error('Configured Claude worker settings file is missing');
  const configured = env.CLAUDE_WORKER_SETTINGS ? (settings.env || {})
    : { ...(settings.env || {}), ...Object.fromEntries(Object.entries(env).filter(([k]) => /^ANTHROPIC_/.test(k))) };
  const mode = env.CLAUDE_WORKER_AUTH_MODE || 'auto';
  if (!['auto', 'native', 'api'].includes(mode)) throw new Error('CLAUDE_WORKER_AUTH_MODE must be auto, native or api');
  const secret = configured.ANTHROPIC_AUTH_TOKEN || configured.ANTHROPIC_API_KEY;
  const explicitAPI = !!(secret || configured.ANTHROPIC_BASE_URL || settings.apiKeyHelper);
  if (mode === 'api' || (mode === 'auto' && explicitAPI)) {
    if (!secret) throw new Error('Explicit Claude API configuration has no supported credential; native login is not an automatic fallback');
    const url = new URL(configured.ANTHROPIC_BASE_URL || 'https://api.anthropic.com');
    if (url.username || url.password || url.search || url.hash) throw new Error('Unsupported credential-bearing inference URL');
    if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('Remote inference requires HTTPS');
    const provider = ['open.bigmodel.cn', 'api.z.ai'].includes(url.hostname) ? 'zhipu' : url.hostname;
    const configuredModels = [...new Set(Object.entries(configured).filter(([k]) => /(?:_MODEL|_MODEL_OPTION)$/.test(k)).map(([, v]) => v).filter(v => typeof v === 'string' && v.trim()))];
    return { base: url.href.replace(/\/$/, ''), secret, provider, configuredModels, authMode: 'api', profile };
  }
  return { base: 'https://api.anthropic.com', provider: 'anthropic', secret: null,
    authMode: 'native', profile, profileExplicit: !!env.CLAUDE_CONFIG_DIR, configuredModels: ['sonnet', 'opus'] };
}

export function nativeClaudeEnv(config, source = process.env) {
  // Claude's keychain service and global config paths change when this variable
  // is present, even if its value is the default directory. Preserve absence.
  const legacyGlobal = path.join(config.profile, '.config.json');
  const globalFile = fs.existsSync(legacyGlobal) ? legacyGlobal
    : config.profileExplicit ? path.join(config.profile, '.claude.json') : path.join(os.homedir(), '.claude.json');
  if (fs.existsSync(globalFile)) {
    const global = JSON.parse(fs.readFileSync(globalFile, 'utf8'));
    if (Object.entries(global.env || {}).some(([key, value]) =>
      /^(ANTHROPIC_|CLAUDE_CODE_USE_BEDROCK$|CLAUDE_CODE_USE_VERTEX$|CLAUDE_CODE_USE_FOUNDRY$|CLAUDE_CODE_OAUTH_TOKEN)/.test(key) && value)) {
      throw authenticationError('Native Claude profile contains global authentication or routing overrides; resolve them before using subscription mode. No API fallback was attempted.');
    }
  }
  const env = { ...source };
  for (const key of Object.keys(env)) {
    if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|MAX_THINKING_TOKENS$)/.test(key)) delete env[key];
  }
  return { ...env, ...(config.profileExplicit ? { CLAUDE_CONFIG_DIR: config.profile } : {}), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', NO_COLOR: '1' };
}

export async function claudeAuthentication(config) {
  if (config.authMode === 'api') return { source: 'explicit_api_config', status: 'configured', subscription: false, verifiedInference: false };
  const entry = entryFor('claude'), script = /\.(?:m?js|cjs)$/.test(entry);
  let output;
  try {
    const result = await promisify(execFile)(script ? process.execPath : entry,
      [...(script ? [entry] : []), '--setting-sources', '', 'auth', 'status', '--json'],
      { env: nativeClaudeEnv(config), timeout: 10000, maxBuffer: 65536 });
    output = JSON.parse(result.stdout);
  } catch {
    throw authenticationError('Claude native authentication is unavailable; run claude auth login in the selected native profile. No API fallback was attempted.');
  }
  // Whitelist public metadata; never persist emails, account IDs or tokens.
  if (output.loggedIn !== true || output.authMethod !== 'claude.ai') {
    throw authenticationError('Claude native subscription login was not confirmed by auth status; run claude auth login. No API fallback was attempted.');
  }
  return { source: 'native_cli', status: 'logged_in', subscription: true,
    subscriptionType: typeof output.subscriptionType === 'string' ? output.subscriptionType : null, verifiedInference: false };
}
