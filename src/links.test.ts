import { describe, expect, it, vi } from 'vitest';
import {
  buildProfileLinks,
  configurationFromSettings,
  CPU_PROFILE_TYPE,
  GPU_PROFILE_TYPE,
  loadConfiguration,
  profileExpression,
  validateConfiguration,
} from './links';

const NOW_MS = 1_800_000_000_000;
const RAW_CONFIG = {
  schemaVersion: 1,
  parcaBaseUrl: 'https://parca.example.com/profiles',
  allowedOrigins: ['https://parca.example.com'],
  windowMinutes: 15,
  gpuProfilesEnabled: false,
  correlation: {
    clusterLabel: 'cluster',
    namespaceLabel: 'namespace',
    workloadLabel: 'workload',
    podLabel: 'pod',
    containerLabel: 'container',
    runLabel: 'openplex_run_id',
    workloadIdentityLabelKeys: ['app.kubernetes.io/name'],
    runIdentityLabelKeys: ['openplex.io/run-id'],
  },
};

describe('configuration policy', () => {
  it('accepts an exact HTTPS origin and browser loopback', () => {
    expect(validateConfiguration(RAW_CONFIG).parcaBaseUrl).toBe(
      'https://parca.example.com/profiles'
    );
    expect(
      validateConfiguration({
        ...RAW_CONFIG,
        parcaBaseUrl: 'http://127.0.0.1:18085',
        allowedOrigins: ['http://127.0.0.1:18085'],
      }).allowedOrigins
    ).toEqual(['http://127.0.0.1:18085']);
  });

  it.each([
    { ...RAW_CONFIG, parcaBaseUrl: 'https://parca.example.com.evil.invalid' },
    { ...RAW_CONFIG, parcaBaseUrl: 'https://user:password@parca.example.com' },
    {
      ...RAW_CONFIG,
      parcaBaseUrl: 'http://parca.example.com',
      allowedOrigins: ['http://parca.example.com'],
    },
    { ...RAW_CONFIG, windowMinutes: 4 },
    { ...RAW_CONFIG, windowMinutes: 61 },
    { ...RAW_CONFIG, gpuProfilesEnabled: 'true' },
    Object.fromEntries(Object.entries(RAW_CONFIG).filter(([key]) => key !== 'gpuProfilesEnabled')),
    {
      ...RAW_CONFIG,
      correlation: { ...RAW_CONFIG.correlation, podLabel: 'pod} or evil' },
    },
  ])('rejects unsafe or unbounded configuration', candidate => {
    expect(() => validateConfiguration(candidate)).toThrow();
  });

  it('limits configuration response size and validates fetched JSON', async () => {
    const fetcher = vi.fn(
      async () =>
        new Response(JSON.stringify(RAW_CONFIG), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    );
    await expect(loadConfiguration('/config.json', fetcher)).resolves.toEqual(
      validateConfiguration(RAW_CONFIG)
    );
    expect(fetcher).toHaveBeenCalledWith('/config.json', {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
    });
  });

  it.each([
    ['missing', vi.fn(async () => new Response('', { status: 404 }))],
    ['malformed', vi.fn(async () => new Response('{', { status: 200 }))],
  ])('rejects %s configuration responses', async (_case, fetcher) => {
    await expect(loadConfiguration('/config.json', fetcher)).rejects.toThrow();
  });
});

describe('Parca profile links', () => {
  it('carries trusted cluster, namespace, workload, container, and run identity', () => {
    const links = buildProfileLinks(
      {
        cluster: 'worker-a',
        kind: 'Job',
        jsonData: {
          kind: 'Job',
          metadata: { name: 'etl-run', namespace: 'research' },
          spec: {
            template: {
              metadata: {
                labels: {
                  'app.kubernetes.io/name': 'etl-workload',
                  'openplex.io/run-id': 'run-42',
                },
              },
              spec: { containers: [{ name: 'worker' }] },
            },
          },
        },
      },
      validateConfiguration(RAW_CONFIG),
      NOW_MS
    );
    expect(links).not.toBeNull();
    expect(links!.containers).toHaveLength(1);

    const cpu = new URL(links!.containers[0].cpu);
    expect(cpu.origin).toBe('https://parca.example.com');
    expect(cpu.pathname).toBe('/profiles');
    expect(cpu.searchParams.get('from')).toBe(String(NOW_MS - 15 * 60 * 1000));
    expect(cpu.searchParams.get('to')).toBe(String(NOW_MS));
    expect(cpu.searchParams.get('time_selection')).toBe('relative:minute|15');
    expect(cpu.searchParams.get('expression')).toBe(
      `${CPU_PROFILE_TYPE}{cluster="worker-a",namespace="research",workload="etl-run",container="worker",openplex_run_id="run-42"}`
    );

    expect(links!.containers[0].gpu).toBeUndefined();
  });

  it('only offers GPU profiles for trusted positive nvidia.com/gpu resource claims', () => {
    const links = buildProfileLinks(
      {
        cluster: 'prod',
        kind: 'Pod',
        jsonData: {
          kind: 'Pod',
          metadata: { name: 'trainer-0', namespace: 'ml' },
          spec: {
            containers: [
              {
                name: 'trainer',
                resources: { requests: { 'nvidia.com/gpu': '1' } },
              },
              {
                name: 'sidecar',
                resources: { limits: { 'nvidia.com/gpu': '0' } },
              },
            ],
          },
        },
      },
      validateConfiguration({ ...RAW_CONFIG, gpuProfilesEnabled: true }),
      NOW_MS
    );

    expect(links!.aggregate.gpu).toBeDefined();
    expect(links!.containers[0].gpu).toBeDefined();
    expect(new URL(links!.containers[0].gpu!).searchParams.get('expression')).toContain(
      GPU_PROFILE_TYPE
    );
    expect(links!.containers[1].gpu).toBeUndefined();
  });
});

describe('settings fallback', () => {
  it('allowlists the origin the user typed and applies defaults', () => {
    const config = configurationFromSettings({ baseUrl: 'https://parca.example.com' });
    expect(config.allowedOrigins).toEqual(['https://parca.example.com']);
    expect(config.windowMinutes).toBe(15);
    expect(config.gpuProfilesEnabled).toBe(false);
    expect(config.correlation.workloadIdentityLabelKeys).toEqual([]);
  });

  it.each([
    {},
    { baseUrl: '' },
    { baseUrl: 'http://parca.example.com' },
    { baseUrl: 'https://parca.example.com', windowMinutes: 61 },
  ])('rejects unusable settings', settings => {
    expect(() => configurationFromSettings(settings)).toThrow();
  });
});

describe('Parca profile link identity safety', () => {
  it('creates explicit links for every Pod container and controller context', () => {
    const links = buildProfileLinks(
      {
        cluster: 'prod',
        kind: 'Pod',
        jsonData: {
          kind: 'Pod',
          metadata: {
            name: 'api-abc-123',
            namespace: 'api',
            ownerReferences: [{ kind: 'ReplicaSet', name: 'api-abc', controller: true }],
          },
          spec: { containers: [{ name: 'api' }, { name: 'sidecar' }] },
        },
      },
      validateConfiguration(RAW_CONFIG),
      NOW_MS
    );
    expect(links!.containers.map(destination => destination.context.container)).toEqual([
      'api',
      'sidecar',
    ]);
    expect(new URL(links!.aggregate.cpu).searchParams.get('expression')).toContain(
      'workload="api-abc"'
    );
    expect(new URL(links!.containers[1].cpu).searchParams.get('expression')).toContain(
      'container="sidecar"'
    );
  });

  it('escapes matcher values and never treats them as syntax', () => {
    expect(
      profileExpression(
        CPU_PROFILE_TYPE,
        { cluster: 'prod', run: 'run"\\unsafe' },
        validateConfiguration(RAW_CONFIG)
      )
    ).toBe(`${CPU_PROFILE_TYPE}{cluster="prod",openplex_run_id="run\\"\\\\unsafe"}`);
  });

  it('suppresses cluster-only and malformed resource contexts', () => {
    expect(
      buildProfileLinks(
        { cluster: 'prod', kind: 'Node', jsonData: { kind: 'Node', metadata: { name: 'node-a' } } },
        validateConfiguration(RAW_CONFIG),
        NOW_MS
      )
    ).toBeNull();
    expect(
      buildProfileLinks(
        { kind: 'Pod', jsonData: { kind: 'Pod', metadata: { name: 'pod-a' } } },
        validateConfiguration(RAW_CONFIG),
        NOW_MS
      )
    ).toBeNull();
  });

  it.each([
    ['Namespace', { name: 'demo' }],
    ['Deployment', { name: 'api', namespace: 'demo' }],
    ['Pod', { name: 'api-1', namespace: 'demo' }],
    ['CronJob', { name: 'rollup', namespace: 'demo' }],
  ])('still builds links for %s', (kind, metadata) => {
    expect(
      buildProfileLinks(
        { cluster: 'prod', kind, metadata, jsonData: { kind, metadata } },
        validateConfiguration(RAW_CONFIG),
        NOW_MS
      )
    ).not.toBeNull();
  });

  it.each(['Service', 'ConfigMap'])('suppresses %s, which has no profile identity', kind => {
    expect(
      buildProfileLinks(
        {
          cluster: 'prod',
          kind,
          jsonData: { kind, metadata: { name: 'thing', namespace: 'demo' } },
        },
        validateConfiguration(RAW_CONFIG),
        NOW_MS
      )
    ).toBeNull();
  });
});
