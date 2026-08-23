import type { KubernetesResource, UnknownRecord } from './shared';
import {
  firstLabel,
  hasControlCharacters,
  isRecord,
  labelsFrom,
  loadJsonConfiguration,
  optionalStringArray,
  ownString,
  podTemplate,
  resourceParts,
  validatedCommonConfiguration,
} from './shared';

export const PLUGIN_NAME = 'parca-profile-links';
const CONFIG_SCHEMA_VERSION = 1;
export const CPU_PROFILE_TYPE = 'parca_agent_cpu:samples:count:cpu:nanoseconds:delta';
export const GPU_PROFILE_TYPE = 'parca_agent:gpu_time:nanoseconds:gpu_time:nanoseconds:delta';
const MIN_WINDOW_MINUTES = 5;
const MAX_WINDOW_MINUTES = 60;

const MAX_IDENTITY_VALUE_LENGTH = 512;
const SAFE_LABEL = /^[A-Za-z_][A-Za-z0-9_]*$/;

export type { KubernetesResource } from './shared';

export interface LinkConfiguration {
  schemaVersion: typeof CONFIG_SCHEMA_VERSION;
  parcaBaseUrl: string;
  allowedOrigins: string[];
  windowMinutes: number;
  gpuProfilesEnabled: boolean;
  correlation: {
    clusterLabel: string;
    namespaceLabel: string;
    workloadLabel: string;
    podLabel: string;
    containerLabel: string;
    runLabel: string;
    workloadIdentityLabelKeys: string[];
    runIdentityLabelKeys: string[];
  };
}

export interface CorrelationContext {
  cluster: string;
  namespace?: string;
  workload?: string;
  pod?: string;
  container?: string;
  run?: string;
}

export interface ProfileDestination {
  context: CorrelationContext;
  cpu: string;
  gpu?: string;
}

export interface ProfileLinks {
  aggregate: ProfileDestination;
  containers: ProfileDestination[];
}

interface ResourceIdentity {
  aggregate: CorrelationContext;
  aggregateGpuQualified: boolean;
  containers: Array<{
    context: CorrelationContext;
    gpuQualified: boolean;
  }>;
}

const WORKLOAD_KINDS = new Set([
  'CronJob',
  'DaemonSet',
  'Deployment',
  'Job',
  'ReplicaSet',
  'StatefulSet',
]);

// Kinds whose identity maps to a profile query. Other namespaced resources
// would otherwise render namespace-wide links under a resource-specific title.
const PROFILED_KINDS = new Set([...WORKLOAD_KINDS, 'Namespace', 'Pod']);

function identityString(value: unknown): string | null {
  return ownString({ value }, 'value');
}

function validateLabel(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_LABEL.test(value)) {
    throw new Error(`${label} is not a Prometheus-compatible label name`);
  }
  return value;
}

export function validateConfiguration(value: unknown): LinkConfiguration {
  const common = validatedCommonConfiguration(value, {
    baseUrlField: 'parcaBaseUrl',
    maximumWindowMinutes: MAX_WINDOW_MINUTES,
    minimumWindowMinutes: MIN_WINDOW_MINUTES,
    schemaVersion: CONFIG_SCHEMA_VERSION,
  });
  const source = common.source;
  if (typeof source.gpuProfilesEnabled !== 'boolean') {
    throw new Error('gpuProfilesEnabled must be a boolean');
  }
  if (!isRecord(source.correlation)) {
    throw new Error('correlation must be an object');
  }
  return {
    schemaVersion: CONFIG_SCHEMA_VERSION,
    parcaBaseUrl: common.baseUrl.toString().replace(/\/$/, ''),
    allowedOrigins: common.allowedOrigins,
    windowMinutes: common.windowMinutes,
    gpuProfilesEnabled: source.gpuProfilesEnabled,
    correlation: {
      clusterLabel: validateLabel(source.correlation.clusterLabel, 'correlation.clusterLabel'),
      namespaceLabel: validateLabel(
        source.correlation.namespaceLabel,
        'correlation.namespaceLabel'
      ),
      workloadLabel: validateLabel(source.correlation.workloadLabel, 'correlation.workloadLabel'),
      podLabel: validateLabel(source.correlation.podLabel, 'correlation.podLabel'),
      containerLabel: validateLabel(
        source.correlation.containerLabel,
        'correlation.containerLabel'
      ),
      runLabel: validateLabel(source.correlation.runLabel, 'correlation.runLabel'),
      workloadIdentityLabelKeys: optionalStringArray(
        source.correlation.workloadIdentityLabelKeys,
        'correlation.workloadIdentityLabelKeys'
      ),
      runIdentityLabelKeys: optionalStringArray(
        source.correlation.runIdentityLabelKeys,
        'correlation.runIdentityLabelKeys'
      ),
    },
  };
}

