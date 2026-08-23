import { Icon } from '@iconify/react';
import {
  ConfigStore,
  registerDetailsViewHeaderActionsProcessor,
  registerPluginSettings,
} from '@kinvolk/headlamp-plugin/lib';
import {
  IconButton,
  ListItemIcon,
  ListItemText,
  ListSubheader,
  Menu,
  MenuItem,
  Tooltip,
} from '@mui/material';
import React, { useEffect, useState } from 'react';
import type {
  KubernetesResource,
  PluginSettings,
  ProfileDestination,
  ProfileLinks,
} from './links';
import {
  buildProfileLinks,
  configurationFromSettings,
  loadConfiguration,
  PLUGIN_NAME,
} from './links';
import { SettingsForm } from './settings';
import {
  configuredLinkBuilder,
  hasAction,
  ownString,
  pluginConfigurationUrlBuilder,
  resourceParts,
  updateWhileMounted,
  withActionInserted,
} from './shared';

const METRICS_ACTION_ID = 'prom_metrics';

export const configurationUrl = pluginConfigurationUrlBuilder(PLUGIN_NAME);

const settingsStore = new ConfigStore<PluginSettings>(PLUGIN_NAME);

// A deployed config.json is authoritative. Plugin settings only apply where no
// deployment supplies one, such as desktop Headlamp.
const configuredLinks = configuredLinkBuilder(
  () =>
    loadConfiguration(configurationUrl()).catch(() =>
      configurationFromSettings(settingsStore.get())
    ),
  buildProfileLinks
);

export interface MenuScope {
  title: string;
  isPod: boolean;
}

export function menuScope(resource: KubernetesResource): MenuScope {
  const { kind, metadata } = resourceParts(resource);
  const name = ownString(metadata, 'name');
  return {
    title: [kind, name].filter(Boolean).join(' ') || 'Resource',
    isPod: kind === 'Pod',
  };
}

interface ProfileLinkEntry {
  label: string;
  href: string;
  icon: string;
}

function linkEntries(links: ProfileLinks, scope: MenuScope): ProfileLinkEntry[] {
  const entries: ProfileLinkEntry[] = [];
  const push = (destination: ProfileDestination, suffix: string) => {
    entries.push({ label: `CPU profile${suffix}`, href: destination.cpu, icon: 'mdi:chip' });
    if (destination.gpu !== undefined) {
      entries.push({
        label: `GPU profile${suffix}`,
        href: destination.gpu,
        icon: 'mdi:expansion-card',
      });
    }
  };
  // Each view offers only its merged profile. Narrowing to one pod happens by
  // opening that pod; narrowing to one container happens in Parca, which has
  // the container as a queryable label.
  if (!scope.isPod) {
    push(links.aggregate, ' — all pods');
  } else if (links.containers.length > 1) {
    push(links.aggregate, ' — all containers');
  } else {
    push(links.aggregate, '');
  }
  return entries;
}

export function ProfileLinkMenu({
  links,
  scope,
}: {
  links: ProfileLinks;
  scope: MenuScope;
}): React.ReactElement {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  return (
    <>
      <Tooltip title="Open in Parca">
        <IconButton aria-label="Open in Parca" onClick={event => setAnchor(event.currentTarget)}>
          <Icon icon="mdi:fire" width="20" />
        </IconButton>
      </Tooltip>
      <Menu anchorEl={anchor} onClose={() => setAnchor(null)} open={anchor !== null}>
        <ListSubheader>{scope.title}</ListSubheader>
        {linkEntries(links, scope).map(({ href, icon, label }) => (
          <MenuItem
            component="a"
            href={href}
            key={label}
            onClick={() => setAnchor(null)}
            rel="noopener noreferrer"
            target="_blank"
          >
            <ListItemIcon>
              <Icon icon={icon} width="20" />
            </ListItemIcon>
            <ListItemText>{label}</ListItemText>
          </MenuItem>
        ))}
      </Menu>
    </>
  );
}

export function ParcaResourceActions({
  item,
}: {
  item: KubernetesResource;
}): React.ReactElement | null {
  const [links, setLinks] = useState<ProfileLinks | null>(null);

  useEffect(() => {
    return updateWhileMounted(configuredLinks(item), setLinks);
  }, [item]);

  return links ? <ProfileLinkMenu links={links} scope={menuScope(item)} /> : null;
}

registerDetailsViewHeaderActionsProcessor({
  id: PLUGIN_NAME,
  processor: (resource, actions) => {
    if (!resource || hasAction(actions, PLUGIN_NAME)) {
      return actions;
    }
    return withActionInserted(
      actions,
      { id: PLUGIN_NAME, action: ParcaResourceActions },
      METRICS_ACTION_ID
    );
  },
});

registerPluginSettings(
  PLUGIN_NAME,
  () => {
    const settings = settingsStore.useConfig()() ?? {};
    return <SettingsForm onChange={next => settingsStore.set(next)} settings={settings} />;
  },
  false
);
