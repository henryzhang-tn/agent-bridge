// Read-only native-configuration probe. Run under the installed Harness runtime
// so YAML and model metadata come from its own versioned dependencies. No
// profile boots, authentication reads, network requests or !!js evaluation.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

async function main() {
  const { anchor, home, profile, project } = JSON.parse(process.argv[2]);
  const require = createRequire(anchor);
  const yaml = require('yaml');
  const expression = '__agentBridgeUnsupportedExpression';
  const readYaml = file => {
    if (!fs.existsSync(file)) return [];
    const doc = yaml.parseDocument(fs.readFileSync(file, 'utf8'), {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: () => ({ [expression]: true }) }],
    });
    if (doc.errors.length || doc.warnings.length) throw new Error('Unsupported profile YAML');
    return doc.toJS();
  };
  const nativeDir = path.join(home, 'profiles', profile);
  const root = readYaml(path.join(nativeDir, 'cordis.yml'));
  if (!Array.isArray(root) || root.length) throw new Error('Only empty native profile roots are supported');
  if (!fs.existsSync(path.join(nativeDir, 'package.json'))) throw new Error('Native Harness profile is not initialized');
  const manifest = JSON.parse(fs.readFileSync(path.join(nativeDir, 'package.json'), 'utf8'));
  const bundles = manifest.dsh?.profile?.bundles;
  const supportedBundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-headless', '@deepseek-ai/dsh-sdk-app'];
  if (!Array.isArray(bundles) || !bundles.includes('@deepseek-ai/dsh-base') || bundles.some(x => !supportedBundles.includes(x))) throw new Error('Unsupported Harness profile composition');
  const ids = new Set(['agent-default-model', 'llm-deepseek', 'llm-deepseek-account', 'deepseek-account', 'credentials']);
  const expected = { 'agent-default-model': '@deepseek-ai/dsh-agent-default-model', 'llm-deepseek': '@deepseek-ai/dsh-llm-deepseek-api-key',
    'llm-deepseek-account': '@deepseek-ai/dsh-llm-deepseek-account', 'deepseek-account': '@deepseek-ai/dsh-deepseek-account-platform', 'credentials': '@deepseek-ai/dsh-credentials-local' };
  const rows = new Map();
  function apply(patches) {
    if (!Array.isArray(patches)) throw new Error('Unsupported Harness patch shape');
    for (const patch of patches) {
      if (!patch || typeof patch !== 'object') throw new Error('Unsupported Harness patch');
      if (patch.insert) {
        const inserted = Array.isArray(patch.insert) ? patch.insert : [patch.insert];
        for (const row of inserted) if (ids.has(row?.id)) throw new Error('Replacing native routing plugins is unsupported');
      }
      if (!ids.has(patch.id)) continue;
      if (patch.name && patch.name !== expected[patch.id] || patch.remove || patch.disabled === true || patch.config?.[expression]) throw new Error('Native route is disabled or overridden');
      const old = rows.get(patch.id) || {};
      rows.set(patch.id, { ...old, ...patch }); // Cordis replaces whole config.
    }
  }
  const basePath = path.join(path.dirname(require.resolve('@deepseek-ai/dsh-base/package.json')), 'cordis.patch.yml');
  const base = readYaml(basePath);
  for (const item of base) for (const row of item.insert || []) if (ids.has(row.id)) rows.set(row.id, row);
  apply(readYaml(path.join(nativeDir, 'cordis.patch.yml')));
  apply(readYaml(path.join(home, 'cordis.patch.yml')));
  const checkStatic = value => {
    if (value && typeof value === 'object') {
      if (value[expression]) throw new Error('Dynamic native routing configuration is unsupported');
      for (const entry of Object.values(value)) checkStatic(entry);
    }
  };
  const selection = rows.get('agent-default-model')?.config || {};
  checkStatic(selection);
  const provider = selection.provider;
  if (!['deepseek-account', 'deepseek-official'].includes(provider)) throw new Error('Unsupported selected native provider');
  const routeId = provider === 'deepseek-account' ? 'llm-deepseek-account' : 'llm-deepseek';
  const route = rows.get(routeId)?.config || {};
  const account = rows.get('deepseek-account')?.config || {};
  const credentials = rows.get('credentials')?.config || {};
  checkStatic(route); checkStatic(credentials);
  // Bridge composes a deliberately small worker profile. Refuse provider
  // knobs it cannot reproduce rather than quietly losing native limits,
  // model capabilities, retry policy, or per-model routing.
  const routeFields = new Set(['baseURL', 'thinking', 'reasoningEffort', 'maxTokens', 'apiKeyEnv']);
  if (Object.keys(route).some(key => !routeFields.has(key))) throw new Error('Unsupported native provider configuration');
  const credentialFields = new Set(['path', 'dshHome', 'watch', 'debounceMs']);
  if (Object.keys(credentials).some(key => !credentialFields.has(key))) throw new Error('Unsupported native credential configuration');
  // The shipped desktopPlatform expression is irrelevant to routing. Every
  // route-bearing account value still must be a plain static value.
  const { desktopPlatform: _platform, ...accountRoute } = account;
  checkStatic(accountRoute);
  if (Object.keys(accountRoute).some(key => !['platformOrigin', 'inferenceOrigin'].includes(key))) throw new Error('Unsupported native account configuration');
  const nativeHome = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-home-paths')).href);
  const credentialPath = path.resolve(credentials.path ?? path.join(nativeHome.resolveDshHome(credentials.dshHome, { DSH_HOME: home }), '.credentials.yaml'));
  const api = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-llm-deepseek')).href);
  // dotenv parsing uses the runtime's parser and never exposes credential values.
  const envValue = name => {
    if (process.env[name] !== undefined) return process.env[name];
    for (const file of [path.join(project, '.env'), path.join(home, '.env')]) {
      if (!fs.existsSync(file)) continue;
      const values = parseEnv(fs.readFileSync(file, 'utf8'));
      if (values[name] !== undefined) return values[name];
    }
    return undefined;
  };
  const connection = api.resolveAdapterOptions(route, { get: name => {
    const value = envValue(name); return value === undefined ? undefined : { value };
  } });
  const adapter = new api.DeepSeekAdapter({ options: () => connection, resolveFiles: () => ({}) });
  const models = await Promise.all(connection.models.map(async model => ({ id: model.id,
    reasoningLevels: (await adapter.resolveModel(provider, model.id)).reasoning?.efforts.map(x => x.id) || ['provider-default'] })));
  process.stdout.write(JSON.stringify({ provider, base: connection.baseURL, model: selection.model,
    models, reasoningEffort: selection.reasoningEffort ?? route.reasoningEffort,
    credentialPath,
    apiKeyEnv: route.apiKeyEnv || 'DEEPSEEK_API_KEY', platformOrigin: accountRoute.platformOrigin,
    inferenceOrigin: accountRoute.inferenceOrigin, maxTokens: route.maxTokens, thinking: route.thinking,
  }));
}
main().catch(() => { process.stderr.write('DeepSeek native configuration cannot be resolved safely.\n'); process.exitCode = 1; });
