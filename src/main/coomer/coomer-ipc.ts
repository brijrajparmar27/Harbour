import type { IpcMain } from 'electron';
import type {
  CoomerCreatorsResult,
  CoomerPostDetail,
  CoomerPostsResult,
} from '../../shared/ipc';
import { buildMediaUrl } from '../media/media-protocol';
import { buildThumbUrl } from '../media/thumb-protocol';
import type { SidecarSupervisor } from '../sidecar/supervisor';

interface RegisterCoomerIpcDeps {
  ipcMain: IpcMain;
  getSupervisor: () => SidecarSupervisor | null;
  runWithCfRetry: <T>(targetUrl: string, fn: () => Promise<T>) => Promise<T>;
}

const COOMER_REFERER = 'https://coomer.st/';

function mapCreatorsThumbs(res: CoomerCreatorsResult): CoomerCreatorsResult {
  return {
    ...res,
    items: res.items.map((creator) => ({
      ...creator,
      avatar: creator.avatar ? buildThumbUrl(creator.avatar, 'coomer', COOMER_REFERER) : '',
    })),
  };
}

function mapPostsThumbs(res: CoomerPostsResult): CoomerPostsResult {
  return {
    ...res,
    creator: res.creator
      ? {
          ...res.creator,
          avatar: res.creator.avatar
            ? buildThumbUrl(res.creator.avatar, 'coomer', COOMER_REFERER)
            : '',
        }
      : undefined,
    items: res.items.map((post) => ({
      ...post,
      thumbnail: post.thumbnail ? buildThumbUrl(post.thumbnail, 'coomer', COOMER_REFERER) : '',
    })),
  };
}

export function registerCoomerIpcHandlers(deps: RegisterCoomerIpcDeps): void {
  const { ipcMain, getSupervisor, runWithCfRetry } = deps;

  ipcMain.handle(
    'coomer:creators',
    async (
      _event,
      args: {
        query?: string;
        service?: string;
        sort?: string;
        page?: number;
        limit?: number;
      } = {}
    ): Promise<CoomerCreatorsResult> => {
      const supervisor = getSupervisor();
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const res = await runWithCfRetry(COOMER_REFERER, () =>
        supervisor.getWsClient().sendCommand<CoomerCreatorsResult>(
          {
            cmd: 'coomer.creators',
            query: args.query || '',
            service: args.service || '',
            sort: args.sort || 'favorited',
            page: Math.max(1, args.page || 1),
            limit: args.limit || 40,
          },
          45_000
        )
      );
      return mapCreatorsThumbs(res);
    }
  );

  ipcMain.handle(
    'coomer:posts',
    async (
      _event,
      args: { service?: string; user?: string; query?: string; page?: number } = {}
    ): Promise<CoomerPostsResult> => {
      const supervisor = getSupervisor();
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const service = (args.service || '').trim();
      const user = (args.user || '').trim();
      const targetUrl =
        service && user
          ? `https://coomer.st/${encodeURIComponent(service)}/user/${encodeURIComponent(user)}`
          : COOMER_REFERER;
      const res = await runWithCfRetry(targetUrl, () =>
        supervisor.getWsClient().sendCommand<CoomerPostsResult>({
          cmd: 'coomer.posts',
          service: service || undefined,
          user: user || undefined,
          query: args.query || '',
          page: Math.max(1, args.page || 1),
        })
      );
      return mapPostsThumbs(res);
    }
  );

  ipcMain.handle(
    'coomer:post',
    async (
      _event,
      args: { service: string; user: string; postId: string }
    ): Promise<CoomerPostDetail> => {
      const supervisor = getSupervisor();
      if (!supervisor) throw new Error('Sidecar supervisor not initialized');
      const service = (args.service || '').trim();
      const user = (args.user || '').trim();
      const postId = (args.postId || '').trim();
      const targetUrl = `https://coomer.st/${encodeURIComponent(service)}/user/${encodeURIComponent(user)}/post/${encodeURIComponent(postId)}`;
      const raw = await runWithCfRetry(targetUrl, () =>
        supervisor.getWsClient().sendCommand<
          Omit<CoomerPostDetail, 'items'> & {
            items: Array<Omit<CoomerPostDetail['items'][number], 'media_src'>>;
          }
        >({
          cmd: 'coomer.post',
          service,
          user,
          post_id: postId,
        })
      );
      return {
        ...raw,
        items: raw.items.map((item) => ({
          ...item,
          thumbnail: item.thumbnail
            ? buildThumbUrl(item.thumbnail, 'coomer', item.referer || raw.url)
            : '',
          media_src:
            item.kind === 'image'
              ? buildMediaUrl(item.url, item.referer || raw.url, 'coomer')
              : '',
        })),
      };
    }
  );
}
