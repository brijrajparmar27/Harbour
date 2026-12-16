import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';

// Mock 'electron' module before importing main modules
const origLoad = (Module as unknown as { _load: (...args: unknown[]) => unknown })._load;
(Module as unknown as { _load: (...args: unknown[]) => unknown })._load = function (
  request: string,
  parent: unknown,
  isMain: boolean
) {
  if (request === 'electron') {
    return {
      app: {
        isReady: () => false,
        getPath: () => os.tmpdir(),
        getAppPath: () => process.cwd(),
        isPackaged: false,
      },
      session: {
        defaultSession: {
          resolveProxy: async () => 'DIRECT',
        },
      },
      protocol: {
        handle: () => {},
        registerSchemesAsPrivileged: () => {},
      },
      net: {
        fetch: fetch,
      },
    };
  }
  return origLoad.call(this, request, parent, isMain);
};

import { closeDatabase, initDatabase } from '../src/main/db/sqlite';
import {
  MAX_CONCURRENT_FILES,
  QueueManager,
  resolveContainedSubDir,
  sanitizeSubDir,
} from '../src/main/jobs/queue-manager';
import { buildMediaUrl, handleMediaRequest, parseMediaUrl } from '../src/main/media/media-protocol';
import { buildThumbUrl, parseThumbUrl } from '../src/main/media/thumb-protocol';
import { parseElectronProxyString } from '../src/main/sidecar/supervisor';
import type { DownloadEnqueueItem } from '../src/shared/ipc';