function hasPositiveGpuQuantity(value: unknown): boolean {
  return (
    (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) ||
    (typeof value === 'string' && /^[1-9][0-9]*$/.test(value))
  );
}

function containerGpuQualified(container: UnknownRecord): boolean {
  if (!isRecord(container.resources)) {
    return false;
  }
  for (const resourceSet of [container.resources.requests, container.resources.limits]) {
    if (isRecord(resourceSet) && hasPositiveGpuQuantity(resourceSet['nvidia.com/gpu'])) {
      return true;
    }
  }
  return false;
}

function containerIdentities(spec: UnknownRecord): Array<{
  name: string;
  gpuQualified: boolean;
}> {
  if (!Array.isArray(spec.containers)) {
    return [];
  }
  const seen = new Set<string>();
  const identities: Array<{ name: string; gpuQualified: boolean }> = [];
  for (const container of spec.containers.filter(isRecord)) {
    const name = ownString(container, 'name');
    if (name === null || seen.has(name)) {
      continue;
    }
    seen.add(name);
    identities.push({ name, gpuQualified: containerGpuQualified(container) });
  }
  return identities;
}

function controllerWorkload(metadata: UnknownRecord): string | null {
  if (!Array.isArray(metadata.ownerReferences)) {
    return null;
  }
  const owner = metadata.ownerReferences.find(
    reference => isRecord(reference) && reference.controller === true
  );
  return isRecord(owner) ? ownString(owner, 'name') : null;
}

interface WorkloadIdentityInput {
  kind: string;
  name: string;
  metadata: UnknownRecord;
  labelledWorkload: string | null;
}

function workloadIdentity(input: WorkloadIdentityInput): string | undefined {
  const { kind, labelledWorkload, metadata, name } = input;
  const nativeWorkload = WORKLOAD_KINDS.has(kind)
    ? name
    : kind === 'Pod'
    ? controllerWorkload(metadata)
    : null;
  return nativeWorkload ?? labelledWorkload ?? undefined;
}

interface RequiredResourceIdentity {
  cluster: string;
  kind: string;
  metadata: UnknownRecord;
  name: string;
}

function requiredResourceIdentity(resource: KubernetesResource): RequiredResourceIdentity | null {
  const { cluster, kind, metadata } = resourceParts(resource);
  const name = ownString(metadata, 'name');
  const trustedCluster = identityString(cluster);
  if (trustedCluster === null || kind === null || name === null || !PROFILED_KINDS.has(kind)) {
    return null;
  }
  return { cluster: trustedCluster, kind, metadata, name };
}

function namespaceIdentity(
  kind: string,
  name: string,
  metadata: UnknownRecord
): string | undefined {
  return kind === 'Namespace' ? name : ownString(metadata, 'namespace') ?? undefined;
}

function hasBoundedTarget(context: CorrelationContext): boolean {
  return (
    context.namespace !== undefined ||
    context.workload !== undefined ||
    context.pod !== undefined ||
    context.run !== undefined
  );
}

function aggregateContext(
  resource: KubernetesResource,
  config: LinkConfiguration,
  templateMetadata: UnknownRecord
): CorrelationContext | null {
  const identity = requiredResourceIdentity(resource);
  if (identity === null) {
    return null;
  }
  const { cluster, kind, metadata, name } = identity;
  const labelSources = [labelsFrom(metadata), labelsFrom(templateMetadata)];
  const aggregate: CorrelationContext = {
    cluster,
    namespace: namespaceIdentity(kind, name, metadata),
    workload: workloadIdentity({
      kind,
      name,
      metadata,
      labelledWorkload: firstLabel(labelSources, config.correlation.workloadIdentityLabelKeys),
    }),
    pod: kind === 'Pod' ? name : undefined,
    run: firstLabel(labelSources, config.correlation.runIdentityLabelKeys) ?? undefined,
  };
  return hasBoundedTarget(aggregate) ? aggregate : null;
}

function identityFor(
  resource: KubernetesResource,
  config: LinkConfiguration
): ResourceIdentity | null {
  const { kind, spec } = resourceParts(resource);
  const template = podTemplate(spec, kind);
  const templateMetadata = isRecord(template.metadata) ? template.metadata : {};
  const templateSpec = isRecord(template.spec) ? template.spec : {};
  const aggregate = aggregateContext(resource, config, templateMetadata);
  if (aggregate === null) {
    return null;
  }
  const podSpec = kind === 'Pod' ? spec : templateSpec;
  const containers = containerIdentities(podSpec).map(({ name: container, gpuQualified }) => ({
    context: { ...aggregate, container },
    gpuQualified,
  }));
  return {
    aggregate,
    aggregateGpuQualified: containers.some(container => container.gpuQualified),
    containers,
  };
}

