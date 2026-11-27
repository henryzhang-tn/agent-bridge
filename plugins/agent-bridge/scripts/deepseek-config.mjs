import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { entryFor } from './workers.mjs';

const exec = promisify(execFile);
const desktopResources = '/Applications/DeepSeek Harness.app/Contents/Resources';
const scalar = (value, label) => {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) throw new Error('Invalid DeepSeek ' + label);
  return value;
};
function homeFor(env, project = process.cwd()) {
  const configured = [env.DEEPSEEK_WORKER_HOME, env.DSH_HOME].find(value => typeof value === 'string' && value.trim());
  const home = configured || path.join(os.homedir(), '.dsh');
  const expanded = home === '~' ? os.homedir() : /^~[\\/]/.test(home) ? path.join(os.homedir(), home.slice(2)) : home;
  return path.resolve(project, expanded);
}
function profileFor(env) {
  const profile = env.DEEPSEEK_WORKER_PROFILE || 'desktop';
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(profile)) throw new Error('Invalid DeepSeek worker profile');
  return profile;
}
export function deepseekConfigFiles(env = process.env, project = process.cwd()) {
  const home = homeFor(env, project), profile = path.join(home, 'profiles', profileFor(env));
  return [...new Set([env.DEEPSEEK_WORKER_CONFIG, path.join(home, 'cordis.patch.yml'),
    path.join(profile, 'package.json'), path.join(profile, 'cordis.yml'), path.join(profile, 'cordis.patch.yml'),
    path.join(home, '.credentials.yaml'), path.join(home, '.env'), path.join(project, '.env')].filter(Boolean))];
}
function routeURL(value) {
  const url = new URL(scalar(value, 'inference endpoint'));
  if (url.username || url.password || url.search || url.hash ||
      !(url.protocol === 'https:' || url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
    throw new Error('Unsupported DeepSeek inference endpoint');
  }
  return url.href.replace(/\/$/, '');
}
function normalize(raw, { home, source }) {
  const provider = scalar(raw.provider, 'provider');
  if (!['deepseek-account', 'deepseek-official'].includes(provider)) throw new Error('Unsupported DeepSeek provider; configure the selected official Harness route explicitly.');
  const base = routeURL(raw.base ?? raw.baseURL);
  const model = scalar(raw.model, 'model');
  if (raw.maxTokens !== undefined && (!Number.isSafeInteger(raw.maxTokens) || raw.maxTokens <= 0)) throw new Error('Invalid DeepSeek output token limit');
  if (raw.thinking !== undefined && !['enabled', 'disabled'].includes(raw.thinking)) throw new Error('Invalid DeepSeek thinking setting');
  if (raw.reasoningEffort !== undefined && !['off', 'low', 'high', 'max'].includes(raw.reasoningEffort)) throw new Error('Invalid DeepSeek default reasoning effort');
  if (raw.thinking === 'disabled' && raw.reasoningEffort !== undefined && raw.reasoningEffort !== 'off') throw new Error('DeepSeek disabled thinking only supports off effort');
  if (!Array.isArray(raw.models) || !raw.models.length || raw.models.length > 200) throw new Error('DeepSeek model catalog is unavailable; configure explicit model metadata.');
  const models = raw.models.map(value => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['id', 'reasoningLevels'].includes(key))) throw new Error('DeepSeek model metadata accepts id and reasoningLevels only');
    const id = scalar(value.id, 'model id');
    const levels = value.reasoningLevels;
    if (!Array.isArray(levels) || !levels.length || levels.some(x => !['provider-default', 'off', 'low', 'high', 'max'].includes(x))) throw new Error('Unsupported DeepSeek reasoning catalog');
    if (raw.thinking === 'disabled' && levels.some(x => !['provider-default', 'off'].includes(x))) throw new Error('Disabled thinking cannot advertise reasoning efforts');
    return { id, reasoningLevels: [...new Set(['provider-default', ...levels])] };
  });
  if (new Set(models.map(x => x.id)).size !== models.length) throw new Error('Duplicate DeepSeek model metadata');
  if (!models.some(x => x.id === model)) throw new Error('Configured DeepSeek default model is absent from its catalog');
  const credentialPath = raw.credentialPath || path.join(home, '.credentials.yaml');
  if (typeof credentialPath !== 'string' || !path.isAbsolute(credentialPath)) throw new Error('DeepSeek credential path must be absolute');
  const apiKeyEnv = raw.apiKeyEnv || 'DEEPSEEK_API_KEY';
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) throw new Error('Invalid DeepSeek API key reference');
  const platformOrigin = new URL(raw.platformOrigin || 'https://platform.deepseek.com');
  const inferenceOrigin = new URL(raw.inferenceOrigin || 'https://api.deepseek.com');
  for (const origin of [platformOrigin, inferenceOrigin]) {
    routeURL(origin.href);
    if (origin.pathname !== '/') throw new Error('DeepSeek account origin must have no path');
  }
  if (provider === 'deepseek-account' && new URL(base).origin !== inferenceOrigin.origin) throw new Error('DeepSeek account inference endpoint does not match its configured origin');
  return { provider, base, model, models, credentialPath, apiKeyEnv,
    platformOrigin: platformOrigin.origin, inferenceOrigin: inferenceOrigin.origin,
    authMode: provider === 'deepseek-account' ? 'native-account' : 'api-key',
    reasoningEffort: raw.reasoningEffort || null, source,
    credentialAvailable: fs.existsSync(credentialPath),
    ...(raw.maxTokens === undefined ? {} : { maxTokens: raw.maxTokens }),
    ...(raw.thinking === undefined ? {} : { thinking: raw.thinking }),
  };
}
// Explicit JSON contains route metadata and credential references only. Native
// secrets stay in the Harness credential service and never enter Bridge state.
export async function configuredDeepSeek(env = process.env, project = process.cwd()) {
  const home = homeFor(env, project);
  if (env.DEEPSEEK_WORKER_CONFIG) {
    if (!path.isAbsolute(env.DEEPSEEK_WORKER_CONFIG)) throw new Error('DEEPSEEK_WORKER_CONFIG requires an absolute JSON file path');
    let raw;
    try { raw = JSON.parse(fs.readFileSync(env.DEEPSEEK_WORKER_CONFIG, 'utf8')); }
    catch { throw new Error('DeepSeek worker JSON configuration is unavailable or invalid'); }
    const allowed = new Set(['provider', 'base', 'baseURL', 'model', 'models', 'credentialPath', 'apiKeyEnv', 'platformOrigin', 'inferenceOrigin', 'reasoningEffort', 'maxTokens', 'thinking']);
    if (!raw || Array.isArray(raw) || Object.keys(raw).some(key => !allowed.has(key))) throw new Error('DeepSeek JSON accepts route metadata and credential references only; never inline credentials.');
    return normalize(raw, { home, source: 'explicit-json' });
  }
  const entry = env.DEEPSEEK_WORKER_ENTRY || entryFor('deepseek');
  let resolved;
  try { resolved = fs.realpathSync(entry); } catch { throw new Error('DeepSeek Harness CLI is not installed'); }
  const desktop = resolved === path.join(desktopResources, 'runtime/cli/bin/dsh');
  const command = desktop ? path.resolve(desktopResources, '../MacOS/DeepSeek Harness') : process.execPath;
  const anchor = desktop ? path.join(desktopResources, 'app.asar/dsh/package.json') : resolved;
  const probe = fileURLToPath(new URL('./deepseek-probe.mjs', import.meta.url));
  let stdout;
  try {
    ({ stdout } = await exec(command, [...(desktop ? ['--expose-internals'] : []), probe,
      JSON.stringify({ anchor, home, profile: profileFor(env), project: path.resolve(project) })], {
      env: { ...env, ...(desktop ? { ELECTRON_RUN_AS_NODE: '1' } : {}) },
      cwd: project,
      timeout: 10000, maxBuffer: 128 * 1024,
    }));
  } catch { throw new Error('Cannot safely resolve DeepSeek native configuration; inspect the local profile or provide DEEPSEEK_WORKER_CONFIG route metadata.'); }
  let raw;
  try { raw = JSON.parse(stdout); } catch { throw new Error('DeepSeek configuration probe returned an invalid result'); }
  return normalize(raw, { home, source: 'native-profile' });
}
