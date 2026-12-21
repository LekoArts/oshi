import type { RequestOptions, SimklClient } from './client';

/** Simkl static-data CDN files (data.simkl.in). Exempt from rate limits; never sent Authorization. */

export type TrendingFile = 'today_100' | 'today_500' | 'week_100' | 'week_500' | 'month_100' | 'month_500';

export function fetchTrending(client: SimklClient, file: TrendingFile, type?: 'movies' | 'tv' | 'anime', tracingContext?: RequestOptions['tracingContext']) {
  return type
    ? client.request('GET /discover/trending/{type}/{file}.json', { tracingContext, params: { type, file } })
    : client.request('GET /discover/trending/{file}.json', { tracingContext, params: { file } });
}

export function fetchDvd(client: SimklClient, file: string, tracingContext?: RequestOptions['tracingContext']) {
  return client.request('GET /discover/dvd/{file}.json', { tracingContext, params: { file } });
}

interface CalendarQuery {
  type: string;
  version?: 'v1' | 'v2';
  year?: number;
  month?: number;
}

export function fetchCalendar(client: SimklClient, { type, version = 'v2', year, month }: CalendarQuery, tracingContext?: RequestOptions['tracingContext']) {
  const monthly = year !== undefined && month !== undefined;
  if (version === 'v2') {
    return monthly
      ? client.request('GET /calendar/v2/{year}/{month}/{type}.json', { tracingContext, params: { year, month, type } })
      : client.request('GET /calendar/v2/{type}.json', { tracingContext, params: { type } });
  }
  return monthly
    ? client.request('GET /calendar/{year}/{month}/{type}.json', { tracingContext, params: { year, month, type } })
    : client.request('GET /calendar/{type}.json', { tracingContext, params: { type } });
}
