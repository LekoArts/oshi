import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export const ITEM_CARD_URI = 'ui://simkl/item-card';
export const LIBRARY_BOARD_URI = 'ui://simkl/library-board';
export const CUSTOM_LIST_URI = 'ui://simkl/custom-list';
export const CALENDAR_URI = 'ui://simkl/calendar';

/** Image hosts the apps load posters from (Simkl's recommended wsrv.nl proxy and simkl.in itself). */
const APP_IMAGE_HOSTS = ['https://wsrv.nl', 'https://simkl.in'];

// Mastra copies src/mastra/public into the build output next to the entry.
function publicPath(file: string): string {
  const candidates = [new URL(`./${file}`, import.meta.url), new URL(`../mastra/public/${file}`, import.meta.url)];
  for (const c of candidates) {
    const p = fileURLToPath(c);
    if (existsSync(p)) return p;
  }
  throw new Error(`Public asset not found: ${file}`);
}

export const logoPng = readFileSync(publicPath('logo.png'));

export function appResources() {
  const meta = { csp: { resourceDomains: APP_IMAGE_HOSTS }, prefersBorder: true };
  return {
    [ITEM_CARD_URI]: { name: 'Simkl item card', description: 'A movie, show or anime with its poster and Simkl link.', htmlPath: publicPath('apps/item-card.html'), meta },
    [LIBRARY_BOARD_URI]: { name: 'Simkl library board', description: "The user's Simkl library grouped by list.", htmlPath: publicPath('apps/library-board.html'), meta },
    [CUSTOM_LIST_URI]: { name: 'Simkl custom lists', description: 'Browse list names, counts and titles in list order.', htmlPath: publicPath('apps/library-board.html'), meta },
    [CALENDAR_URI]: { name: 'Simkl calendar', description: 'Upcoming episodes and releases by day.', htmlPath: publicPath('apps/calendar.html'), meta },
  };
}
