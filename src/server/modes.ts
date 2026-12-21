export type Mode = 'read' | 'write' | 'write-unconfirmed';

export const MODES: Record<Mode, { serverId: string; scope: 'simkl.read' | 'simkl.write'; label: string }> = {
  read: { serverId: 'simkl', scope: 'simkl.read', label: 'Read-only access to your Simkl library' },
  write: {
    serverId: 'simkl-write',
    scope: 'simkl.write',
    label: 'Read and change your Simkl library, confirming every change',
  },
  'write-unconfirmed': {
    serverId: 'simkl-write-unconfirmed',
    scope: 'simkl.write',
    label: 'Read and change your Simkl library without confirmation from this server',
  },
};

const ALL_MODES = Object.keys(MODES) as Mode[];

export function parseEnabledModes(value: string | undefined): Mode[] {
  if (!value?.trim()) return [...ALL_MODES];
  const modes = value.split(',').map(m => m.trim()).filter(Boolean);
  for (const m of modes) {
    if (!(m in MODES)) throw new Error(`ENABLED_MODES contains unknown mode "${m}" (allowed: ${ALL_MODES.join(', ')})`);
  }
  return modes as Mode[];
}

export function modeForServerId(serverId: string): Mode | undefined {
  return ALL_MODES.find(m => MODES[m].serverId === serverId);
}

export const mcpPath = (serverId: string) => `/api/mcp/${serverId}/mcp`;
export const prmPath = (serverId: string) => `/.well-known/oauth-protected-resource${mcpPath(serverId)}`;

export function requirePublicBaseUrl(value: string | undefined): string {
  if (!value) throw new Error('PUBLIC_BASE_URL is required (e.g. http://localhost:4111)');
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('PUBLIC_BASE_URL must be http(s)');
  return url.origin;
}
