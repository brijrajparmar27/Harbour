import WebSocket from 'ws';
import crypto from 'crypto';
import type { ErrorCode, SidecarCommand, SidecarEvent } from '../../shared/ws-protocol';

export class SidecarError extends Error {
  readonly errorCode: ErrorCode;
  readonly host?: string;

  constructor(errorCode: ErrorCode, message: string, host?: string) {
    super(`${errorCode}: ${message}`);
    this.name = 'SidecarError';
    this.errorCode = errorCode;
    this.host = host;
  }
}

interface PendingRequest {
  resolve: (data: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class SidecarWsClient {
  private ws: WebSocket | null = null;
  private pending = new Map<string, PendingRequest>();
  private onUnexpectedClose?: (code: number, reason: string) => void;
  private onEvent?: (event: SidecarEvent) => void;

  constructor(onUnexpectedClose?: (code: number, reason: string) => void) {
    this.onUnexpectedClose = onUnexpectedClose;
  }

  setEventHandler(handler: (event: SidecarEvent) => void): void {
    this.onEvent = handler;
  }

  connect(port: number, authToken: string, timeoutMs = 5000): Promise<void> {
    this.disconnect();

    return new Promise((resolve, reject) => {
      const url = `ws://127.0.0.1:${port}/ws`;
      const ws = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${authToken}`,
        },
        handshakeTimeout: timeoutMs,
      });

      let settled = false;

      const onOpen = () => {
        if (settled) return;
        settled = true;
        this.ws = ws;
        resolve();
      };

      const onError = (err: Error) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      };

      const onClose = (code: number, reasonBuf: Buffer) => {
        const reason = reasonBuf.toString('utf8');
        if (!settled) {
          settled = true;
          reject(new Error(`WebSocket closed before open (code=${code}, reason=${reason})`));
          return;
        }
        if (this.ws === ws) {
          this.ws = null;
          this.rejectAllPending(new Error(`WebSocket closed (code=${code})`));
          this.onUnexpectedClose?.(code, reason);
        }
      };

      const onMessage = (raw: WebSocket.RawData) => {
        try {
          const msg = JSON.parse(raw.toString('utf8')) as SidecarEvent;
          if (msg.type === 'response') {
            const req = this.pending.get(msg.id);
            if (!req) return;
            this.pending.delete(msg.id);
            clearTimeout(req.timer);
            if (msg.ok) {
              req.resolve(msg.data);
            } else {
              req.reject(new SidecarError(msg.error_code, msg.message, msg.host));
            }
          } else {
            this.onEvent?.(msg);
          }
        } catch (err) {
          console.error('[ws-client] Failed to parse sidecar message:', err);
        }
      };

      ws.once('open', onOpen);
      ws.on('error', onError);
      ws.on('close', onClose);
      ws.on('message', onMessage);
    });
  }

  sendCommand<T = unknown>(
    cmd: SidecarCommand extends infer C ? (C extends { id: string } ? Omit<C, 'id'> : never) : never,
    timeoutMs = 20000
  ): Promise<T> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('Sidecar WebSocket is not connected'));
    }

    const id = crypto.randomUUID();
    const payload = { ...cmd, id } as SidecarCommand;

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Sidecar command '${payload.cmd}' timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      this.pending.set(id, {
        resolve: resolve as (data: unknown) => void,
        reject,
        timer,
      });

      this.ws!.send(JSON.stringify(payload), (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  disconnect(): void {
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      oldWs.removeAllListeners();
      if (oldWs.readyState === WebSocket.OPEN || oldWs.readyState === WebSocket.CONNECTING) {
        oldWs.terminate();
      }
    }
    this.rejectAllPending(new Error('Sidecar WebSocket disconnected'));
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer);
      req.reject(err);
      this.pending.delete(id);
    }
  }
}