async function run(): Promise<void> {
  // 1. Test sanitizeSubDir & strict containment
  assert.equal(sanitizeSubDir('../evil'), '__evil');
  assert.equal(sanitizeSubDir('a/b\\c'), 'a_b_c');
  assert.equal(sanitizeSubDir('CON'), '_CON');
  assert.equal(sanitizeSubDir('COM1'), '_COM1');
  assert.equal(sanitizeSubDir('nul.txt'), '_nul.txt');
  assert.equal(sanitizeSubDir('Folder Name...  '), 'Folder Name');
  assert.ok(sanitizeSubDir('x'.repeat(150)).length <= 100);

  const baseDir = path.join(os.tmpdir(), 'harbour-dest-test');
  const resolvedAlbum = resolveContainedSubDir(baseDir, '../evil/../../etc', 'albums');
  assert.ok(resolvedAlbum.startsWith(path.join(path.resolve(baseDir), 'albums') + path.sep));
  assert.equal(path.dirname(resolvedAlbum), path.join(path.resolve(baseDir), 'albums'));
  const resolvedVideo = resolveContainedSubDir(baseDir, undefined, 'videos');
  assert.equal(resolvedVideo, path.join(path.resolve(baseDir), 'videos'));

  // 2. Test system proxy parser
  assert.equal(parseElectronProxyString('PROXY 127.0.0.1:8080; DIRECT'), 'http://127.0.0.1:8080');
  assert.equal(parseElectronProxyString('SOCKS5 10.0.0.1:1080'), 'socks5h://10.0.0.1:1080');
  assert.equal(parseElectronProxyString('DIRECT'), '');

  // 3. Test thumb:// referer encoding & media:// streaming > 1MB
  const thumbUrl = buildThumbUrl('https://cdn.erome.com/t.jpg', 'erome', 'https://www.erome.com/a/abc');
  const parsedThumb = parseThumbUrl(thumbUrl);
  assert.ok(parsedThumb);
  assert.equal(parsedThumb.targetUrl, 'https://cdn.erome.com/t.jpg');
  assert.equal(parsedThumb.referer, 'https://www.erome.com/a/abc');

  const bigBody = Buffer.alloc(1_200_000, 0x42);
  let seenAuth = '';
  let seenReferer = '';
  const server = http.createServer((req, res) => {
    seenAuth = String(req.headers.authorization || '');
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    seenReferer = u.searchParams.get('referer') || '';
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': String(bigBody.length),
    });
    res.end(bigBody);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  try {
    const mediaUrl = buildMediaUrl('https://cdn.erome.com/big.jpg', 'https://www.erome.com/a/abc');
    const parsedMedia = parseMediaUrl(mediaUrl);
    assert.ok(parsedMedia);
    assert.equal(parsedMedia.referer, 'https://www.erome.com/a/abc');

    const req = new Request(mediaUrl);
    const resp = await handleMediaRequest(req, {
      getPort: () => port,
      getAuthToken: () => 'tok-123',
    });
    assert.equal(resp.status, 200);
    assert.equal(seenAuth, 'Bearer tok-123');
    assert.equal(seenReferer, 'https://www.erome.com/a/abc');
    const outBuf = Buffer.from(await resp.arrayBuffer());
    assert.equal(outBuf.length, bigBody.length);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // 4. Test atomic batch enqueue + dual-lane concurrency in QueueManager
  const tmpDbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harbour-qm-'));
  try {
    initDatabase(tmpDbDir);

    const ipcEvents: Array<{ channel: string; payload: unknown }> = [];
    const dispatchedCommands: Array<{ cmd: string; job: Record<string, unknown> }> = [];

    const fakeWin = {
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, payload: unknown) => {
          ipcEvents.push({ channel, payload });
        },
      },
    };
    const fakeSupervisor = {
      getWsClient: () => ({
        isConnected: () => true,
        sendCommand: async (payload: { cmd: string; job: Record<string, unknown> }) => {
          dispatchedCommands.push(payload);
          return {};
        },
      }),
      replaySyncConfig: async () => {},
    };

    const qm = new QueueManager({
      supervisor: fakeSupervisor as never,
      hanimeWorker: {} as never,
      getMainWindow: () => fakeWin as never,
      defaultDestDir: path.join(tmpDbDir, 'downloads'),
    });

    const items: DownloadEnqueueItem[] = [];
    for (let i = 0; i < 2; i += 1) {
      items.push({
        url: `https://jable.tv/videos/jav-${i}/`,
        title: `jav_${i}.mp4`,
        site_name: 'JableTV',
      });
    }
    for (let i = 0; i < 3; i += 1) {
      items.push({
        url: `https://v1.erome.com/vid_${i}.mp4`,
        title: `vid_${i}.mp4`,
        site_name: 'Erome',
        bucket: 'albums',
        sub_dir: '../Album: One',
        mode: 'mp4_range',
        resolved_url: `https://v1.erome.com/vid_${i}.mp4`,
        headers: { Referer: 'https://www.erome.com/a/xyz' },
        extension: '.mp4',
      });
    }
    for (let i = 0; i < 20; i += 1) {
      items.push({
        url: `https://cdn.erome.com/img_${i}.jpg`,
        title: `img_${i}.jpg`,
        site_name: 'Erome',
        bucket: 'albums',
        sub_dir: '../Album: One',
        mode: 'direct_file',
        resolved_url: `https://cdn.erome.com/img_${i}.jpg`,
        headers: { Referer: 'https://www.erome.com/a/xyz' },
        extension: '.jpg',
      });
    }

    const res = qm.enqueue(items);
    assert.equal(res.enqueued.length, 25);
    assert.equal(res.rejected.length, 0);

    // Wait a microtask for async dispatchJob commands
    await new Promise((r) => setTimeout(r, 25));

    const batchEvents = ipcEvents.filter((e) => e.channel === 'downloads:batchChanged');
    assert.equal(batchEvents.length, 1, 'Expected exactly 1 batchChanged IPC event');
    assert.equal((batchEvents[0].payload as unknown[]).length, 25);

    const videoDispatched = dispatchedCommands.filter((c) => c.job.mode !== 'direct_file');
    const fileDispatched = dispatchedCommands.filter((c) => c.job.mode === 'direct_file');
    assert.equal(videoDispatched.length, 3, 'Expected 3 video jobs dispatched up to video cap');
    assert.equal(
      fileDispatched.length,
      MAX_CONCURRENT_FILES,
      `Expected ${MAX_CONCURRENT_FILES} direct_file jobs dispatched concurrently on file lane`
    );

    // Verify JAV goes to /videos and Erome goes to /albums/<album_title>
    for (const c of dispatchedCommands) {
      const dest = String(c.job.dest_dir);
      const url = String(c.job.page_url);
      if (url.includes('jable.tv')) {
        assert.equal(dest, path.join(tmpDbDir, 'downloads', 'videos'));
      } else {
        assert.ok(dest.startsWith(path.join(tmpDbDir, 'downloads', 'albums') + path.sep));
      }
      assert.ok(!dest.includes('..'));
    }

    console.log('ALL_MAIN_VERIFICATIONS_PASSED');
  } finally {
    closeDatabase();
    fs.rmSync(tmpDbDir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
