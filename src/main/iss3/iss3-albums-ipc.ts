import type { IpcMain } from 'electron';
import type { BrowseResult, EromeAlbum, EromeBrowseResult } from '../../shared/ipc';
import { getBrowseCache, setBrowseCache } from '../db/repositories';
import { buildMediaUrl } from '../media/media-protocol';
import { buildThumbUrl } from '../media/thumb-protocol';
import type { SidecarSupervisor } from '../sidecar/supervisor';

interface RegisterIss3AlbumsIpcDeps {
  ipcMain: IpcMain;
  getSupervisor: () => SidecarSupervisor | null;
  runWithCfRetry: <T>(targetUrl: string, fn: () => Promise<T>) => Promise<T>;
}

const DEFAULT_FEED_URL = 'https://www.indiansexstories3.com/category/indian-sex-photos/';
const HTTP_SITE_KEY = 'indiansexstories3';

function mapFeedCardThumbs(res: EromeBrowseResult): EromeBrowseResult {
  const referer = res.url || 'https://www.indiansexstories3.com/';
  return {
    ...res,
    items: res.items.map((card) => ({
      ...card,
      thumbnail: card.thumbnail ? buildThumbUrl(card.thumbnail, HTTP_SITE_KEY, referer) : '',
    })),
  };
}

export function registerIss3AlbumsIpcHandlers(deps: RegisterIss3AlbumsIpcDeps): void {
  const { ipcMain, getSupervisor, runWithCfRetry } = deps;

  ipcMain.handle('iss3Albums:fetchAlbum', async (_event, url: string): Promise<EromeAlbum> => {
    const supervisor = getSupervisor();
    if (!supervisor) throw new Error('Sidecar supervisor not initialized');
    const targetUrl = (url || '').trim();
    const raw = await runWithCfRetry(targetUrl, () =>
      supervisor.getWsClient().sendCommand<
        Omit<EromeAlbum, 'items'> & {
          items: Array<Omit<EromeAlbum['items'][number], 'media_src'>>;
        }
      >({
        cmd: 'iss3_albums.album',
        url: targetUrl,
      })
    );
    return {
      ...raw,
      cover: raw.cover ? buildThumbUrl(raw.cover, HTTP_SITE_KEY, raw.url) : '',
      items: raw.items.map((item) => ({
        ...item,
        thumbnail: '',
        media_src: buildMediaUrl(item.url, item.referer || raw.url, HTTP_SITE_KEY),
      })),
    };
  });

  ipcMain.handle(
    'iss3Albums:browse',
    async (
      _event,
      args: { url?: string; page?: number; forceRefresh?: boolean }
    ): Promise<EromeBrowseResult> => {
      const supervisor = getSupervisor();
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const url = (args.url || DEFAULT_FEED_URL).trim();
      const page = Math.max(1, args.page || 1);
      const cacheKey = `iss3_albums:browse:${url}:${page}`;

      if (!args.forceRefresh) {
        const cached = getBrowseCache(cacheKey);
        if (cached && !cached.isStale) {
          return mapFeedCardThumbs(cached.result as unknown as EromeBrowseResult);
        }
      }

      const fresh = await runWithCfRetry(url, () =>
        supervisor.getWsClient().sendCommand<EromeBrowseResult>({
          cmd: 'iss3_albums.browse',
          url,
          page,
        })
      );

      setBrowseCache(cacheKey, fresh as unknown as BrowseResult, 5 * 60 * 1000);
      return mapFeedCardThumbs(fresh);
    }
  );

  ipcMain.handle(
    'iss3Albums:search',
    async (_event, args: { query: string; page?: number }): Promise<EromeBrowseResult> => {
      const supervisor = getSupervisor();
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const query = (args.query || '').trim();
      const page = Math.max(1, args.page || 1);
      if (!query) {
        return { url: '', page, query: '', items: [], has_more: false };
      }
      const fallbackUrl = `${DEFAULT_FEED_URL}?s=${encodeURIComponent(query)}`;
      const res = await runWithCfRetry(fallbackUrl, () =>
        supervisor.getWsClient().sendCommand<EromeBrowseResult>({
          cmd: 'iss3_albums.search',
          query,
          page,
        })
      );
      return mapFeedCardThumbs(res);
    }
  );
}
