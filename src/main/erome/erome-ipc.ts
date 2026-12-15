import type { IpcMain } from 'electron';
import type { BrowseResult, EromeAlbum, EromeBrowseResult } from '../../shared/ipc';
import { getBrowseCache, setBrowseCache } from '../db/repositories';
import { buildMediaUrl, registerMediaProtocol } from '../media/media-protocol';
import { buildThumbUrl } from '../media/thumb-protocol';
import type { SidecarSupervisor } from '../sidecar/supervisor';

interface RegisterEromeIpcDeps {
  ipcMain: IpcMain;
  getSupervisor: () => SidecarSupervisor | null;
  runWithCfRetry: <T>(targetUrl: string, fn: () => Promise<T>) => Promise<T>;
}

function mapFeedCardThumbs(res: EromeBrowseResult): EromeBrowseResult {
  const referer = res.url || 'https://www.erome.com/';
  return {
    ...res,
    items: res.items.map((card) => ({
      ...card,
      thumbnail: card.thumbnail ? buildThumbUrl(card.thumbnail, 'erome', referer) : '',
    })),
  };
}

export function registerEromeIpcHandlers(deps: RegisterEromeIpcDeps): void {
  const { ipcMain, getSupervisor, runWithCfRetry } = deps;

  registerMediaProtocol({
    getPort: () => getSupervisor()?.getStatus().port ?? null,
    getAuthToken: () => getSupervisor()?.getAuthToken() ?? '',
  });

  ipcMain.handle('erome:fetchAlbum', async (_event, url: string): Promise<EromeAlbum> => {
    const supervisor = getSupervisor();
    if (!supervisor) throw new Error('Sidecar supervisor not initialized');
    const targetUrl = (url || '').trim();
    const raw = await runWithCfRetry(targetUrl, () =>
      supervisor.getWsClient().sendCommand<
        Omit<EromeAlbum, 'items'> & {
          items: Array<Omit<EromeAlbum['items'][number], 'media_src'>>;
        }
      >({
        cmd: 'erome.album',
        url: targetUrl,
      })
    );
    return {
      ...raw,
      cover: raw.cover ? buildThumbUrl(raw.cover, 'erome', raw.url) : '',
      items: raw.items.map((item) => ({
        ...item,
        thumbnail:
          item.kind === 'video' && item.thumbnail
            ? buildThumbUrl(item.thumbnail, 'erome', raw.url)
            : '',
        media_src:
          item.kind === 'image' ? buildMediaUrl(item.url, item.referer || raw.url) : '',
      })),
    };
  });

  ipcMain.handle(
    'erome:browse',
    async (
      _event,
      args: { url?: string; page?: number; forceRefresh?: boolean }
    ): Promise<EromeBrowseResult> => {
      const supervisor = getSupervisor();
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const url = (args.url || 'https://www.erome.com/explore').trim();
      const page = Math.max(1, args.page || 1);
      const cacheKey = `erome:browse:${url}:${page}`;

      if (!args.forceRefresh) {
        const cached = getBrowseCache(cacheKey);
        if (cached && !cached.isStale) {
          return mapFeedCardThumbs(cached.result as unknown as EromeBrowseResult);
        }
      }

      const fresh = await runWithCfRetry(url, () =>
        supervisor.getWsClient().sendCommand<EromeBrowseResult>({
          cmd: 'erome.browse',
          url,
          page,
        })
      );

      setBrowseCache(cacheKey, fresh as unknown as BrowseResult, 5 * 60 * 1000);
      return mapFeedCardThumbs(fresh);
    }
  );

  ipcMain.handle(
    'erome:search',
    async (_event, args: { query: string; page?: number }): Promise<EromeBrowseResult> => {
      const supervisor = getSupervisor();
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const query = (args.query || '').trim();
      const page = Math.max(1, args.page || 1);
      if (!query) {
        return { url: '', page, query: '', items: [], has_more: false };
      }
      const fallbackUrl = `https://www.erome.com/search?q=${encodeURIComponent(query)}`;
      const res = await runWithCfRetry(fallbackUrl, () =>
        supervisor.getWsClient().sendCommand<EromeBrowseResult>({
          cmd: 'erome.search',
          query,
          page,
        })
      );
      return mapFeedCardThumbs(res);
    }
  );
}
