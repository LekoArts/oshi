import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ITEM_CARD_URI = 'ui://simkl/item-card';
export const LIBRARY_BOARD_URI = 'ui://simkl/library-board';
export const CALENDAR_URI = 'ui://simkl/calendar';

/** Image hosts the apps load posters from (Simkl's recommended wsrv.nl proxy and simkl.in itself). */
const APP_IMAGE_HOSTS = ['https://wsrv.nl', 'https://simkl.in'];

// The HTML lives in src/mastra/public/apps, which `mastra build` copies to .mastra/output/apps.
// From the bundle that is ./apps next to the entry; from source (tsx, vitest) it is ../mastra/public/apps.
function htmlPath(file: string): string {
  const candidates = [new URL(`./apps/${file}`, import.meta.url), new URL(`../mastra/public/apps/${file}`, import.meta.url)];
  for (const c of candidates) {
    const p = fileURLToPath(c);
    if (existsSync(p)) return p;
  }
  throw new Error(`MCP App HTML not found: ${file}`);
}

export function appResources() {
  const meta = { csp: { resourceDomains: APP_IMAGE_HOSTS }, prefersBorder: true };
  return {
    [ITEM_CARD_URI]: { name: 'Simkl item card', description: 'A movie, show or anime with its poster and Simkl link.', htmlPath: htmlPath('item-card.html'), meta },
    [LIBRARY_BOARD_URI]: { name: 'Simkl library board', description: "The user's Simkl library grouped by list.", htmlPath: htmlPath('library-board.html'), meta },
    [CALENDAR_URI]: { name: 'Simkl calendar', description: 'Upcoming episodes and releases by day.', htmlPath: htmlPath('calendar.html'), meta },
  };
}
