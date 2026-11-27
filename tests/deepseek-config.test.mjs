import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configuredDeepSeek, deepseekConfigFiles } from '../plugins/agent-bridge/scripts/deepseek-config.mjs';

const desktopEntry = '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-deepseek-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'worker.json');
  const config = { provider: 'deepseek-official', baseURL: 'https://example.test/anthropic', model: 'synthetic-model',
    models: [{ id: 'synthetic-model', reasoningLevels: ['off', 'high'] }], credentialPath: path.join(root, '.credentials.yaml'),
    apiKeyEnv: 'SYNTHETIC_DEEPSEEK_KEY', maxTokens: 512 };
  return { root, file, config, write(value = config) { fs.writeFileSync(file, JSON.stringify(value)); },
    env: { DEEPSEEK_WORKER_CONFIG: file, DEEPSEEK_WORKER_HOME: root } };
}
test('explicit DeepSeek routing metadata is resolved without reading native credentials or requiring a runtime', async t => {
  const f = fixture(t); f.write();
  fs.writeFileSync(f.config.credentialPath, 'THIS_IS_NOT_A_CREDENTIAL_DOCUMENT_AND_MUST_NOT_BE_PARSED');
  const value = await configuredDeepSeek(f.env, f.root);
  assert.equal(value.provider, 'deepseek-official');
  assert.equal(value.base, f.config.baseURL);
  assert.equal(value.apiKeyEnv, 'SYNTHETIC_DEEPSEEK_KEY');
  assert.equal(value.maxTokens, 512);
  assert.equal(value.credentialPath, f.config.credentialPath);
  assert.equal(value.credentialAvailable, true);
  assert.deepEqual(value.models[0].reasoningLevels, ['provider-default', 'off', 'high']);
  assert.ok(!JSON.stringify(value).includes('THIS_IS_NOT'));
});
test('DeepSeek explicit configuration rejects unsafe URLs, inline secrets, unknown routes, and invalid model metadata', async t => {
  const f = fixture(t);
  const cases = [
    { baseURL: 'https://user:secret@example.test/anthropic' },
    { baseURL: 'https://example.test/anthropic?key=secret' },
    { baseURL: 'http://example.test/anthropic' },
    { provider: 'unconfigured-third-party' },
    { apiKey: 'never-inline-this-secret' },
    { model: 'absent-model' },
    { credentialPath: 'relative-credentials.yaml' },
    { models: [{ id: 'synthetic-model', reasoningLevels: ['medium'] }] },
    { models: [{ id: 'synthetic-model', reasoningLevels: ['high'], token: 'never-inline-this-secret' }] },
    { models: [f.config.models[0], f.config.models[0]] },
    { maxTokens: 0 },
    { thinking: 'disabled', reasoningEffort: 'high' },
  ];
  for (const change of cases) {
    f.write({ ...f.config, ...change });
    await assert.rejects(configuredDeepSeek(f.env, f.root), error => !error.message.includes('never-inline-this-secret') && !error.message.includes('user:secret'));
  }
  await assert.rejects(configuredDeepSeek({ DEEPSEEK_WORKER_CONFIG: './worker.json' }, f.root), /absolute JSON/);
});
test('DeepSeek account routing preserves authentication source and refuses a mismatched inference origin', async t => {
  const f = fixture(t);
  f.write({ ...f.config, provider: 'deepseek-account', baseURL: 'https://api.deepseek.com/anthropic' });
  const value = await configuredDeepSeek(f.env, f.root);
  assert.equal(value.authMode, 'native-account');
  assert.equal(value.platformOrigin, 'https://platform.deepseek.com');
  f.write({ ...f.config, provider: 'deepseek-account' });
  await assert.rejects(configuredDeepSeek(f.env, f.root), /does not match/);
});
test('DeepSeek cache inputs include home and invoking-project configuration independently', t => {
  const f = fixture(t), project = path.join(f.root, 'project');
  const files = deepseekConfigFiles(f.env, project);
  assert.ok(files.includes(f.file));
  assert.ok(files.includes(path.join(f.root, '.credentials.yaml')));
  assert.ok(files.includes(path.join(f.root, '.env')));
  assert.ok(files.includes(path.join(project, '.env')));
  assert.ok(files.includes(path.join(f.root, 'profiles/desktop/cordis.patch.yml')));
});
// Exercise the installed official YAML parser and local model capability
// resolver, with a synthetic native profile and no login or network activity.
test('official desktop probe reads static native profile routing, model effort and credentials by reference', {
  skip: !fs.existsSync(desktopEntry), timeout: 15000,
}, async t => {
  const f = fixture(t), profile = path.join(f.root, 'profiles/desktop');
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(path.join(profile, 'package.json'), JSON.stringify({ dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } } }));
  fs.writeFileSync(path.join(profile, 'cordis.yml'), '[]\n');
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), '- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: deepseek-flash\n    reasoningEffort: high\n');
  const env = { ...process.env, DEEPSEEK_WORKER_ENTRY: desktopEntry, DEEPSEEK_WORKER_HOME: f.root };
  delete env.DEEPSEEK_WORKER_CONFIG; delete env.DEEPSEEK_BASE_URL;
  const value = await configuredDeepSeek(env, f.root);
  assert.equal(value.provider, 'deepseek-account');
  assert.equal(value.model, 'deepseek-flash');
  assert.equal(value.reasoningEffort, 'high');
  assert.equal(value.credentialPath, path.join(f.root, '.credentials.yaml'));
  assert.equal(value.credentialAvailable, false);
  assert.ok(value.models.some(x => x.id === 'deepseek-flash' && x.reasoningLevels.includes('max')));
  assert.equal(fs.readdirSync(f.root).includes('.anonymous-user-id'), false, 'the probe never boots a profile');
  const homePatch = path.join(f.root, 'cordis.patch.yml');
  fs.writeFileSync(homePatch, '- id: agent-default-model\n  config:\n    provider: deepseek-account\n    model: deepseek-v4-pro\n- id: credentials\n  config:\n    dshHome: ~/synthetic-credential-home\n');
  const homeOverride = await configuredDeepSeek(env, f.root);
  assert.equal(homeOverride.model, 'deepseek-v4-pro', 'the home layer outranks the profile layer in the official launcher');
  assert.equal(homeOverride.credentialPath, path.join(os.homedir(), 'synthetic-credential-home/.credentials.yaml'));
  fs.writeFileSync(homePatch, '- id: llm-deepseek-account\n  config:\n    modelOverrides: {}\n');
  await assert.rejects(configuredDeepSeek(env, f.root), /Cannot safely resolve/, 'unsupported native provider knobs must not be dropped silently');
  fs.writeFileSync(homePatch, '- id: credentials\n  config:\n    dshHome: relative-credential-home\n');
  assert.equal((await configuredDeepSeek(env, f.root)).credentialPath, path.join(fs.realpathSync(f.root), 'relative-credential-home/.credentials.yaml'));
  fs.writeFileSync(path.join(f.root, 'cordis.patch.yml'), '- id: llm-deepseek-account\n  config:\n    baseURL: !!js process.env.NEVER_EVALUATE_THIS\n');
  await assert.rejects(configuredDeepSeek(env, f.root), /Cannot safely resolve/);
});
