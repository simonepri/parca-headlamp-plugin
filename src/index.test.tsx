import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { configurationUrl, ParcaResourceActions, ProfileLinkMenu } from './index';

vi.mock('@kinvolk/headlamp-plugin/lib', () => ({
  ConfigStore: class {
    get() {
      return {};
    }
    set() {}
    useConfig() {
      return () => ({});
    }
  },
  registerDetailsViewHeaderActionsProcessor: vi.fn(),
  registerPluginSettings: vi.fn(),
}));

describe('Headlamp integration', () => {
  const links = (containers: string[]) => ({
    aggregate: {
      context: { cluster: 'prod' },
      cpu: 'https://parca.example.com/?profile=cpu',
      gpu: 'https://parca.example.com/?profile=gpu',
    },
    containers: containers.map(container => ({
      context: { cluster: 'prod', container },
      cpu: `https://parca.example.com/?profile=${container}-cpu`,
    })),
  });

  it('renders external menu links with opener isolation and no embedded content', () => {
    render(
      <ProfileLinkMenu links={links(['api', 'sidecar'])} scope={{ title: 'Pod api-1', isPod: true }} />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open in Parca' }));
    expect(screen.getByText('Pod api-1')).toBeTruthy();
    const items = screen.getAllByRole('menuitem');
    expect(items.map(item => item.textContent)).toEqual([
      'CPU profile — all containers',
      'GPU profile — all containers',
    ]);
    for (const item of items) {
      expect(item.getAttribute('target')).toBe('_blank');
      expect(item.getAttribute('rel')).toBe('noopener noreferrer');
      expect(item.getAttribute('href')).toContain('parca.example.com');
    }
    expect(document.querySelector('iframe')).toBeNull();
  });

  it('offers only the merged profile on workload views', () => {
    render(
      <ProfileLinkMenu
        links={links(['api', 'sidecar'])}
        scope={{ title: 'Deployment checkout-api', isPod: false }}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open in Parca' }));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      'CPU profile — all pods',
      'GPU profile — all pods',
    ]);
  });

  it('drops the container qualifier for a single-container pod', () => {
    render(<ProfileLinkMenu links={links(['api'])} scope={{ title: 'Pod api-1', isPod: true }} />);

    fireEvent.click(screen.getByRole('button', { name: 'Open in Parca' }));
    expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
      'CPU profile',
      'GPU profile',
    ]);
  });

  it('resolves immutable config under the Headlamp application base', () => {
    expect(configurationUrl({ origin: 'https://headlamp.example.com' }, '/headlamp/')).toBe(
      'https://headlamp.example.com/headlamp/static-plugins/parca-profile-links/config.json'
    );
  });

  it('renders no actions when configuration JSON is malformed', async () => {
    const fetcher = vi.fn(async () => new Response('{', { status: 200 }));
    vi.stubGlobal('fetch', fetcher);
    render(
      <ParcaResourceActions
        item={{
          cluster: 'worker-a',
          kind: 'Pod',
          metadata: { name: 'pod-a', namespace: 'research' },
        }}
      />
    );

    await waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button', { name: 'Open in Parca' })).toBeNull();
    vi.unstubAllGlobals();
  });
});
