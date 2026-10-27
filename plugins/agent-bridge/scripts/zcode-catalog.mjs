import fs from 'node:fs';

const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const authentication = () => ({
  source: 'native_runtime_configuration',
  status: 'unknown',
  subscriptionEntitlement: 'unknown',
  quota: 'unknown',
  credentialsReadByBridge: false,
});

// Only public, built-in provider metadata is inspected here. Personal provider
// files and credential stores remain owned by the installed Z Code runtime.
export function zcodeRuntimeMetadata(env, entry) {
  const builtin = env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE;
  const personal = env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE;
  const runtime = {
    entry, appVersion: env.ZCODE_APP_VERSION || null,
    builtinMetadata: !builtin ? 'unresolved' : fs.existsSync(builtin) ? 'present' : 'missing',
    personalConfiguration: !personal ? 'runtime_default' : fs.existsSync(personal) ? 'present' : 'missing',
    accountProvidersConfigured: null,
    authentication: authentication(),
  };
  if (runtime.builtinMetadata !== 'present') return runtime;
  try {
    const document = JSON.parse(fs.readFileSync(builtin, 'utf8'));
    const rules = document.config?.providerConfigRules?.providerRules;
    if (!Array.isArray(rules)) runtime.builtinMetadata = 'invalid';
    else runtime.accountProvidersConfigured = rules.some(rule => rule?.config?.access?.type === 'zhipu-account');
  } catch {
    runtime.builtinMetadata = 'invalid';
  }
  return runtime;
}

export function zcodeError(code, stage, message, extra = {}) {
  return Object.assign(new Error(message), { diagnostic: { code, stage, retryable: false, ...extra } });
}

export function parseZcodeCatalog(snapshot) {
  const model = snapshot?.settings?.model;
  if (!model || !Array.isArray(model.available)) {
    throw zcodeError('protocol_schema_mismatch', 'model_catalog',
      'Z Code did not return settings.model.available. Update the adapter/runtime compatibility; this is not evidence of an expired subscription.');
  }
  for (const descriptor of model.available) {
    if (!nonempty(descriptor?.ref?.providerId) || !nonempty(descriptor?.ref?.modelId)
      || (descriptor.reasoning?.levels !== undefined && (!Array.isArray(descriptor.reasoning.levels)
        || descriptor.reasoning.levels.some(level => !nonempty(level?.value))))) {
      throw zcodeError('protocol_schema_mismatch', 'model_catalog',
        'Z Code returned an invalid model descriptor. No model or billing route was substituted.');
    }
  }
  return { available: model.available, currentProvider: model.current?.providerId };
}

export function diagnoseZcodeCatalog(catalog, runtime) {
  if (catalog.available.length) return {
    code: 'catalog_available', stage: 'model_catalog', retryable: false,
    nextAction: 'Select an explicit provider, model and supported effort. Availability does not verify subscription entitlement or quota.',
  };
  if (['missing', 'invalid'].includes(runtime.builtinMetadata) || runtime.personalConfiguration === 'missing') return {
    code: 'provider_configuration_unavailable', stage: 'model_catalog', retryable: false,
    nextAction: 'Repair the selected native runtime configuration path before retrying. Do not replace it with a different billing route.',
  };
  return {
    code: 'empty_model_catalog', stage: 'model_catalog', retryable: false,
    ...(runtime.accountProvidersConfigured ? { possibleCause: 'native_account_bridge_required' } : {}),
    nextAction: runtime.accountProvidersConfigured
      ? 'The native app-server returned no models although account providers are configured. Check whether this runtime requires its desktop account service (provider/updateAccountConfig and interaction/requestProviderRuntimeHeaders). Empty availability does not prove login or subscription failure; retrying inference cannot repair the account bridge.'
      : 'Inspect the native runtime account/provider setup. No inference was sent and subscription, login and quota remain unknown.',
  };
}

export function zcodeCatalogResult(catalog, runtime, timings = []) {
  return {
    worker: 'zcode', queriedAt: new Date().toISOString(),
    status: catalog.available.length ? 'available' : 'needs_attention',
    currentProvider: catalog.currentProvider,
    models: catalog.available.map(descriptor => ({
      provider_id: descriptor.ref.providerId, model: descriptor.ref.modelId,
      label: descriptor.label || descriptor.ref.modelId, provider_label: descriptor.providerLabel,
      reasoning_levels: (descriptor.reasoning?.levels || []).map(level => level.value),
      description: typeof descriptor.description === 'string' ? descriptor.description.slice(0, 500) : undefined,
    })),
    authentication: runtime.authentication,
    runtime: { entry: runtime.entry, appVersion: runtime.appVersion, builtinMetadata: runtime.builtinMetadata,
      personalConfiguration: runtime.personalConfiguration, accountProvidersConfigured: runtime.accountProvidersConfigured },
    diagnostics: diagnoseZcodeCatalog(catalog, runtime), timings,
    note: 'Configured availability only; no inference prompt sent. Native runtime owns authentication. Subscription entitlement, remaining quota and actual billing are not measured. No provider or billing fallback is performed.',
  };
}

export function diagnoseZcodeFailure(error, stage) {
  if (error.diagnostic) return error.diagnostic;
  if (error.code === -32601 || error.code === -32602) return {
    code: 'protocol_incompatible', stage, retryable: false,
    nextAction: 'Check the installed Z Code protocol version and supported request fields.',
  };
  return {
    code: 'runtime_failure', stage, retryable: false,
    nextAction: 'Inspect the local runtime error. Do not infer subscription exhaustion from a generic failure.',
  };
}

// Read-only control RPCs may retry a timeout once. Session creation, model
// selection and prompt submission are never replayed automatically.
export async function zcodeControlRequest(request, method, params, {
  timeoutMs = 5000, retries = 1, onRetry = () => {},
} = {}) {
  const readOnly = ['session/read', 'session/usage', 'runtime/capabilities'].includes(method);
  try {
    return await request(method, params, timeoutMs);
  } catch (error) {
    if (!readOnly || retries < 1 || error.diagnostic?.code !== 'control_rpc_timeout') throw error;
    onRetry(method);
    return request(method, params, timeoutMs);
  }
}