function quoteMatcherValue(value: string): string {
  if (
    value.length === 0 ||
    value.length > MAX_IDENTITY_VALUE_LENGTH ||
    hasControlCharacters(value)
  ) {
    throw new Error('profile matcher values must be non-empty bounded text');
  }
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function profileExpression(
  profileType: string,
  context: CorrelationContext,
  config: LinkConfiguration
): string {
  if (profileType !== CPU_PROFILE_TYPE && profileType !== GPU_PROFILE_TYPE) {
    throw new Error('profile type is not an approved CPU or GPU profile');
  }
  const fields: Array<[string, string | undefined]> = [
    [config.correlation.clusterLabel, context.cluster],
    [config.correlation.namespaceLabel, context.namespace],
    [config.correlation.workloadLabel, context.workload],
    [config.correlation.podLabel, context.pod],
    [config.correlation.containerLabel, context.container],
    [config.correlation.runLabel, context.run],
  ];
  const matchers = fields
    .filter((field): field is [string, string] => field[1] !== undefined)
    .map(([label, value]) => `${label}=${quoteMatcherValue(value)}`);
  return `${profileType}{${matchers.join(',')}}`;
}

interface DestinationInput {
  context: CorrelationContext;
  profileType: string;
  config: LinkConfiguration;
  nowMs: number;
}

function destination(input: DestinationInput): string {
  const { config, context, nowMs, profileType } = input;
  const url = new URL(config.parcaBaseUrl);
  url.searchParams.set('expression', profileExpression(profileType, context, config));
  url.searchParams.set('from', String(nowMs - config.windowMinutes * 60 * 1000));
  url.searchParams.set('to', String(nowMs));
  url.searchParams.set('time_selection', `relative:minute|${config.windowMinutes}`);
  if (!config.allowedOrigins.includes(url.origin) || url.username || url.password) {
    throw new Error('generated destination is not allowlisted');
  }
  return url.toString();
}

interface ProfileDestinationInput {
  context: CorrelationContext;
  config: LinkConfiguration;
  nowMs: number;
  gpuQualified: boolean;
}

function profileDestination(input: ProfileDestinationInput): ProfileDestination {
  const { config, context, gpuQualified, nowMs } = input;
  const result: ProfileDestination = {
    context,
    cpu: destination({ config, context, nowMs, profileType: CPU_PROFILE_TYPE }),
  };
  if (config.gpuProfilesEnabled && gpuQualified) {
    result.gpu = destination({ config, context, nowMs, profileType: GPU_PROFILE_TYPE });
  }
  return result;
}

export function buildProfileLinks(
  resource: KubernetesResource,
  configuration: LinkConfiguration,
  nowMs: number = Date.now()
): ProfileLinks | null {
  if (!Number.isSafeInteger(nowMs) || nowMs <= 0) {
    throw new Error('nowMs must be a positive safe integer');
  }
  const identity = identityFor(resource, configuration);
  if (identity === null) {
    return null;
  }
  return {
    aggregate: profileDestination({
      context: identity.aggregate,
      config: configuration,
      nowMs,
      gpuQualified: identity.aggregateGpuQualified,
    }),
    containers: identity.containers.map(({ context, gpuQualified }) =>
      profileDestination({ context, config: configuration, nowMs, gpuQualified })
    ),
  };
}

/** Defaults used when the configuration comes from plugin settings. */
const DEFAULT_CORRELATION = {
  clusterLabel: 'cluster',
  namespaceLabel: 'namespace',
  workloadLabel: 'workload',
  podLabel: 'pod',
  containerLabel: 'container',
  runLabel: 'run_id',
  workloadIdentityLabelKeys: [],
  runIdentityLabelKeys: [],
};

export interface PluginSettings {
  baseUrl?: string;
  windowMinutes?: number;
  gpuProfilesEnabled?: boolean;
}

/**
 * Builds a configuration from user-entered settings. The destination is
 * trusted only because the same user typed it, so it allowlists its own
 * origin. A deployed config.json always wins over this.
 */
export function configurationFromSettings(settings: unknown): LinkConfiguration {
  if (!isRecord(settings) || typeof settings.baseUrl !== 'string' || settings.baseUrl === '') {
    throw new Error('plugin settings do not define a Parca base URL');
  }
  return validateConfiguration({
    schemaVersion: CONFIG_SCHEMA_VERSION,
    parcaBaseUrl: settings.baseUrl,
    allowedOrigins: [new URL(settings.baseUrl).origin],
    windowMinutes: settings.windowMinutes ?? 15,
    gpuProfilesEnabled: settings.gpuProfilesEnabled === true,
    correlation: DEFAULT_CORRELATION,
  });
}

export async function loadConfiguration(
  url: string,
  fetcher: typeof fetch = fetch
): Promise<LinkConfiguration> {
  return loadJsonConfiguration(url, validateConfiguration, fetcher);
}
