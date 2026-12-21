import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const sandbox = '/usr/bin/sandbox-exec';
const modelId = /^(?:gemini-[0-9]|claude-(?:opus|sonnet|haiku)-[0-9])[a-z0-9.-]{0,110}$/;
const nativeLogRoute = /(?<![a-z0-9.-])((?:daily-)?cloudcode-pa\.googleapis\.com)\/v\d+internal:(fetchAvailableModels|(?:stream)?[gG]enerateContent)\b/g;
const otherGoogleRoute = /\b(?:[a-z0-9-]+\.)*(?:businessaicode|aiplatform|generativelanguage)(?:\.[a-z0-9-]+)*\.googleapis\.com\/[^\s"]+/i;
const knownDiagnostics = {
  AntigravityAuthModeInvalid: ['configuration', 'Set ANTIGRAVITY_AUTH_MODE to google-account or api-key.'],
  AntigravityApiKeyMissing: ['authentication', 'Provide GEMINI_API_KEY in the Bridge host environment for isolated Gemini API mode. For your existing Antigravity login, select google-account mode.'],
  AntigravityApiEndpointInvalid: ['configuration', 'Set GOOGLE_GEMINI_BASE_URL to a valid HTTPS endpoint without credentials, or omit it for Google Gemini API.'],
  AntigravitySignInRequired: ['authentication', 'Open agy in a normal terminal and sign in with the intended Google account, then refresh list_models.'],
  AntigravityIsolationUnavailable: ['startup', 'Google account mode requires the macOS process sandbox. Run this Bridge from a host that permits it and retry discovery.'],
  AntigravityRouteUnverified: ['configuration', 'agy did not confirm a single supported Google account endpoint. Check the native CLI and its login locally; Bridge will not switch providers.'],
  AntigravityRuntimeUnavailable: ['startup', 'Install the official agy CLI or point ANTIGRAVITY_WORKER_ENTRY to its executable.'],
  AntigravityCatalogFailed: ['startup', 'agy could not list models. Check agy --version and retry agy models in a normal terminal.'],
  AntigravityCatalogUnsupported: ['startup', 'agy returned an unsupported model catalog. Check agy --version and update the official CLI if needed.'],
  AntigravityProbeTimeout: ['timeout', 'agy model discovery timed out. Verify the CLI can reach Google and refresh list_models.'],
  AntigravityTextOnly: ['configuration', 'Google account mode requires plan and an empty read_scope. Put the authorized review text in the task.'],
  AntigravityModelUnavailable: ['configuration', 'Refresh list_models and use a returned model ID and its associated effort.'],
  AntigravityDestinationChanged: ['configuration', 'The Antigravity inference destination changed. Prepare again and verify authorization.'],
  AntigravityRunFailed: ['unknown', 'agy did not return a complete response. Check the local CLI and retry with a new request only if authorized.'],
};

export function antigravityError(code, stage) {
  const [kind, message] = knownDiagnostics[code];
  const failure = { kind, code, stage, retryable: kind === 'timeout', nextAction: message };
  return Object.assign(new Error(message), { failure });
}

export function antigravityDiagnostic(output, stage, fallback) {
  if (/sandbox-exec:|sandbox_apply:|sandbox_init/i.test(output)) return antigravityError('AntigravityIsolationUnavailable', stage);
  if (/\b(?:not (?:logged|signed) in|sign(?:ed)? in (?:with|to|first|required)|no (?:saved|valid|active) (?:auth|login|session|account)|authentication required|invalid_grant|login required)\b/i.test(output)) {
    return antigravityError('AntigravitySignInRequired', stage);
  }
  return antigravityError(fallback, stage);
}

function nativeProfile(home, workspace) {
  const globalCustomizations = ['config.json', 'rules', 'skills', 'agents', 'plugins', 'plugins.json',
    'hooks.json', 'mcp_config.json', 'AGENTS.md', 'GEMINI.md', 'workflows'];
  const customizationPaths = [...globalCustomizations.map(name => path.join('.gemini/config', name)),
    '.gemini/AGENTS.md', '.gemini/GEMINI.md',
    '.gemini/agents', '.gemini/skills', '.gemini/antigravity-cli/settings.json',
    '.gemini/antigravity-cli/skills', '.gemini/antigravity-cli/hooks.json',
    '.gemini/antigravity-cli/mcp_config.json', '.gemini/antigravity-cli/plugins'];
  const denied = new Set();
  // Global extensions are outside the headless permission policy (e.g. startup hooks).
  // Do not open their contents or relocate any authentication files.
  function deny(location) {
    denied.add(location);
    try { denied.add(fs.realpathSync(location)); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  for (const relative of customizationPaths) deny(path.join(home, relative));
  for (let directory = workspace; ; directory = path.dirname(directory)) {
    for (const relative of ['.agents', '.agent', '_agents', '_agent', 'AGENTS.md', 'GEMINI.md', '.gemini/config.json']) {
      deny(path.join(directory, relative));
    }
    if (path.dirname(directory) === directory) break;
  }
  return '(version 1)\n(allow default)\n' + [...denied].map(file =>
    '(deny file-read* file-write* (subpath ' + JSON.stringify(file) + '))').join('\n');
}

const deniedTools = ['command(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)', 'mcp(*)', 'unsandboxed(*)'];

export function executableAntigravity(entry) {
  try {
    const resolved = fs.realpathSync(entry);
    if (!fs.statSync(resolved).isFile()) throw new Error();
    fs.accessSync(resolved, fs.constants.X_OK);
    return resolved;
  } catch {
    throw antigravityError('AntigravityRuntimeUnavailable', 'initialize');
  }
}

export function createAntigravityRuntime(entry, directory, config, state) {
  const executable = executableAntigravity(entry);
  const env = { NO_COLOR: '1', AGY_CLI_DISABLE_AUTO_UPDATE: 'true' };
  for (const name of ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'SystemRoot', 'WINDIR']) {
    if (process.env[name] !== undefined) env[name] = process.env[name];
  }
  Object.assign(env, { TMPDIR: directory, TMP: directory, TEMP: directory });
  if (config.authMode === 'google-account') {
    if (process.platform !== 'darwin' || !fs.existsSync(sandbox)) {
      throw antigravityError('AntigravityIsolationUnavailable', 'initialize');
    }
    const home = fs.realpathSync(os.homedir());
    Object.assign(env, { HOME: home, USERPROFILE: home });
    const settings = { modelProvider: '', toolPermission: 'strict', allowNonWorkspaceAccess: false,
      useG1Credits: false,
      permissions: { allow: [], ask: [], deny: [...deniedTools, 'read_file(*)', 'write_file(*)'] } };
    const prefix = ['-p', nativeProfile(home, directory), executable, '--settings', JSON.stringify(settings)];
    return { command: sandbox, prefix, env, permissionMode: 'strict', cwd: directory };
  }

  const settingsDir = path.join(directory, '.gemini', 'antigravity-cli');
  fs.mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
  const deny = [...deniedTools];
  if (state?.mode === 'plan') deny.push('write_file(*)');
  if (state) {
    for (const relative of ['.git', '.gemini', '.agent-bridge', '.agents', '.agent', '_agents', '_agent']) {
      deny.push('write_file(' + path.join(state.project, relative) + ')');
    }
  }
  fs.writeFileSync(path.join(settingsDir, 'settings.json'), JSON.stringify({
    modelProvider: 'gemini', toolPermission: 'request-review', allowNonWorkspaceAccess: false,
    historySize: 0, permissions: { deny },
  }), { mode: 0o600, flag: 'wx' });
  Object.assign(env, { HOME: directory, USERPROFILE: directory,
    XDG_CONFIG_HOME: path.join(directory, '.config'), XDG_CACHE_HOME: path.join(directory, '.cache'),
    XDG_STATE_HOME: path.join(directory, '.local', 'state'), XDG_DATA_HOME: path.join(directory, '.local', 'share'),
    GEMINI_API_KEY: config.apiKey, GOOGLE_GEMINI_BASE_URL: config.endpoint });
  return { command: executable, prefix: [], env, permissionMode: 'request-review', cwd: state?.project || directory };
}

export function validateAntigravitySelection({ provider, mode, readScope }) {
  if (provider === 'google-account' && (mode !== 'plan' || readScope?.length !== 0)) {
    throw antigravityError('AntigravityTextOnly', 'prepare');
  }
}

export function validateAntigravityModel(catalog, selection, stage) {
  const model = catalog.models.find(item => item.model === selection.model);
  if (!model || !model.reasoning_levels.includes(selection.effort)) {
    throw antigravityError('AntigravityModelUnavailable', stage);
  }
  return model;
}

export function antigravityRouteFromLog(log, step) {
  if (!fs.existsSync(log) || fs.statSync(log).size > 4 * 1024 * 1024) throw antigravityError('AntigravityRouteUnverified', step);
  const diagnostics = fs.readFileSync(log, 'utf8');
  const routes = new Set([...diagnostics.matchAll(nativeLogRoute)]
    .filter(([, , rpc]) => step === 'model_catalog' ? rpc === 'fetchAvailableModels' : rpc !== 'fetchAvailableModels')
    .map(([, host]) => host));
  if (routes.size !== 1 || otherGoogleRoute.test(diagnostics)) throw antigravityError('AntigravityRouteUnverified', step);
  return 'https://' + [...routes][0];
}

export function parseModelCatalog(stdout, provider = 'gemini') {
  let result;
  try { result = JSON.parse(stdout); }
  catch { throw antigravityError('AntigravityCatalogUnsupported', 'model_catalog'); }
  const models = result?.command?.data?.models;
  if (result?.status !== 'SUCCESS' || result.command?.name !== 'models' || !Array.isArray(models)) {
    throw antigravityDiagnostic(typeof result?.error === 'string' ? result.error : '', 'model_catalog', 'AntigravityCatalogUnsupported');
  }
  const slugs = new Set(models.map(row => row?.id).filter(id => typeof id === 'string' && modelId.test(id) &&
    (provider !== 'gemini' || id.startsWith('gemini-'))));
  if (!slugs.size) throw antigravityError('AntigravityCatalogUnsupported', 'model_catalog');
  return [...slugs].map(model => ({ provider_id: provider, model,
    reasoning_levels: [/-(low|medium|high|xhigh|max)$/.exec(model)?.[1] || 'provider-default'] }));
}

export async function antigravityCatalog(entry, config, signal) {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-agy-models-')));
  try {
    const { command, prefix, env } = createAntigravityRuntime(entry, directory, config);
    const log = path.join(directory, 'catalog.log');
    let stdout;
    try {
      ({ stdout } = await exec(command, [...prefix, '--log-file', log, '--output-format', 'json', 'models'],
        { cwd: directory, env, signal, timeout: 15000, maxBuffer: 1024 * 1024 }));
    } catch (error) {
      if (error.killed && error.signal) throw antigravityError('AntigravityProbeTimeout', 'model_catalog');
      throw antigravityDiagnostic(String(error.stdout || '') + '\n' + String(error.stderr || ''), 'model_catalog', 'AntigravityCatalogFailed');
    }
    const models = parseModelCatalog(stdout, config.provider);
    const actual = config.authMode === 'google-account' ? antigravityRouteFromLog(log, 'model_catalog') : config.endpoint;
    return {
      worker: 'antigravity', runtime: 'Google Antigravity CLI (agy)', provider: config.provider,
      destination: { provider: config.provider, endpoint: actual, authMode: config.authMode },
      authentication: { mode: config.authMode, source: config.authMode === 'google-account' ? 'agy-native-session' : 'environment' },
      catalogSource: 'agy-models', catalogStatus: 'entitlement_unverified', models,
      note: 'The CLI listed these model IDs. Discovery does not run a model turn or prove inference entitlement.',
    };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
