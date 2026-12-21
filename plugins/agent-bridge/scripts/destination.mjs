import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { configuredClaude, claudeAuthentication } from './claude-config.mjs';
import { entryFor } from './workers.mjs';
import { readCodexConfiguration, routingFromConfig } from './codex-config.mjs';
import { configuredDeepSeek } from './deepseek-config.mjs';
import { antigravityCatalog, antigravityError, validateAntigravityModel } from './antigravity-runtime.mjs';

export const HOSTS = ['codex', 'claude', 'zcode', 'hermes', 'antigravity', 'deepseek', 'generic'];
export function hostName() {
  const host = process.env.AGENT_BRIDGE_HOST || 'generic';
  if (!HOSTS.includes(host)) throw new Error('Unsupported AGENT_BRIDGE_HOST');
  return host;
}

export function endpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('Inference destination is unavailable; inspect the worker configuration locally.'); }
  if (url.username || url.password || url.search || url.hash) throw new Error('Credential-bearing inference URLs are unsupported');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error('Remote inference requires HTTPS');
  return url.href.replace(/\/$/, '');
}

export function configuredAntigravity(env = process.env) {
  const apiKey = env.GEMINI_API_KEY?.trim();
  const mode = env.ANTIGRAVITY_AUTH_MODE || (apiKey || env.GOOGLE_GEMINI_BASE_URL ? 'api-key' : 'google-account');
  if (mode === 'google-account') return { provider: 'google-account', authMode: mode };
  if (mode !== 'api-key') throw antigravityError('AntigravityAuthModeInvalid', 'configuration');
  if (!apiKey) throw antigravityError('AntigravityApiKeyMissing', 'configuration');
  let base;
  try { base = endpoint(env.GOOGLE_GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com'); }
  catch { throw antigravityError('AntigravityApiEndpointInvalid', 'configuration'); }
  return { provider: 'gemini', endpoint: base, authMode: mode, apiKey };
}

export function zcodeDestination(provider, env) {
  const files = [...new Set([env.ZCODE_BUILTIN_PROVIDER_BUNDLED_CONFIG_FILE, env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE,
    env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE || path.join(os.homedir(), '.zcode/v2/provider_config.json')].filter(Boolean))];
  const templates = new Map(), providers = new Map();
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    let config;
    try { config = JSON.parse(fs.readFileSync(file, 'utf8')).config; } catch { throw new Error('Invalid local Z Code provider configuration; inspect it locally.'); }
    // Unknown per-model routing cannot be safely represented as one destination.
    for (const rules of Object.values(config?.modelConfigRules || {})) {
      if (Array.isArray(rules) && rules.some(r => r.config?.api || r.config?.baseUrl || r.config?.endpoint)) throw new Error('Z Code has per-model routing overrides; destination preflight is unsupported for this configuration.');
    }
    for (const r of config?.providerConfigRules?.templateRules || []) templates.set(r.templateId, { ...templates.get(r.templateId), ...r });
    for (const r of config?.providerConfigRules?.providerRules || []) {
      const previous = providers.get(r.providerId);
      providers.set(r.providerId, { ...previous, ...r, config: { ...previous?.config, ...r.config,
        api: { ...previous?.config?.api, ...r.config?.api } } });
    }
  }
  const selected = providers.get(provider);
  const base = selected?.config?.api?.baseUrl || templates.get(selected?.templateId)?.config?.api?.baseUrl;
  if (!base) throw new Error('Cannot resolve the selected Z Code provider destination from local configuration.');
  return { provider, endpoint: endpoint(base) };
}

export async function codexDestination(provider, env = process.env, project = process.cwd()) {
  const { config, account } = await readCodexConfiguration(project, env);
  const route = routingFromConfig(config, account, env, provider);
  return { provider: route.provider, endpoint: endpoint(route.base), authMode: route.authMode };
}

export async function destinationFor(worker, provider, env = process.env, project = process.cwd(), selection) {
  let result;
  if (worker === 'claude') {
    let config;
    try { config = configuredClaude(env); } catch { throw new Error('Claude inference configuration is unavailable or invalid; inspect the local worker settings.'); }
    await claudeAuthentication(config);
    result = { provider: config.provider, endpoint: endpoint(config.base), authMode: config.authMode };
  } else if (worker === 'codex') {
    result = await codexDestination(provider, env, project);
  } else if (worker === 'deepseek') {
    const config = await configuredDeepSeek(env, project);
    result = { provider: config.provider, endpoint: endpoint(config.base) };
  } else if (worker === 'antigravity') {
    const config = configuredAntigravity(env);
    if (config.provider !== provider) throw antigravityError('AntigravityDestinationChanged', 'prepare');
    if (config.authMode === 'google-account') {
      const catalog = await antigravityCatalog(entryFor(worker), config);
      if (selection) validateAntigravityModel(catalog, selection, 'prepare');
      result = catalog.destination;
    } else {
      result = { provider, endpoint: config.endpoint, authMode: config.authMode };
    }
  } else if (worker === 'hermes') {
    const adapter = new URL('./hermes-adapter.py', import.meta.url);
    let stdout;
    try { ({ stdout } = await promisify(execFile)(entryFor(worker), [fileURLToPath(adapter), '--destination'], { env, timeout: 10000, maxBuffer: 16384 })); }
    catch { throw new Error('Hermes inference configuration is unavailable or unsupported; inspect the local worker settings.'); }
    const config = JSON.parse(stdout);
    result = { provider: config.provider, endpoint: endpoint(config.endpoint) };
  } else result = zcodeDestination(provider, env);
  if (result.provider !== provider) throw new Error('Selected provider differs from the configured worker destination; refresh discovery.');
  return result;
}
