import vm from 'vm';
import { webcrypto } from 'crypto';

export interface HanimeVmSignature {
  ssignature: string;
  stime: string;
  elapsedMs: number;
}

export interface HanimeVmContext {
  context: vm.Context;
  mockWindow: Record<string, unknown>;
}

const DEFAULT_TIMEOUT_MS = 5000;

export function createHanimeVmContext(): HanimeVmContext {
  const eventListeners: Record<string, Array<(evt: unknown) => void>> = {};

  class CustomEventStub {
    type: string;
    detail: unknown;
    constructor(type: string, init: { detail?: unknown } = {}) {
      this.type = type;
      this.detail = init.detail ?? null;
    }
  }

  class EventStub {
    type: string;
    constructor(type: string) {
      this.type = type;
    }
  }

  const locationStub = {
    hostname: 'hanime.tv',
    href: 'https://hanime.tv',
    pathname: '/',
    protocol: 'https:',
    search: '',
    origin: 'https://hanime.tv',
    host: 'hanime.tv',
  };

  const mockWindow: Record<string, unknown> = {
    crypto: webcrypto,
    addEventListener(event: string, fn: (evt: unknown) => void) {
      if (!eventListeners[event]) eventListeners[event] = [];
      eventListeners[event].push(fn);
    },
    removeEventListener() {},
    dispatchEvent(evt: { type: string }) {
      const list = eventListeners[evt.type] || [];
      for (const fn of list) {
        fn(evt);
      }
    },
    btoa(str: string) {
      return Buffer.from(str, 'binary').toString('base64');
    },
    atob(b64: string) {
      return Buffer.from(b64, 'base64').toString('binary');
    },
    TextEncoder,
    TextDecoder,
    location: locationStub,
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
    },
    navigator: {
      userAgent:
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      language: 'en-US',
      languages: ['en-US', 'en'],
      platform: 'Win32',
    },
    innerWidth: 1920,
    innerHeight: 950,
    outerWidth: 1920,
    outerHeight: 1040,
    devicePixelRatio: 1,
    document: {
      documentElement: { style: { setProperty() {} }, setAttribute() {} },
      addEventListener() {},
      removeEventListener() {},
      cookie: '',
      location: { ...locationStub },
      referrer: '',
      title: 'hanime.tv',
    },
    localStorage: { getItem: () => null, setItem() {} },
    sessionStorage: { getItem: () => null, setItem() {} },
    history: { length: 1 },
    CustomEvent: CustomEventStub,
    Event: EventStub,
    setTimeout,
    clearTimeout,
  };

  mockWindow.window = mockWindow;
  mockWindow.self = mockWindow;
  mockWindow.top = mockWindow;
  mockWindow.parent = mockWindow;

  const sandbox: Record<string, unknown> = {
    ...mockWindow,
    globalThis: mockWindow,
    // Explicitly block Node.js globals inside the VM sandbox.
    require: undefined,
    process: undefined,
    module: undefined,
    exports: undefined,
    fs: undefined,
    child_process: undefined,
    Buffer: undefined,
    __filename: undefined,
    __dirname: undefined,
  };

  const context = vm.createContext(sandbox, {
    codeGeneration: { strings: true, wasm: true },
  });
  return { context, mockWindow };
}

export function runInHanimeVm(
  code: string,
  vmCtx: HanimeVmContext,
  timeoutMs = DEFAULT_TIMEOUT_MS
): unknown {
  return vm.runInContext(code, vmCtx.context, {
    timeout: timeoutMs,
    breakOnSigint: true,
  });
}

export async function generateHanimeSignature(
  vendorCode: string,
  timeoutMs = DEFAULT_TIMEOUT_MS
): Promise<HanimeVmSignature> {
  const started = performance.now();
  const vmCtx = createHanimeVmContext();

  runInHanimeVm(vendorCode, vmCtx, timeoutMs);

  const deadline = started + timeoutMs;
  while (performance.now() < deadline) {
    runInHanimeVm(`window.dispatchEvent(new CustomEvent('e'));`, vmCtx, timeoutMs);
    const ssignature = String(vmCtx.mockWindow.ssignature || '');
    const stime = String(vmCtx.mockWindow.stime || '');
    if (ssignature && stime) {
      return {
        ssignature,
        stime,
        elapsedMs: Math.round(performance.now() - started),
      };
    }
    await new Promise((r) => setTimeout(r, 10));
  }

  throw new Error('HanimeTV vendor script did not produce ssignature/stime');
}
