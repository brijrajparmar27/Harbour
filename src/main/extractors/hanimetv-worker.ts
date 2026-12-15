import fs from 'fs';
import path from 'path';
import { parentPort, Worker, workerData } from 'worker_threads';
import { generateHanimeSignature, runInHanimeVm, createHanimeVmContext, type HanimeVmSignature } from './hanimetv-vm';

interface WorkerRequest {
  id: string;
  op: 'signature' | 'eval_test';
  code?: string;
  timeoutMs?: number;
}

interface WorkerResponse {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

// Worker thread entry point
if (parentPort) {
  const vendorPath = String((workerData as { vendorPath?: string })?.vendorPath || '');
  let cachedVendorCode: string | null = null;

  const getVendorCode = (): string => {
    if (cachedVendorCode !== null) return cachedVendorCode;
    cachedVendorCode = fs.readFileSync(vendorPath, 'utf8');
    return cachedVendorCode;
  };

  parentPort.on('message', async (req: WorkerRequest) => {
    const respond = (res: WorkerResponse) => parentPort?.postMessage(res);
    try {
      const timeoutMs = req.timeoutMs ?? 5000;
      if (req.op === 'signature') {
        const result = await generateHanimeSignature(getVendorCode(), timeoutMs);
        respond({ id: req.id, ok: true, data: result });
      } else if (req.op === 'eval_test') {
        const vmCtx = createHanimeVmContext();
        const result = runInHanimeVm(req.code ?? '', vmCtx, timeoutMs);
        respond({ id: req.id, ok: true, data: result });
      } else {
        respond({ id: req.id, ok: false, error: `Unknown op: ${String(req.op)}` });
      }
    } catch (err) {
      respond({
        id: req.id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}

export class HanimeTvWorkerHost {
  private worker: Worker | null = null;
  private readonly workerScriptPath: string;
  private readonly vendorPath: string;
  private reqSeq = 0;
  private respawnCount = 0;

  constructor(workerScriptPath: string, vendorPath: string) {
    this.workerScriptPath = workerScriptPath;
    this.vendorPath = vendorPath;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const worker = new Worker(this.workerScriptPath, {
      workerData: { vendorPath: this.vendorPath },
    });
    worker.once('exit', () => {
      if (this.worker === worker) {
        this.worker = null;
      }
    });
    this.worker = worker;
    return worker;
  }

  getRespawnCount(): number {
    return this.respawnCount;
  }

  async generateSignature(timeoutMs = 5000): Promise<HanimeVmSignature> {
    return this.exec<HanimeVmSignature>({ op: 'signature', timeoutMs }, timeoutMs);
  }

  async evalInSandbox<T = unknown>(code: string, timeoutMs = 5000): Promise<T> {
    return this.exec<T>({ op: 'eval_test', code, timeoutMs }, timeoutMs);
  }

  private async exec<T>(
    req: Omit<WorkerRequest, 'id'>,
    timeoutMs: number
  ): Promise<T> {
    const worker = this.ensureWorker();
    const id = String(++this.reqSeq);

    return new Promise<T>((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        clearTimeout(timer);
        worker.removeListener('message', onMessage);
        worker.removeListener('error', onError);
        worker.removeListener('exit', onExit);
      };

      const respawnAndReject = async (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        await this.terminateAndReset();
        reject(err);
      };

      const timer = setTimeout(() => {
        void respawnAndReject(new Error(`HanimeTV worker timed out after ${timeoutMs}ms`));
      }, timeoutMs + 250);

      const onMessage = (msg: WorkerResponse) => {
        if (msg.id !== id) return;
        if (settled) return;
        settled = true;
        cleanup();
        if (msg.ok) {
          resolve(msg.data as T);
        } else {
          void this.terminateAndReset().finally(() => {
            reject(new Error(msg.error || 'HanimeTV VM error'));
          });
        }
      };

      const onError = (err: Error) => {
        void respawnAndReject(err);
      };

      const onExit = (code: number) => {
        void respawnAndReject(new Error(`HanimeTV worker exited unexpectedly (code=${code})`));
      };

      worker.on('message', onMessage);
      worker.once('error', onError);
      worker.once('exit', onExit);
      worker.postMessage({ ...req, id });
    });
  }

  private async terminateAndReset(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    if (w) {
      this.respawnCount += 1;
      try {
        await w.terminate();
      } catch {
        // Ignore termination errors
      }
    }
  }

  async shutdown(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    if (w) {
      try {
        await w.terminate();
      } catch {
        // Ignore
      }
    }
  }
}

export function resolveHanimeVendorPath(appPath: string, isPackaged: boolean): string {
  if (isPackaged) {
    return path.join(process.resourcesPath, 'hanimetv_vendor.js');
  }
  return path.join(appPath, 'resources', 'hanimetv_vendor.js');
}
