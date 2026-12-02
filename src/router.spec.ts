import EventEmitter from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';

import express, { type Express, type Request, type Response } from 'express';
import { StatusCodes } from 'http-status-codes';
import repeat from 'lodash/repeat.js';
import times from 'lodash/times.js';
import nock from 'nock';
import request from 'supertest';
import { Agent, MockAgent, type MockPool } from 'undici';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  type Mock,
  type MockInstance,
  test,
  vi
} from 'vitest';

import { PayloadTooLargeError } from './proxy-client';
import Middleware, { inspectGraphQL, isGraphQLMutation } from './router';

let app: Express;

const FAKE_TOKEN = repeat('t', 40);
const SECOND_TOKEN = `${repeat('u', 39)}1`;

const RATE_LIMIT_RESOURCES = {
  core: { limit: 5000, remaining: 4000, reset: 2000000000 },
  search: { limit: 30, remaining: 25, reset: 2000000000 },
  code_search: { limit: 10, remaining: 8, reset: 2000000000 },
  graphql: { limit: 5000, remaining: 4500, reset: 2000000000 }
};

function rateLimitResponse(
  resources: unknown = RATE_LIMIT_RESOURCES,
  status = StatusCodes.OK
): globalThis.Response {
  return {
    status,
    json: async () => ({ resources })
  } as unknown as globalThis.Response;
}

function accountResponse(
  id: number,
  login: string,
  status = StatusCodes.OK,
  headers: Record<string, string> = {}
): globalThis.Response {
  return {
    status,
    headers: new Headers(headers),
    json: async () => ({ id, login })
  } as unknown as globalThis.Response;
}

/**
 * Spy on fetch: `/user` answers one distinct account per token (or `accountFor`), every other
 * URL is delegated to the returned `fetch` mock so tests can count rate-limit calls only.
 */
function spyOnGitHubFetch(
  accountFor: (token: string) => globalThis.Response | Promise<globalThis.Response> = (token) =>
    accountResponse(token.charCodeAt(0) * 1000 + token.charCodeAt(39), `user-${token.slice(-4)}`)
): { fetch: Mock<typeof globalThis.fetch>; spy: MockInstance<typeof globalThis.fetch> } {
  const rateLimitFetch = vi.fn<typeof globalThis.fetch>();
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    if (!String(input).endsWith('/user')) return rateLimitFetch(input, init);
    const authorization = (init?.headers as Record<string, string>).authorization;
    return accountFor(authorization.replace('token ', ''));
  });
  return { fetch: rateLimitFetch, spy };
}

describe('Middleware constructor and methods', () => {
  beforeAll(() => {
    nock('https://api.github.com', { allowUnmocked: false })
      .get('/rate_limit')
      .reply(StatusCodes.OK, {
        resources: {
          core: { limit: 5000, remaining: 5000, reset: Date.now() + 60 * 60 },
          search: { limit: 30, remaining: 30, reset: Date.now() + 60 * 60 },
          code_search: { limit: 10, remaining: 10, reset: Date.now() + 60 * 60 },
          graphql: { limit: 5000, remaining: 5000, reset: Date.now() + 60 * 60 }
        }
      })
      .persist();
  });

  afterAll(() => {
    nock.cleanAll();
    nock.restore();
  });

  test('it should throw an error if no token is provided', () => {
    expect(() => new Middleware([])).toThrowError();
  });

  test.each([
    ['requestTimeout', { requestTimeout: 0 }],
    ['minRemaining', { minRemaining: -1 }],
    ['timeBudgetMultiplier', { timeBudgetMultiplier: 11 }],
    ['secondaryLimitFactor', { secondaryLimitFactor: 1.5 }],
    ['maxRequestBodyBytes', { maxRequestBodyBytes: 1024 * 1024 - 1 }],
    ['maxQueueDepthPerWorker', { maxQueueDepthPerWorker: 0 }],
    ['queueWaitTimeout', { queueWaitTimeout: 0 }],
    ['requestLifetimeTimeout', { requestLifetimeTimeout: 0 }]
  ])('it should reject invalid direct %s options', (_name, invalidOptions) => {
    expect(() => new Middleware([FAKE_TOKEN], invalidOptions)).toThrow(`Invalid ${_name}`);
  });

  test('it should validate every token before allocating worker resources', () => {
    const setInterval = vi.spyOn(globalThis, 'setInterval');

    try {
      expect(() => new Middleware([FAKE_TOKEN, 'invalid-token'])).toThrow(
        'unsupported GitHub credential format'
      );
      expect(setInterval).not.toHaveBeenCalled();
    } finally {
      setInterval.mockRestore();
    }
  });

  test('it should use token refresh intervals but no per-worker polling intervals', async () => {
    vi.useFakeTimers();
    const setInterval = vi.spyOn(globalThis, 'setInterval');
    const middleware = new Middleware([FAKE_TOKEN, SECOND_TOKEN]);

    try {
      expect(setInterval).toHaveBeenCalledTimes(2);
      const workersByResource = (
        middleware as unknown as {
          workersByResource: Record<string, Array<Record<string, unknown>>>;
        }
      ).workersByResource;
      for (const workers of Object.values(workersByResource)) {
        for (const worker of workers) {
          expect(worker).not.toHaveProperty('pullInterval');
          expect(worker).not.toHaveProperty('checkForWork');
        }
      }
    } finally {
      setInterval.mockRestore();
      await middleware.destroy();
      vi.useRealTimers();
    }
  });

  test('it should remove/add tokens', async () => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const notifyDispatch = vi.spyOn(
      middleware as unknown as { notifyDispatch: (resource: 'core') => void },
      'notifyDispatch'
    );
    expect(middleware.tokens).toHaveLength(1);

    await middleware.removeToken(FAKE_TOKEN);
    expect(middleware.tokens).toHaveLength(0);
    expect(notifyDispatch).toHaveBeenCalledTimes(4);

    middleware.addToken(FAKE_TOKEN);
    expect(middleware.tokens).toHaveLength(1);
    expect(notifyDispatch).toHaveBeenCalledTimes(12);
    return middleware.destroy();
  });

  test('it should create only one client per token', async () => {
    const middleware = new Middleware(times(2, () => FAKE_TOKEN));
    expect(middleware.tokens).toHaveLength(1);
    await middleware.destroy();
  });

  test('it should destroy every token and its lifecycle timers exactly once', async () => {
    vi.useFakeTimers();
    try {
      const middleware = new Middleware(times(3, (index) => `${repeat('t', 39)}${index}`));

      const timerCount = vi.getTimerCount();
      expect(timerCount).toBeGreaterThan(0);

      const destruction = middleware.destroy();
      expect(middleware.destroy()).toBe(destruction);
      await destruction;

      expect(middleware.tokens).toEqual([]);
      expect(vi.getTimerCount()).toBeLessThan(timerCount);

      middleware.addToken(FAKE_TOKEN);
      expect(middleware.tokens).toEqual([]);
      await middleware.removeToken('missing-token');
    } finally {
      vi.useRealTimers();
    }
  });

  test('it should clear dispatcher timers synchronously during destruction', async () => {
    vi.useFakeTimers();
    const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 5000 });
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    const state = middleware as unknown as {
      dispatchStates: Record<string, { resetTimer?: NodeJS.Timeout; notificationQueued: boolean }>;
      dispatch: (resource: 'core') => void;
    };
    const dispatch = vi.spyOn(state, 'dispatch');

    try {
      await middleware.schedule(requestResponse.req, requestResponse.res);
      await Promise.resolve();
      await Promise.resolve();
      expect(state.dispatchStates.core.resetTimer).toBeDefined();

      const dispatchCallsBeforeDestroy = dispatch.mock.calls.length;
      const destruction = middleware.destroy();
      for (const resource of Object.values(state.dispatchStates)) {
        expect(resource.resetTimer).toBeUndefined();
        expect(resource.notificationQueued).toBe(false);
      }
      await destruction;
      vi.advanceTimersByTime(120000);
      await Promise.resolve();
      expect(dispatch.mock.calls.length).toBe(dispatchCallsBeforeDestroy);
    } finally {
      await middleware.destroy();
      vi.useRealTimers();
    }
  });

  test('it should terminate queued responses and ignore work after destroy', async () => {
    const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 5000 });
    const response = {
      destroyed: false,
      destroy: vi.fn(),
      writableEnded: false
    } as unknown as Response;

    await middleware.schedule({ method: 'GET', path: '/' } as Request, response);
    await middleware.destroy();

    expect(response.destroy).toHaveBeenCalledTimes(1);

    await middleware.schedule({ method: 'GET', path: '/' } as Request, response);
    expect(response.destroy).toHaveBeenCalledTimes(2);
  });

  test('it should settle worker schedule promises cleared during destruction', async () => {
    const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            proxy: { proxy: (...args: never[]) => Promise<void> };
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 1000;
    worker.reset = 0;

    vi.spyOn(worker.proxy, 'proxy').mockImplementation(() => new Promise<void>(() => undefined));

    const requests = times(11, () => {
      const request = {
        headers: {},
        method: 'GET',
        path: '/',
        socket: { destroyed: false, writableFinished: false }
      } as unknown as Request;
      const response = {
        destroy: vi.fn(),
        destroyed: false,
        writableEnded: false
      } as unknown as Response;
      return { request, response };
    });

    const schedules = requests.map(({ request, response }) => worker.schedule(request, response));
    const destruction = middleware.destroy();

    await expect(Promise.all(schedules)).resolves.toHaveLength(11);
    await destruction;
    requests.forEach(({ response }) => expect(response.destroy).toHaveBeenCalled());
  });

  test('it should await concurrent token removal during router destruction', async () => {
    const firstToken = `${repeat('a', 39)}0`;
    const secondToken = `${repeat('a', 39)}1`;
    const middleware = new Middleware([firstToken, secondToken]);
    const removal = middleware.removeToken(firstToken);
    const destruction = middleware.destroy();

    await Promise.all([removal, destruction]);
    expect(middleware.tokens).toEqual([]);
  });

  test('it should share one Agent across all workers and destroy it once with the router', async () => {
    const middleware = new Middleware([FAKE_TOKEN, SECOND_TOKEN]);
    const internals = middleware as unknown as {
      agent: Agent;
      workersByResource: Record<string, Array<{ proxy: { dispatcher: unknown } }>>;
    };
    const destroy = vi.spyOn(internals.agent, 'destroy');
    middleware.addToken(`${repeat('v', 39)}2`);

    const workers = Object.values(internals.workersByResource).flat();
    expect(workers).toHaveLength(12);
    expect(internals.agent).toBeInstanceOf(Agent);
    for (const worker of workers) expect(worker.proxy.dispatcher).toBe(internals.agent);

    await middleware.removeToken(SECOND_TOKEN);
    expect(destroy).not.toHaveBeenCalled();

    expect(internals.agent.destroyed).toBe(false);

    await middleware.destroy();
    await middleware.destroy();
    // undici's promise form of destroy() re-enters itself with a callback; count external calls.
    expect(destroy.mock.calls.filter((args) => args.length === 0)).toHaveLength(1);
    expect(internals.agent.destroyed).toBe(true);
  });

  test('it should prefer an injected dispatcher over the shared Agent', async () => {
    const dispatcher = new MockAgent();
    const middleware = new Middleware([FAKE_TOKEN], { dispatcher });
    const internals = middleware as unknown as {
      agent?: Agent;
      workersByResource: Record<string, Array<{ proxy: { dispatcher: unknown } }>>;
    };

    try {
      expect(internals.agent).toBeUndefined();
      for (const worker of Object.values(internals.workersByResource).flat()) {
        expect(worker.proxy.dispatcher).toBe(dispatcher);
      }
    } finally {
      await middleware.destroy();
      await dispatcher.close();
    }
  });

  test('it should surface shared Agent destruction failures', async () => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const { agent } = middleware as unknown as { agent: Agent };
    vi.spyOn(agent, 'destroy').mockRejectedValue(new Error('agent cleanup failed'));

    await expect(middleware.destroy()).rejects.toThrow('agent cleanup failed');
    await expect(middleware.destroy()).rejects.toThrow('agent cleanup failed');
  });

  describe('request bodies', () => {
    function createUpload(headers: Record<string, string> = {}) {
      const { req, ...rest } = createStateAwareRequestResponse({
        headersSent: false,
        writableEnded: false,
        destroyed: false
      });
      Object.assign(req, {
        method: 'POST',
        url: '/graphql',
        path: '/graphql',
        headers: { host: 'localhost:3000', ...headers }
      });
      return { req: req as Request & { startedAt?: Date }, ...rest };
    }

    function graphqlWorker(middleware: Middleware) {
      const worker = (
        middleware as unknown as {
          workersByResource: {
            graphql: Array<{
              remaining: number;
              reset: number;
              queue: { pending: number };
              proxy: { proxy: (...args: never[]) => Promise<void> };
            }>;
          };
        }
      ).workersByResource.graphql[0];
      worker.remaining = 5000;
      worker.reset = 0;
      return worker;
    }

    test('a body should not be buffered when the queue is already full', async () => {
      const limited = new Middleware([FAKE_TOKEN], {
        minRemaining: 5000,
        maxQueueDepthPerWorker: 1
      });
      const queued = createStateAwareRequestResponse({
        headersSent: false,
        writableEnded: false,
        destroyed: false
      });
      const { req, res, status, json } = createUpload();
      Object.assign(req, { url: '/', path: '/' });

      try {
        await limited.schedule(queued.req, queued.res);
        await limited.schedule(req, res);

        expect(status).toHaveBeenCalledWith(StatusCodes.SERVICE_UNAVAILABLE);
        expect(json).toHaveBeenCalledWith({ message: 'Proxy queue is full' });
        expect(req.listenerCount('data')).toBe(0);
      } finally {
        await limited.destroy();
      }
    });

    test('a body read should stop at once when the client already disconnected', async () => {
      const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
      const { req, res } = createUpload();
      (req.socket as unknown as { destroyed: boolean }).destroyed = true;

      try {
        const scheduled = middleware.schedule(req, res).then(() => 'settled');
        const pending = new Promise((resolve) => setImmediate(() => resolve('pending')));

        await expect(Promise.race([scheduled, pending])).resolves.toBe('settled');
        expect(req.listenerCount('data')).toBe(0);
      } finally {
        await middleware.destroy();
      }
    });

    test('a slow upload should not occupy a worker slot nor consume time budget', async () => {
      vi.useFakeTimers();
      const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
      const worker = graphqlWorker(middleware);
      const proxy = vi.spyOn(worker.proxy, 'proxy').mockResolvedValue(undefined);
      const { req, res } = createUpload();

      try {
        const scheduled = middleware.schedule(req, res);
        req.emit('data', Buffer.from('{"query":'));
        await vi.advanceTimersByTimeAsync(10000);

        expect(proxy).not.toHaveBeenCalled();
        expect(worker.queue.pending).toBe(0);
        expect(middleware.getQueue('graphql').size).toBe(0);

        const uploadedAt = Date.now();
        req.emit('data', Buffer.from('"{ rateLimit { cost } }"}'));
        req.emit('end');
        await scheduled;
        await vi.advanceTimersByTimeAsync(0);

        expect(proxy).toHaveBeenCalledTimes(1);
        expect(proxy.mock.calls[0][2]).toMatchObject({
          body: Buffer.from('{"query":"{ rateLimit { cost } }"}')
        });
        expect(req.startedAt?.getTime()).toBeGreaterThanOrEqual(uploadedAt);
      } finally {
        await middleware.destroy();
        vi.useRealTimers();
      }
    });

    test.each([
      ['declared', { 'content-length': String(1024 * 1024 + 1) }],
      ['streamed', {}]
    ])(
      'an oversized %s body should get 413 without dispatching to a worker',
      async (_, headers) => {
        const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
        const worker = graphqlWorker(middleware);
        const proxy = vi.spyOn(worker.proxy, 'proxy').mockResolvedValue(undefined);
        const { req, res, status, json } = createUpload(headers);

        try {
          const scheduled = middleware.schedule(req, res);
          req.emit('data', Buffer.alloc(1024 * 1024 + 1));
          await scheduled;
          await new Promise((resolve) => setImmediate(resolve));

          expect(status).toHaveBeenCalledWith(413);
          expect(json).toHaveBeenCalledWith({ message: 'Request body too large' });
          expect(proxy).not.toHaveBeenCalled();
          expect(middleware.getQueue('graphql').size).toBe(0);
        } finally {
          await middleware.destroy();
        }
      }
    );
  });

  test('manual refresh should reject and not emit ready when a worker refresh fails', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('refresh failed'));
    const middleware = new Middleware([FAKE_TOKEN]);
    const ready = vi.fn();
    middleware.on('ready', ready);

    try {
      await expect(middleware.refreshRateLimits()).rejects.toThrow('refresh failed');
      expect(ready).not.toHaveBeenCalled();
    } finally {
      await middleware.destroy();
      fetch.mockRestore();
    }
  });

  test('should not write or destroy an already-completed response after a proxy error', async () => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            proxy: { proxy: (...args: never[]) => Promise<void> };
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 5000;
    worker.reset = 0;
    const { req, res, send, status, destroy } = createStateAwareRequestResponse({
      headersSent: true,
      writableEnded: true,
      destroyed: false
    });
    const proxy = vi.spyOn(worker.proxy, 'proxy').mockRejectedValue(new Error('upstream failed'));

    try {
      await worker.schedule(req, res);
      expect(status).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      proxy.mockRestore();
      await middleware.destroy();
    }
  });

  test('should destroy a connected partial response without sending a duplicate error', async () => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            proxy: { proxy: (...args: never[]) => Promise<void> };
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 5000;
    worker.reset = 0;
    const { req, res, send, status, destroy } = createStateAwareRequestResponse({
      headersSent: true,
      writableEnded: false,
      destroyed: false
    });
    const proxy = vi.spyOn(worker.proxy, 'proxy').mockRejectedValue(new Error('upstream failed'));

    try {
      await worker.schedule(req, res);
      expect(status).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      expect(destroy).toHaveBeenCalledTimes(1);
    } finally {
      proxy.mockRestore();
      await middleware.destroy();
    }
  });

  test('should propagate request cancellation to the active upstream operation', async () => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            proxy: {
              proxy: (
                req: Request,
                res: Response,
                options?: { abortController?: AbortController }
              ) => Promise<void>;
            };
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 5000;
    worker.reset = 0;
    const { req, res, status, destroy } = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    let signal: AbortSignal | undefined;
    let started!: () => void;
    const operationStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const proxy = vi.spyOn(worker.proxy, 'proxy').mockImplementation((_req, _res, options) => {
      signal = options?.abortController?.signal;
      started();
      return new Promise<void>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        );
      });
    });

    try {
      const scheduled = worker.schedule(req, res);
      await operationStarted;
      req.aborted = true;
      req.emit('aborted');
      await scheduled;
      expect(signal?.aborted).toBe(true);
      expect(status).not.toHaveBeenCalled();
      expect(destroy).not.toHaveBeenCalled();
    } finally {
      proxy.mockRestore();
      await middleware.destroy();
    }
  });

  test('should not write a local rejection response after the request disconnects', async () => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            proxy: { proxy: (...args: never[]) => Promise<void> };
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 5000;
    worker.reset = 0;
    const { req, res, json } = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    const proxy = vi.spyOn(worker.proxy, 'proxy').mockImplementation(async () => {
      req.aborted = true;
      throw new PayloadTooLargeError();
    });

    try {
      await worker.schedule(req, res);
      expect(json).not.toHaveBeenCalled();
    } finally {
      proxy.mockRestore();
      await middleware.destroy();
    }
  });

  test('should destroy partial responses from the worker lifetime-error path', async () => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            proxy: { proxy: (...args: never[]) => Promise<void> };
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 5000;
    worker.reset = 0;
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    const proxy = vi.spyOn(worker.proxy, 'proxy').mockImplementation(async (req) => {
      requestResponse.res.headersSent = true;
      (req as unknown as { proxyContext?: { timeoutReason?: string } })
        .proxyContext!.timeoutReason = 'lifetime';
      throw new Error('lifetime expired');
    });

    try {
      await worker.schedule(requestResponse.req, requestResponse.res);
      expect(requestResponse.destroy).toHaveBeenCalledTimes(1);
      expect(requestResponse.json).not.toHaveBeenCalled();
    } finally {
      proxy.mockRestore();
      await middleware.destroy();
    }
  });

  test('should abort the active proxy before settling a destroyed worker task', async () => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            proxy: {
              proxy: (
                req: Request,
                res: Response,
                options?: { abortController?: AbortController }
              ) => Promise<void>;
            };
            schedule: (req: Request, res: Response) => Promise<void>;
            destroy: () => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 5000;
    worker.reset = 0;
    const { req, res, status, send } = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    let signal: AbortSignal | undefined;
    let started!: () => void;
    const operationStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const proxy = vi.spyOn(worker.proxy, 'proxy').mockImplementation((_req, _res, options) => {
      signal = options?.abortController?.signal;
      started();
      return new Promise<void>((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        );
      });
    });

    try {
      const scheduled = worker.schedule(req, res);
      await operationStarted;
      await Promise.all([scheduled, worker.destroy()]);
      expect(signal?.aborted).toBe(true);
      expect(status).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally {
      proxy.mockRestore();
      await middleware.destroy();
    }
  });

  test('should retain the router while destroying an active request context', async () => {
    const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            schedule: (req: Request, res: Response) => Promise<void>;
            destroy: () => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    const { req, res } = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    (worker as unknown as { remaining: number; reset: number }).remaining = 5000;
    (worker as unknown as { remaining: number; reset: number }).reset = 0;
    const proxy = vi
      .spyOn(
        (worker as unknown as { proxy: { proxy: (...args: never[]) => Promise<void> } }).proxy,
        'proxy'
      )
      .mockImplementation(() => new Promise<void>(() => undefined));

    try {
      await middleware.schedule(req, res);
      await waitFor(
        () => (worker as unknown as { ownedContexts: Set<unknown> }).ownedContexts.size === 1
      );
      const context = (req as Request & { proxyContext?: { controller: AbortController } })
        .proxyContext;
      expect(context).toBeDefined();
      expect((worker as unknown as { ownedContexts: Set<unknown> }).ownedContexts.size).toBe(1);
      await worker.destroy();
      expect(context?.controller.signal.aborted).toBe(true);
      expect((req as Request & { proxyContext?: unknown }).proxyContext).toBeUndefined();
    } finally {
      proxy.mockRestore();
      await middleware.destroy();
    }
  });

  test('should abort the shared controller and return one fresh 504 at the lifetime deadline', async () => {
    const middleware = new Middleware([FAKE_TOKEN], {
      minRemaining: 0,
      requestLifetimeTimeout: 250,
      queueWaitTimeout: 1000
    });
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            proxy: {
              proxy: (
                req: Request,
                res: Response,
                options?: { abortController?: AbortController }
              ) => Promise<void>;
            };
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 5000;
    worker.reset = 0;
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    requestResponse.json.mockImplementation(() => {
      requestResponse.res.headersSent = true;
    });
    let observedSignal: AbortSignal | undefined;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const proxy = vi.spyOn(worker.proxy, 'proxy').mockImplementation((_req, _res, options) => {
      observedSignal = options?.abortController?.signal;
      started();
      return new Promise<void>((_resolve, reject) => {
        observedSignal?.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        );
      });
    });

    try {
      await middleware.schedule(requestResponse.req, requestResponse.res);
      await startedPromise;
      const context = (
        requestResponse.req as Request & {
          proxyContext?: { controller: AbortController };
        }
      ).proxyContext;
      expect(context).toBeDefined();
      await waitFor(() => requestResponse.json.mock.calls.length === 1);
      expect(observedSignal).toBe(context?.controller.signal);
      expect(observedSignal?.aborted).toBe(true);
      expect(requestResponse.status).toHaveBeenCalledWith(StatusCodes.GATEWAY_TIMEOUT);
      expect(requestResponse.json).toHaveBeenCalledWith({ message: 'Request lifetime exceeded' });
    } finally {
      proxy.mockRestore();
      await middleware.destroy();
    }
  });

  test('should destroy a partial response on active lifetime expiry', async () => {
    const middleware = new Middleware([FAKE_TOKEN], {
      minRemaining: 0,
      requestLifetimeTimeout: 250,
      queueWaitTimeout: 1000
    });
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            proxy: {
              proxy: (
                req: Request,
                res: Response,
                options?: { abortController?: AbortController }
              ) => Promise<void>;
            };
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 5000;
    worker.reset = 0;
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    requestResponse.destroy.mockImplementation(() => {
      requestResponse.res.destroyed = true;
    });
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const proxy = vi.spyOn(worker.proxy, 'proxy').mockImplementation((_req, res, options) => {
      res.headersSent = true;
      started();
      return new Promise<void>((_resolve, reject) => {
        options?.abortController?.signal.addEventListener(
          'abort',
          () => reject(new DOMException('The operation was aborted', 'AbortError')),
          { once: true }
        );
      });
    });

    try {
      await middleware.schedule(requestResponse.req, requestResponse.res);
      await startedPromise;
      await waitFor(() => requestResponse.destroy.mock.calls.length === 1);
      expect(requestResponse.json).not.toHaveBeenCalled();
    } finally {
      proxy.mockRestore();
      await middleware.destroy();
    }
  });

  test.each([
    ['completed', { headersSent: false, writableEnded: true, destroyed: false }],
    ['disconnected', { headersSent: false, writableEnded: false, destroyed: false }]
  ])(
    'should not write or destroy a %s response on active lifetime expiry',
    async (_name, state) => {
      const middleware = new Middleware([FAKE_TOKEN], {
        minRemaining: 0,
        requestLifetimeTimeout: 250,
        queueWaitTimeout: 1000
      });
      const worker = (
        middleware as unknown as {
          workersByResource: {
            core: Array<{
              remaining: number;
              reset: number;
              proxy: {
                proxy: (
                  req: Request,
                  res: Response,
                  options?: { abortController?: AbortController }
                ) => Promise<void>;
              };
            }>;
          };
        }
      ).workersByResource.core[0];
      worker.remaining = 5000;
      worker.reset = 0;
      const requestResponse = createStateAwareRequestResponse({
        headersSent: false,
        writableEnded: false,
        destroyed: false
      });
      let started!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        started = resolve;
      });
      const proxy = vi.spyOn(worker.proxy, 'proxy').mockImplementation((req, res, options) => {
        if (_name === 'disconnected') req.aborted = true;
        if (_name === 'completed') {
          (res as unknown as { writableEnded: boolean }).writableEnded = true;
        }
        started();
        return new Promise<void>((_resolve, reject) => {
          options?.abortController?.signal.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true }
          );
        });
      });

      try {
        await middleware.schedule(requestResponse.req, requestResponse.res);
        await startedPromise;
        await new Promise((resolve) => setTimeout(resolve, 300));
        expect(requestResponse.json).not.toHaveBeenCalled();
        expect(requestResponse.destroy).not.toHaveBeenCalled();
      } finally {
        proxy.mockRestore();
        await middleware.destroy();
      }
    }
  );

  test('should destroy a partial response when active lifetime expires', async () => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    await middleware.schedule(requestResponse.req, requestResponse.res);
    const queue = (
      middleware as unknown as {
        queues: {
          core: { dequeue: () => { req: Request; res: Response } | undefined; size: number };
        };
      }
    ).queues.core;
    queue.dequeue();
    const context = (
      requestResponse.req as Request & {
        proxyContext?: { state: string; timeoutReason?: string };
      }
    ).proxyContext;
    expect(context).toBeDefined();
    context!.state = 'active';
    context!.timeoutReason = 'lifetime';
    requestResponse.res.headersSent = true;

    try {
      (
        middleware as unknown as {
          expireLifetime: (value: typeof context) => void;
        }
      ).expireLifetime(context);
      expect(requestResponse.destroy).toHaveBeenCalledTimes(1);
      expect(requestResponse.json).not.toHaveBeenCalled();
    } finally {
      await middleware.destroy();
    }
  });

  test.each([
    ['completed', { headersSent: false, writableEnded: true, destroyed: false }],
    ['disconnected', { headersSent: false, writableEnded: false, destroyed: false }]
  ])('should leave %s responses untouched on lifetime expiry', async (_name, state) => {
    const middleware = new Middleware([FAKE_TOKEN]);
    const requestResponse = createStateAwareRequestResponse(state);
    await middleware.schedule(requestResponse.req, requestResponse.res);
    const context = (
      requestResponse.req as Request & {
        proxyContext?: { state: string };
      }
    ).proxyContext;
    expect(context).toBeDefined();
    if (_name === 'disconnected') requestResponse.req.aborted = true;

    try {
      (
        middleware as unknown as {
          expireLifetime: (value: typeof context) => void;
        }
      ).expireLifetime(context);
      expect(requestResponse.json).not.toHaveBeenCalled();
      expect(requestResponse.destroy).not.toHaveBeenCalled();
    } finally {
      await middleware.destroy();
    }
  });
});

describe('Rate-limit refresh policy', () => {
  test('should fetch once per token and fan out validated resources', async () => {
    const { fetch, spy } = spyOnGitHubFetch();
    fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN]);

    try {
      await new Promise((resolve) => middleware.once('ready', resolve));
      expect(fetch).toHaveBeenCalledTimes(1);

      const workers = (
        middleware as unknown as {
          workersByResource: Record<string, Array<{ remaining: number; reset: number }>>;
        }
      ).workersByResource;
      expect(workers.core[0]).toMatchObject({ remaining: 4000, reset: 2000000000 });
      expect(workers.search[0]).toMatchObject({ remaining: 25, reset: 2000000000 });
      expect(workers.code_search[0]).toMatchObject({ remaining: 8, reset: 2000000000 });
      expect(workers.graphql[0]).toMatchObject({ remaining: 4500, reset: 2000000000 });
    } finally {
      await middleware.destroy();
      spy.mockRestore();
    }
  });

  test('should coalesce concurrent refreshes for a token', async () => {
    let resolveResponse!: (response: globalThis.Response) => void;
    const pendingResponse = new Promise<globalThis.Response>((resolve) => {
      resolveResponse = resolve;
    });
    const { fetch, spy } = spyOnGitHubFetch();
    fetch.mockResolvedValueOnce(rateLimitResponse()).mockImplementation(() => pendingResponse);
    const middleware = new Middleware([FAKE_TOKEN]);

    try {
      await new Promise((resolve) => middleware.once('ready', resolve));
      const first = middleware.refreshRateLimits();
      const second = middleware.refreshRateLimits();
      expect(fetch).toHaveBeenCalledTimes(2);

      resolveResponse(rateLimitResponse());
      await Promise.all([first, second]);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      await middleware.destroy();
      spy.mockRestore();
    }
  });

  test('should retry bounded refresh failures and preserve stale values', async () => {
    vi.useFakeTimers();
    const { fetch, spy } = spyOnGitHubFetch();
    fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN]);

    try {
      await new Promise((resolve) => middleware.once('ready', resolve));
      const worker = (
        middleware as unknown as {
          workersByResource: { core: Array<{ remaining: number; reset: number }> };
        }
      ).workersByResource.core[0];
      const previous = { remaining: worker.remaining, reset: worker.reset };
      fetch.mockRejectedValue(new Error('network unavailable'));

      const refresh = middleware.refreshRateLimits();
      const rejection = expect(refresh).rejects.toThrow('after 3 attempts');
      await vi.advanceTimersByTimeAsync(250);
      await vi.advanceTimersByTimeAsync(500);
      await rejection;
      expect(fetch).toHaveBeenCalledTimes(4);
      expect(worker).toMatchObject(previous);
    } finally {
      await middleware.destroy();
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  test('should reject malformed HTTP, JSON, and resource responses', async () => {
    const invalidResponses = [
      rateLimitResponse(undefined, StatusCodes.BAD_GATEWAY),
      {
        status: StatusCodes.OK,
        json: async () => {
          throw new Error('invalid json');
        }
      } as unknown as globalThis.Response,
      rateLimitResponse({ core: { remaining: 1, reset: 2000000000 } })
    ];

    for (const invalidResponse of invalidResponses) {
      const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(rateLimitResponse());
      const middleware = new Middleware([FAKE_TOKEN]);
      try {
        await new Promise((resolve) => middleware.once('ready', resolve));
        fetch.mockResolvedValue(invalidResponse);
        const refresh = middleware.refreshRateLimits();
        await expect(refresh).rejects.toThrow('Rate-limit refresh failed');
      } finally {
        await middleware.destroy();
        fetch.mockRestore();
      }
    }
  });

  test('should contain refresh failures when destroyed during a retry', async () => {
    vi.useFakeTimers();
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('network unavailable'));
    const middleware = new Middleware([FAKE_TOKEN]);

    try {
      const refresh = middleware.refreshRateLimits();
      await vi.advanceTimersByTimeAsync(250);
      await middleware.destroy();
      await expect(refresh).resolves.toBeUndefined();
    } finally {
      fetch.mockRestore();
      vi.useRealTimers();
    }
  });

  test('should abort a never-settling refresh when destroyed', async () => {
    let signal: AbortSignal | undefined;
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((_input, init) => {
      signal = init?.signal ?? undefined;
      return new Promise<globalThis.Response>(() => undefined);
    });
    const middleware = new Middleware([FAKE_TOKEN]);

    try {
      await middleware.destroy();
      expect(signal?.aborted).toBe(true);
    } finally {
      fetch.mockRestore();
    }
  });

  test('should stop removed-token retries without later fetches or diagnostics', async () => {
    vi.useFakeTimers();
    const { fetch, spy } = spyOnGitHubFetch();
    fetch
      .mockResolvedValueOnce(rateLimitResponse())
      .mockRejectedValue(new Error('network unavailable'));
    const middleware = new Middleware([FAKE_TOKEN]);
    const errors = vi.fn();
    middleware.on('error', errors);

    try {
      await new Promise((resolve) => middleware.once('ready', resolve));
      const refresh = middleware.refreshRateLimits();
      await Promise.resolve();
      await Promise.resolve();
      await middleware.removeToken(FAKE_TOKEN);
      await expect(refresh).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(5000);

      expect(fetch).toHaveBeenCalledTimes(2);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await middleware.destroy();
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  test('should recover after a retry succeeds', async () => {
    vi.useFakeTimers();
    const recovered = rateLimitResponse({
      core: { limit: 5000, remaining: 1234, reset: 2000000100 },
      search: { limit: 30, remaining: 20, reset: 2000000100 },
      code_search: { limit: 10, remaining: 7, reset: 2000000100 },
      graphql: { limit: 5000, remaining: 4321, reset: 2000000100 }
    });
    const { fetch, spy } = spyOnGitHubFetch();
    fetch
      .mockResolvedValueOnce(rateLimitResponse())
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValueOnce(recovered);
    const middleware = new Middleware([FAKE_TOKEN]);

    try {
      await new Promise((resolve) => middleware.once('ready', resolve));
      const refresh = middleware.refreshRateLimits();
      const success = expect(refresh).resolves.toBeUndefined();
      await vi.advanceTimersByTimeAsync(250);
      await success;

      const worker = (
        middleware as unknown as {
          workersByResource: { core: Array<{ remaining: number; reset: number }> };
        }
      ).workersByResource.core[0];
      expect(fetch).toHaveBeenCalledTimes(3);
      expect(worker).toMatchObject({ remaining: 1234, reset: 2000000100 });
    } finally {
      await middleware.destroy();
      spy.mockRestore();
      vi.useRealTimers();
    }
  });

  test('should perform one refresh fetch per token across multiple tokens', async () => {
    const firstToken = `${repeat('a', 39)}0`;
    const secondToken = `${repeat('b', 39)}1`;
    const { fetch, spy } = spyOnGitHubFetch();
    fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([firstToken, secondToken]);

    try {
      await middleware.refreshRateLimits();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(fetch.mock.calls.map(([, init]) => init?.headers)).toEqual([
        expect.objectContaining({ authorization: `token ${firstToken}` }),
        expect.objectContaining({ authorization: `token ${secondToken}` })
      ]);
    } finally {
      await middleware.destroy();
      spy.mockRestore();
    }
  });
});

async function waitFor(condition: () => boolean, timeout = 1000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error('Timed out waiting for test condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

function createStateAwareRequestResponse(state: {
  headersSent: boolean;
  writableEnded: boolean;
  destroyed: boolean;
}): {
  req: Request & { aborted: boolean };
  res: Response;
  send: ReturnType<typeof vi.fn>;
  json: ReturnType<typeof vi.fn>;
  status: ReturnType<typeof vi.fn>;
  setHeader: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
  resume: ReturnType<typeof vi.fn>;
} {
  const socket = Object.assign(new EventEmitter(), { destroyed: false });
  const resume = vi.fn();
  const req = Object.assign(new EventEmitter(), {
    method: 'GET',
    url: '/',
    path: '/',
    headers: { host: 'localhost:3000' },
    socket,
    resume,
    aborted: false,
    destroyed: false
  }) as unknown as Request & { aborted: boolean };
  const send = vi.fn();
  const json = vi.fn();
  const status = vi.fn(() => ({ send, json }));
  const setHeader = vi.fn();
  const destroy = vi.fn();
  const res = Object.assign(new EventEmitter(), {
    ...state,
    status,
    setHeader,
    destroy
  }) as unknown as Response;

  return { req, res, send, json, status, setHeader, destroy, resume };
}

describe('Middleware core', () => {
  let mockAgent: MockAgent;
  let mockPool: MockPool;
  let middleware: Middleware;

  const requestTimeout = 1000;

  function proxyReply(
    method: string,
    path: string,
    status: number,
    data?: Record<string, unknown> | string,
    headers: Record<string, string> = {}
  ) {
    return mockPool.intercept({ path, method }).reply(status, data, {
      headers: {
        'x-oauth-scopes': 'public_repo, read:org, read:user, user:emai',
        'x-ratelimit-remaining': '4999',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-reset': `${Math.floor((Date.now() + 60 * 60 * 1000) / 1000)}`,
        ...headers
      }
    });
  }

  beforeEach(async () => {
    if (!nock.isActive()) nock.activate();

    nock('https://api.github.com', { allowUnmocked: false })
      .get('/rate_limit')
      .reply(StatusCodes.OK, {
        resources: {
          core: { limit: 5000, remaining: 5000, reset: Math.floor(Date.now() / 1000) },
          search: { limit: 30, remaining: 30, reset: Math.floor(Date.now() / 1000) },
          code_search: { limit: 10, remaining: 10, reset: Math.floor(Date.now() / 1000) },
          graphql: { limit: 5000, remaining: 5000, reset: Math.floor(Date.now() / 1000) }
        }
      })
      .persist();

    mockAgent = new MockAgent();
    mockAgent.disableNetConnect();
    mockPool = mockAgent.get('https://api.github.com');

    app = express();

    middleware = new Middleware([FAKE_TOKEN], {
      requestTimeout,
      minRemaining: 0,
      overrideAuthorization: false,
      dispatcher: mockAgent,
      // Deterministic pick: the first eligible token is always sampled first and wins ties.
      random: () => 0
    });

    await new Promise((resolve) => middleware.on('ready', resolve));

    app.get('{/*path}', (req, res) => middleware.schedule(req, res));
  });

  afterEach(async () => {
    await middleware.destroy();
    await mockAgent.close();
    nock.cleanAll();
    nock.restore();
  });

  afterAll(() => {
    nock.abortPendingRequests();
  });

  describe('GitHub API is down or not reachable', () => {
    beforeEach(() => {
      const connectionError = new Error('connect failed');
      Object.assign(connectionError, {
        code: 'ECONNREFUSED',
        errno: 'ECONNREFUSED',
        syscall: 'getaddrinfo'
      });
      mockPool.intercept({ path: '/', method: 'GET' }).replyWithError(connectionError);
    });

    test(`it should respond with Bad Gateway (${StatusCodes.BAD_GATEWAY})`, async () => {
      await request(app).get('/').expect(StatusCodes.BAD_GATEWAY);
    });
  });

  test.each(['ftp://proxy.example', '//proxy.example', 'not-a-url', 'https://proxy.example/?x=1'])(
    'it should reject invalid external base URL %s',
    (externalBaseUrl) => {
      expect(() => new Middleware([FAKE_TOKEN], { externalBaseUrl })).toThrow(
        'Invalid externalBaseUrl'
      );
    }
  );

  test('it should reject requests when the shared resource queue is full', async () => {
    const limited = new Middleware([FAKE_TOKEN], {
      minRemaining: 5000,
      maxQueueDepthPerWorker: 1
    });
    const first = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    const second = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });

    try {
      await limited.schedule(first.req, first.res);
      await limited.schedule(second.req, second.res);
      expect(second.setHeader).toHaveBeenCalledWith('Retry-After', '1');
      expect(second.status).toHaveBeenCalledWith(StatusCodes.SERVICE_UNAVAILABLE);
      expect(second.json).toHaveBeenCalledWith({ message: 'Proxy queue is full' });
      expect(second.resume).toHaveBeenCalledTimes(1);

      limited.addToken(SECOND_TOKEN);
      const third = createStateAwareRequestResponse({
        headersSent: false,
        writableEnded: false,
        destroyed: false
      });
      await limited.schedule(third.req, third.res);
      expect(third.status).not.toHaveBeenCalled();

      await limited.removeToken(SECOND_TOKEN);
      expect(limited.tokens).toEqual([FAKE_TOKEN]);
    } finally {
      await limited.destroy();
    }
  });

  test('it should expire a queued request and remove it from the resource queue', async () => {
    const limited = new Middleware([FAKE_TOKEN], {
      minRemaining: 5000,
      queueWaitTimeout: 1
    });
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });

    try {
      await limited.schedule(requestResponse.req, requestResponse.res);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(requestResponse.status).toHaveBeenCalledWith(StatusCodes.GATEWAY_TIMEOUT);
      expect(requestResponse.json).toHaveBeenCalledWith({
        message: 'Request expired in proxy queue'
      });
      expect(requestResponse.resume).toHaveBeenCalledTimes(1);
    } finally {
      await limited.destroy();
    }
  });

  test('it should abort the shared signal when queued lifetime expires', async () => {
    vi.useFakeTimers();
    const limited = new Middleware([FAKE_TOKEN], {
      minRemaining: 5000,
      requestLifetimeTimeout: 10,
      queueWaitTimeout: 100
    });
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });

    try {
      await limited.schedule(requestResponse.req, requestResponse.res);
      const context = (
        requestResponse.req as Request & {
          proxyContext?: { controller: AbortController };
        }
      ).proxyContext;
      expect(context).toBeDefined();
      vi.advanceTimersByTime(10);
      expect(context?.controller.signal.aborted).toBe(true);
      expect(requestResponse.json).toHaveBeenCalledWith({ message: 'Request lifetime exceeded' });
    } finally {
      await limited.destroy();
      vi.useRealTimers();
    }
  });

  test('it should remove exactly one queued entry when a client disconnects', async () => {
    const limited = new Middleware([FAKE_TOKEN], {
      minRemaining: 5000,
      maxQueueDepthPerWorker: 2
    });
    const first = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    const second = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });

    try {
      await limited.schedule(first.req, first.res);
      await limited.schedule(second.req, second.res);
      first.req.aborted = true;
      first.req.emit('aborted');
      first.req.emit('aborted');
      const queue = (
        limited as unknown as {
          queues: { core: { size: number; items: Array<{ req: Request }> } };
        }
      ).queues.core;
      expect(queue.size).toBe(1);
      expect(queue.items[0]?.req).toBe(second.req);
      expect((first.req as Request & { proxyContext?: unknown }).proxyContext).toBeUndefined();
    } finally {
      await limited.destroy();
    }
  });

  test('should not spin on an exhausted worker before the budget reset', async () => {
    vi.useFakeTimers();
    const limited = new Middleware([FAKE_TOKEN], {
      minRemaining: 0,
      queueWaitTimeout: 120000,
      requestLifetimeTimeout: 120000
    });
    const worker = (
      limited as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            tokenState: { cpu: { entries: Array<[number, number]>; total: number } };
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    const queue = (
      limited as unknown as {
        queues: { core: { size: number } };
      }
    ).queues.core;
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    const schedule = vi.spyOn(worker, 'schedule').mockResolvedValue(undefined);
    const notifyDispatch = vi.spyOn(
      limited as unknown as { notifyDispatch: (resource: 'core') => void },
      'notifyDispatch'
    );

    try {
      await limited.refreshRateLimits();
      worker.remaining = 5000;
      worker.reset = 0;
      worker.tokenState.cpu.entries.push([Date.now(), 90000]);
      worker.tokenState.cpu.total = 90000;

      await limited.schedule(requestResponse.req, requestResponse.res);
      await Promise.resolve();
      await Promise.resolve();
      expect(schedule).not.toHaveBeenCalled();
      expect(queue.size).toBe(1);
      const notificationsBeforeAdvance = notifyDispatch.mock.calls.length;

      vi.advanceTimersByTime(59999);
      await Promise.resolve();
      expect(schedule).not.toHaveBeenCalled();
      expect(queue.size).toBe(1);
      expect(notifyDispatch.mock.calls.length).toBe(notificationsBeforeAdvance);

      vi.advanceTimersByTime(1);
      await Promise.resolve();
      await Promise.resolve();
      expect(schedule).toHaveBeenCalledTimes(1);
      expect(queue.size).toBe(0);
    } finally {
      await limited.destroy();
      vi.useRealTimers();
    }
  });

  test('it should dispatch queued work immediately, spread over the tokens', async () => {
    // Each pick draws two numbers; the first sampled token wins the tie (0.1 → 0, 0.9 → 1).
    const draws = [0.1, 0.5, 0.9, 0.5, 0.1, 0.5, 0.9, 0.5];
    const middleware = new Middleware([FAKE_TOKEN, SECOND_TOKEN], {
      minRemaining: 0,
      random: () => draws.shift() ?? 0
    });
    const workers = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
        queues: { core: { enqueue: (req: Request, res: Response) => void; size: number } };
        dispatch: (resource: 'core') => void;
      }
    ).workersByResource.core;
    const router = middleware as unknown as {
      queues: { core: { enqueue: (req: Request, res: Response) => void; size: number } };
      dispatch: (resource: 'core') => void;
    };
    const order: number[] = [];
    workers.forEach((worker, index) => {
      worker.remaining = 5000;
      worker.reset = 0;
      vi.spyOn(worker, 'schedule').mockImplementation(async () => {
        order.push(index);
      });
    });

    try {
      for (let index = 0; index < 4; index += 1) {
        const requestResponse = createStateAwareRequestResponse({
          headersSent: false,
          writableEnded: false,
          destroyed: false
        });
        router.queues.core.enqueue(requestResponse.req, requestResponse.res);
      }
      router.dispatch('core');
      expect(order).toEqual([0, 1, 0, 1]);
      expect(router.queues.core.size).toBe(0);
    } finally {
      await middleware.destroy();
    }
  });

  test('it should dispatch an enqueue notification without polling delay', async () => {
    const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 5000;
    worker.reset = 0;
    const schedule = vi.spyOn(worker, 'schedule').mockResolvedValue(undefined);
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });

    try {
      await middleware.schedule(requestResponse.req, requestResponse.res);
      await Promise.resolve();
      await Promise.resolve();
      expect(schedule).toHaveBeenCalledTimes(1);
    } finally {
      await middleware.destroy();
    }
  });

  test('it should dispatch the next request immediately after a worker completes', async () => {
    const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
    const worker = (
      middleware as unknown as {
        workersByResource: {
          search: Array<{
            remaining: number;
            reset: number;
            proxy: { proxy: (...args: never[]) => Promise<void> };
          }>;
        };
      }
    ).workersByResource.search[0];
    worker.remaining = 5000;
    worker.reset = 0;
    let releaseFirst!: () => void;
    let markFirstStarted!: () => void;
    let calls = 0;
    const firstStarted = new Promise<void>((resolve) => {
      markFirstStarted = resolve;
    });
    vi.spyOn(worker.proxy, 'proxy').mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        markFirstStarted();
        await new Promise<void>((resolveFirst) => (releaseFirst = resolveFirst));
      }
    });
    const first = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    Object.assign(first.req, { url: '/search', path: '/search' });
    const second = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    Object.assign(second.req, { url: '/search', path: '/search' });

    try {
      await middleware.schedule(first.req, first.res);
      await middleware.schedule(second.req, second.res);
      await firstStarted;
      expect(calls).toBe(1);
      releaseFirst();
      await waitFor(() => calls === 2);
    } finally {
      await middleware.destroy();
    }
  });

  test('it should keep resource dispatch queues independent', async () => {
    const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
    const workers = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{ remaining: number; reset: number }>;
          search: Array<{
            remaining: number;
            reset: number;
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource;
    workers.core[0].remaining = 0;
    workers.core[0].reset = Math.floor(Date.now() / 1000) + 60;
    workers.search[0].remaining = 5000;
    workers.search[0].reset = 0;
    const schedule = vi.spyOn(workers.search[0], 'schedule').mockResolvedValue(undefined);
    const core = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    const search = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    Object.assign(search.req, { url: '/search', path: '/search' });

    try {
      await middleware.schedule(core.req, core.res);
      await middleware.schedule(search.req, search.res);
      await Promise.resolve();
      await Promise.resolve();
      expect(schedule).toHaveBeenCalledTimes(1);
    } finally {
      await middleware.destroy();
    }
  });

  test('it should reserve atomic concurrency slots for each resource', async () => {
    const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
    const workers = (
      middleware as unknown as {
        workersByResource: Record<
          'core' | 'search' | 'code_search' | 'graphql',
          Array<{
            remaining: number;
            reset: number;
            reserveWork: () => boolean;
            releaseReservation: () => void;
          }>
        >;
      }
    ).workersByResource;

    try {
      for (const resource of ['core', 'graphql', 'search', 'code_search'] as const) {
        const worker = workers[resource][0];
        worker.remaining = 5000;
        worker.reset = 0;
        const limit = resource === 'core' || resource === 'graphql' ? 10 : 1;
        const reservations = times(limit, () => worker.reserveWork());
        expect(reservations).toEqual(times(limit, () => true));
        expect(worker.reserveWork()).toBe(false);
        times(limit, () => worker.releaseReservation());
      }
    } finally {
      await middleware.destroy();
    }
  });

  test('it should preserve absolute deadlines and clear worker ownership across retries', async () => {
    const middleware = new Middleware([FAKE_TOKEN], { minRemaining: 0 });
    const worker = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            schedule: (req: Request, res: Response) => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    worker.remaining = 0;
    worker.reset = Math.floor(Date.now() / 1000) + 60;
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    const queue = (
      middleware as unknown as {
        queues: {
          core: { dequeue: () => { req: Request; res: Response } | undefined; size: number };
        };
      }
    ).queues.core;

    try {
      await middleware.schedule(requestResponse.req, requestResponse.res);
      const context = (
        requestResponse.req as Request & {
          proxyContext?: { queueDeadline: number; lifetimeDeadline: number; worker?: unknown };
        }
      ).proxyContext;
      const deadlines = [context?.queueDeadline, context?.lifetimeDeadline];
      const work = queue.dequeue();
      await worker.schedule(work!.req, work!.res);
      expect([context?.queueDeadline, context?.lifetimeDeadline]).toEqual(deadlines);
      expect(context?.worker).toBeUndefined();
      expect(queue.size).toBe(1);
    } finally {
      await middleware.destroy();
    }
  });

  test('should preserve a requeued context when worker A is destroyed before worker B claims it', async () => {
    const middleware = new Middleware([FAKE_TOKEN, SECOND_TOKEN], {
      minRemaining: 4999,
      queueWaitTimeout: 1000,
      requestLifetimeTimeout: 2000
    });
    await middleware.refreshRateLimits();
    const workerA = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            schedule: (req: Request, res: Response) => Promise<void>;
            destroy: () => Promise<void>;
          }>;
        };
      }
    ).workersByResource.core[0];
    workerA.remaining = 5000;
    workerA.reset = 0;
    const workerB = (
      middleware as unknown as {
        workersByResource: {
          core: Array<{
            remaining: number;
            reset: number;
            applyRateLimit: (limit: { remaining: number; reset: number }) => void;
            proxy: {
              proxy: (
                req: Request,
                res: Response,
                options?: { abortController?: AbortController }
              ) => Promise<void>;
            };
          }>;
        };
      }
    ).workersByResource.core[1];
    workerB.remaining = 0;
    workerB.reset = Math.floor(Date.now() / 1000) + 60;
    const requestResponse = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    const queue = (
      middleware as unknown as {
        queues: {
          core: { dequeue: () => { req: Request; res: Response } | undefined; size: number };
        };
      }
    ).queues.core;
    let observedSignal: AbortSignal | undefined;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const originalSchedule = workerA.schedule;
    const schedule = vi.spyOn(workerA, 'schedule').mockImplementation((req, res) => {
      workerA.remaining = 0;
      workerA.reset = Math.floor(Date.now() / 1000) + 60;
      return originalSchedule(req, res);
    });

    try {
      await middleware.schedule(requestResponse.req, requestResponse.res);
      const context = (
        requestResponse.req as Request & {
          proxyContext?: {
            controller: AbortController;
            queueDeadline: number;
            lifetimeDeadline: number;
            worker?: unknown;
          };
        }
      ).proxyContext;
      expect(context).toBeDefined();
      const deadlines = [context!.queueDeadline, context!.lifetimeDeadline];
      await waitFor(
        () => schedule.mock.calls.length === 1 && queue.size === 1 && context!.worker === undefined
      );
      expect(queue.size).toBe(1);
      expect(context!.controller.signal.aborted).toBe(false);
      expect([context!.queueDeadline, context!.lifetimeDeadline]).toEqual(deadlines);
      expect(context!.worker).toBeUndefined();

      await workerA.destroy();
      expect(queue.size).toBe(1);
      expect(requestResponse.destroy).not.toHaveBeenCalled();
      expect(context!.controller.signal.aborted).toBe(false);

      const proxy = vi.spyOn(workerB.proxy, 'proxy').mockImplementation((_req, _res, options) => {
        observedSignal = options?.abortController?.signal;
        started();
        return new Promise<void>((_resolve, reject) => {
          observedSignal?.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true }
          );
        });
      });

      try {
        workerB.applyRateLimit({ remaining: 5000, reset: workerB.reset + 60 });
        await startedPromise;
        expect(observedSignal).toBe(context!.controller.signal);
        expect([context!.queueDeadline, context!.lifetimeDeadline]).toEqual(deadlines);
      } finally {
        proxy.mockRestore();
      }
    } finally {
      schedule.mockRestore();
      await middleware.destroy();
    }
  });

  describe('GitHub API is online', () => {
    test('it should wait if no requests available', async () => {
      const reset = Date.now() + 1000; // must be greather or equal to 1

      proxyReply('GET', '/reset', StatusCodes.OK, '', {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-reset': `${Math.floor(reset / 1000)}`
      });
      proxyReply('GET', '/', StatusCodes.OK);

      await request(app).get('/reset').expect(StatusCodes.OK);

      // Fake clock so the wait for the reset does not depend on wall-clock time under load.
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
      try {
        const pending = request(app).get('/').expect(StatusCodes.OK);
        await vi.advanceTimersByTimeAsync(3000);
        await pending;
        expect(Date.now()).toBeGreaterThanOrEqual(reset);
      } finally {
        vi.useRealTimers();
      }
    });

    test('it should forward responses received from GitHub', async () => {
      proxyReply('GET', '/', 200).persist();
      await request(app)
        .get('/')
        .then(({ status }) => expect(status).toEqual(200));

      proxyReply('GET', '/300', 300);
      await request(app)
        .get('/300')
        .catch(({ response }) => expect(response.status).toEqual(300));

      proxyReply('GET', '/400', 400);
      await request(app)
        .get('/400')
        .catch(({ response }) => expect(response.status).toEqual(400));

      proxyReply('GET', '/500', 500);
      await request(app)
        .get('/500')
        .catch(({ response }) => expect(response.status).toEqual(500));
    });

    test('it should interrupt long requests', async () => {
      proxyReply('GET', '/', StatusCodes.OK).delay(requestTimeout * 2);

      return request(app).get('/').expect(StatusCodes.BAD_GATEWAY);
    });

    test('it should respond to broken connections', async () => {
      mockPool.intercept({ path: '/', method: 'GET' }).replyWithError(new Error('Server Error'));

      return request(app).get('/').expect(StatusCodes.BAD_GATEWAY);
    });

    test('it should not break proxy when client disconnect', async () => {
      proxyReply('GET', '/', StatusCodes.OK).persist().delay(500);

      await Promise.all(
        times(25, () =>
          request(app)
            .get('/')
            .timeout(50)
            .catch((err) => (err.code === 'ECONNABORTED' ? null : Promise.reject(err)))
        )
      );

      await request(app).get('/').expect(StatusCodes.OK);
    });

    test('it should balance the use of the tokens', async () => {
      proxyReply('GET', '/', 200).persist().delay(250);

      const tokens = times<string>(5, (n) => `${repeat('t', 39)}${n}`)
        .concat(FAKE_TOKEN)
        .reduce((memo: Record<string, number>, token) => ({ ...memo, [token]: 0 }), {});

      for (const token of Object.keys(tokens)) {
        if (middleware.tokens.includes(token)) continue;
        middleware.addToken(token);
        await new Promise((resolve) => middleware.once('ready', resolve));
      }

      middleware.on('log', (data) => {
        const token = Object.keys(tokens).find((token) => token.endsWith(data.token));
        if (token) tokens[token] += 1;
      });

      await Promise.all(times(100, () => request(app).get('/')));

      Object.values(tokens).forEach((calls) => expect(calls).toBeGreaterThan(0));

      await Promise.all(Object.keys(tokens).map((token) => middleware.removeToken(token)));
    });

    test('it should not forward ratelimit and scope information', async () => {
      proxyReply('GET', '/', 200).persist().delay(250);

      return request(app)
        .get('/')
        .then(({ headers }) => {
          expect(Object.keys(headers).filter((h) => h.indexOf('ratelimit') >= 0)).toHaveLength(0);
          expect(Object.keys(headers).filter((h) => h.indexOf('scopes') >= 0)).toHaveLength(0);
        });
    });

    test('it should stop routing requests to a token that answers 401', async () => {
      const revoked = repeat('j', 40);
      const warnings: string[] = [];
      middleware.on('warn', (message: string) => warnings.push(message));

      await middleware.removeToken(FAKE_TOKEN);
      let ready = new Promise((resolve) => middleware.once('ready', resolve));
      middleware.addToken(revoked);
      await ready;

      mockPool
        .intercept({
          path: '/repos/o/r',
          method: 'GET',
          headers: { authorization: `token ${revoked}` }
        })
        .reply(401, '', {
          headers: {
            'x-ratelimit-remaining': '59',
            'x-ratelimit-reset': `${Math.floor((Date.now() + 60 * 60 * 1000) / 1000)}`,
            'x-ratelimit-limit': '60'
          }
        });
      await request(app).get('/repos/o/r').expect(401);
      expect(warnings).toEqual([expect.stringContaining('ending jjjj disabled')]);

      ready = new Promise((resolve) => middleware.once('ready', resolve));
      middleware.addToken(FAKE_TOKEN);
      await ready;

      // Only the healthy token is intercepted; routing to the revoked one would fail with 502.
      mockPool
        .intercept({ path: '/', method: 'GET', headers: { authorization: `token ${FAKE_TOKEN}` } })
        .reply(200, '')
        .times(3);
      for (let index = 0; index < 3; index += 1) await request(app).get('/').expect(200);
    });

    test('the 4th consecutive 401 still reaches the client before the token is removed', async () => {
      const warnings: string[] = [];
      const logged: unknown[] = [];
      middleware.on('warn', (message: string) => warnings.push(message));
      middleware.on('log', (data: { status?: number }) => logged.push(data.status));
      workersOf(middleware).core[0].tokenState.unauthorizedHits = 3;
      proxyReply(
        'GET',
        '/repos/o/r',
        401,
        { message: 'Bad credentials' },
        { 'content-type': 'application/json' }
      );

      await request(app).get('/repos/o/r').expect(401, { message: 'Bad credentials' });

      expect(logged).toContain(401);
      await vi.waitFor(() => expect(middleware.tokens).toEqual([]));
      expect(warnings.at(-1)).toBe(
        `Token ending ${FAKE_TOKEN.slice(-4)} removed after 4 consecutive HTTP 401 responses`
      );
    });

    test('it should redact invalid tokens from rate-limit errors', async () => {
      const errors: string[] = [];
      middleware.on('error', (error) => errors.push(error.toString()));

      nock.cleanAll();
      nock('https://api.github.com', { allowUnmocked: false })
        .get('/rate_limit')
        .times(4)
        .reply(StatusCodes.UNAUTHORIZED);

      await expect(middleware.refreshRateLimits()).rejects.toThrow('Rate-limit refresh failed');

      expect(errors.join('\n')).not.toContain(FAKE_TOKEN);
      expect(errors.join('\n')).toContain(FAKE_TOKEN.slice(-4));
    });

    test('it should not update limits when "x-ratelimit-remaining" is not on header', async () => {
      mockPool.intercept({ path: '/', method: 'GET' }).reply(401, '', {
        headers: {
          'x-ratelimit-reset': `${Math.floor((Date.now() + 60 * 60 * 1000) / 1000)}`
        }
      });

      await request(app).get('/').expect(401);
    });

    test('it should allow users to override authorization header', async () => {
      const token = repeat('i', 40);
      const tokenStr = `token ${token}`;

      mockPool
        .intercept({ path: '/', method: 'GET', headers: { authorization: tokenStr } })
        .reply(401);
      proxyReply('GET', '/', 200).persist();

      await request(app).get('/').set('Authorization', tokenStr).expect(401);
      await request(app).get('/').expect(200);

      await middleware.destroy();
      middleware = new Middleware([FAKE_TOKEN], {
        requestTimeout,
        minRemaining: 0,
        overrideAuthorization: true,
        dispatcher: mockAgent
      });

      await request(app).get('/').set('Authorization', tokenStr).expect(200);
    });

    test('it should preserve upstream links when no external base URL is configured', async () => {
      const linkStr =
        '<https://api.github.com/repositories/000/tags?page=2>; rel="next", <https://api.github.com/repositories/000/tags?page=10>; rel="last"';

      proxyReply('GET', '/', 200, {}, { link: linkStr });

      await request(app)
        .get('/')
        .expect(({ headers }) => {
          expect(headers.link).toEqual(linkStr);
        });
    });

    test.each([
      'http://proxy.example/base',
      'https://proxy.example',
      'https://proxy.example/$edge'
    ])('it should rewrite redirects and links using trusted external base %s', async (baseUrl) => {
      await middleware.destroy();
      middleware = new Middleware([FAKE_TOKEN], {
        requestTimeout,
        minRemaining: 0,
        externalBaseUrl: baseUrl,
        dispatcher: mockAgent
      });
      await new Promise((resolve) => middleware.once('ready', resolve));

      const linkStr =
        '<https://api.github.com/repos/example?page=2>; rel="next", <https://other.example/?next=https://api.github.com/repos/other>; rel="other"';
      proxyReply('GET', '/redirect', StatusCodes.MOVED_TEMPORARILY, '', {
        location: 'https://api.github.com/repos/example',
        link: linkStr
      });
      proxyReply('GET', '/unrelated-location', StatusCodes.MOVED_TEMPORARILY, '', {
        location: 'https://other.example/redirect?next=https://api.github.com/repos/example',
        link: linkStr
      });

      await request(app)
        .get('/redirect')
        .expect(StatusCodes.MOVED_TEMPORARILY)
        .expect(({ headers }) => {
          expect(headers.location).toBe(`${baseUrl}/repos/example`);
          expect(headers.link).toBe(
            `<${baseUrl}/repos/example?page=2>; rel="next", <https://other.example/?next=https://api.github.com/repos/other>; rel="other"`
          );
        });

      await request(app)
        .get('/unrelated-location')
        .expect(StatusCodes.MOVED_TEMPORARILY)
        .expect(({ headers }) => {
          expect(headers.location).toBe(
            'https://other.example/redirect?next=https://api.github.com/repos/example'
          );
          expect(headers.link).toBe(
            `<${baseUrl}/repos/example?page=2>; rel="next", <https://other.example/?next=https://api.github.com/repos/other>; rel="other"`
          );
        });
    });

    test('should preserve origins when API and external paths begin with double slashes', async () => {
      await middleware.destroy();
      middleware = new Middleware([FAKE_TOKEN], {
        requestTimeout,
        minRemaining: 0,
        externalBaseUrl: 'https://proxy.example//edge',
        dispatcher: mockAgent
      });
      await new Promise((resolve) => middleware.once('ready', resolve));

      proxyReply('GET', '/double-slash', StatusCodes.MOVED_TEMPORARILY, '', {
        location: 'https://api.github.com//repos/example',
        link: '<https://api.github.com//repos/example>; rel="next"'
      });

      await request(app)
        .get('/double-slash')
        .expect(StatusCodes.MOVED_TEMPORARILY)
        .expect(({ headers }) => {
          expect(headers.location).toBe('https://proxy.example//edge//repos/example');
          expect(headers.link).toBe('<https://proxy.example//edge//repos/example>; rel="next"');
        });
    });

    test('it should apply headers to the worker named by x-ratelimit-resource', async () => {
      const { core, search } = workersOf(middleware);
      const coreBefore = { remaining: core[0].remaining, reset: core[0].reset };
      const reset = Math.floor(Date.now() / 1000) + 60;
      proxyReply('GET', '/issues-typed', StatusCodes.OK, '', {
        'x-ratelimit-resource': 'search',
        'x-ratelimit-remaining': '7',
        'x-ratelimit-limit': '10',
        'x-ratelimit-reset': `${reset}`
      });

      await request(app).get('/issues-typed').expect(StatusCodes.OK);

      expect(search[0]).toMatchObject({ remaining: 7, reset });
      expect(core[0]).toMatchObject({
        remaining: coreBefore.remaining - 1,
        reset: coreBefore.reset
      });
    });

    test.each(['unknown', '__proto__'])(
      'it should ignore rate-limit headers for resource %s',
      async (resource) => {
        const workers = workersOf(middleware);
        const snapshot = (): unknown =>
          Object.values(workers).map(([worker]) => [worker.remaining, worker.reset]);
        const before = snapshot();
        proxyReply('GET', '/unknown-resource', StatusCodes.OK, '', {
          'x-ratelimit-resource': resource,
          'x-ratelimit-remaining': '1',
          'x-ratelimit-reset': '1'
        });

        await request(app).get('/unknown-resource').expect(StatusCodes.OK);

        const after = snapshot() as Array<[number, number]>;
        const expected = before as Array<[number, number]>;
        expected[0] = [expected[0][0] - 1, expected[0][1]];
        expect(after).toEqual(expected);
      }
    );

    describe('rate-limit errors on a pool token', () => {
      const THIRD_TOKEN = `${repeat('v', 39)}2`;
      const LIMITED_BODY = JSON.stringify({
        message: 'API rate limit exceeded for user ID 1',
        padding: 'z'.repeat(1000)
      });

      async function addTokens(...tokens: string[]): Promise<void> {
        for (const token of tokens) {
          const ready = new Promise((resolve) => middleware.once('ready', resolve));
          middleware.addToken(token);
          await ready;
        }
      }

      function replyAs(token: string, status: number, body = '', headers = {}) {
        return mockPool
          .intercept({ path: '/', method: 'GET', headers: { authorization: `token ${token}` } })
          .reply(status, body, { headers });
      }

      function blockedFor(index: number): number {
        return workersOf(middleware).core[index].tokenState.blockedUntil - Date.now();
      }

      test('a 403 rate-limit message with remaining > 0 pauses the token and retries', async () => {
        await addTokens(SECOND_TOKEN);
        const warnings: string[] = [];
        middleware.on('warn', (message: string) => warnings.push(message));
        replyAs(FAKE_TOKEN, 403, LIMITED_BODY, {
          'x-ratelimit-limit': '5000',
          'x-ratelimit-remaining': '3000',
          'x-ratelimit-used': '2000',
          'x-ratelimit-reset': '2000000000',
          'x-ratelimit-resource': 'core',
          'x-github-request-id': 'DD76:587E4'
        });
        replyAs(SECOND_TOKEN, 200, 'second');

        await request(app).get('/').expect(200, 'second');

        expect(blockedFor(0)).toBeGreaterThan(59000);
        expect(blockedFor(0)).toBeLessThanOrEqual(60000);
        const diagnostic = warnings.find((message) => message.includes('got HTTP 403'));
        expect(diagnostic).toContain('Token ending tttt got HTTP 403 for GET /');
        for (const header of [
          'x-ratelimit-limit=5000',
          'x-ratelimit-remaining=3000',
          'x-ratelimit-used=2000',
          'x-ratelimit-reset=2000000000',
          'x-ratelimit-resource=core',
          'retry-after=-',
          'x-github-request-id=DD76:587E4',
          'API rate limit exceeded for user ID 1'
        ]) {
          expect(diagnostic).toContain(header);
        }
        expect(diagnostic).not.toContain('z'.repeat(500));
        for (const message of warnings) expect(message).not.toContain(FAKE_TOKEN);
      });

      test.each([
        [429, { 'retry-after': '120' }],
        [403, { 'retry-after': '120' }]
      ])('a %i with retry-after is retried and honours retry-after', async (status, headers) => {
        await addTokens(SECOND_TOKEN);
        middleware.on('warn', () => undefined);
        replyAs(FAKE_TOKEN, status, '', { ...headers, 'x-ratelimit-remaining': '4000' });
        // Only the second token is intercepted; routing to the blocked token would fail with 502.
        replyAs(SECOND_TOKEN, 200, '').times(5);

        for (let index = 0; index < 5; index += 1) await request(app).get('/').expect(200);
        expect(blockedFor(0)).toBeGreaterThan(119000);
        expect(blockedFor(0)).toBeLessThanOrEqual(120000);
      });

      test('a permission 403 is forwarded without pausing or retrying', async () => {
        await addTokens(SECOND_TOKEN);
        middleware.on('warn', () => undefined);
        const body = JSON.stringify({ message: 'Resource not accessible by integration' });
        replyAs(FAKE_TOKEN, 403, body, { 'x-ratelimit-remaining': '4000' });
        replyAs(SECOND_TOKEN, 403, body, { 'x-ratelimit-remaining': '4000' });

        await request(app).get('/').expect(403, body);

        expect(mockAgent.pendingInterceptors()).toHaveLength(1);
        expect(blockedFor(0)).toBeLessThanOrEqual(0);
        expect(blockedFor(1)).toBeLessThanOrEqual(0);
      });

      test('the last rate-limit 403 is forwarded intact after the bounded attempts', async () => {
        await addTokens(SECOND_TOKEN, THIRD_TOKEN);
        const warnings: string[] = [];
        middleware.on('warn', (message: string) => warnings.push(message));
        for (const token of [FAKE_TOKEN, SECOND_TOKEN, THIRD_TOKEN]) {
          replyAs(token, 403, LIMITED_BODY, {
            'content-type': 'application/json',
            'x-github-request-id': `id-${token.slice(-1)}`,
            'x-ratelimit-remaining': '3000'
          });
        }

        const response = await request(app).get('/').expect(403, LIMITED_BODY);

        expect(response.headers['content-type']).toBe('application/json');
        expect(response.headers['x-github-request-id']).toMatch(/^id-/);
        expect(response.headers['x-ratelimit-remaining']).toBeUndefined();
        expect(mockAgent.pendingInterceptors()).toHaveLength(0);
        expect(warnings.filter((message) => message.includes('got HTTP 403'))).toHaveLength(3);
        for (const index of [0, 1, 2]) expect(blockedFor(index)).toBeGreaterThan(0);
      });

      test('requests with their own Authorization are never retried or paused', async () => {
        await addTokens(SECOND_TOKEN);
        const warn = vi.fn();
        middleware.on('warn', warn);
        mockPool
          .intercept({ path: '/', method: 'GET', headers: { authorization: 'token caller' } })
          .reply(403, LIMITED_BODY, { headers: { 'x-ratelimit-remaining': '0' } });

        await request(app).get('/').set('Authorization', 'token caller').expect(403, LIMITED_BODY);

        expect(blockedFor(0)).toBeLessThanOrEqual(0);
        expect(blockedFor(1)).toBeLessThanOrEqual(0);
        expect(warn).not.toHaveBeenCalled();
      });
    });
  });
});
type WorkerInternals = {
  remaining: number;
  reset: number;
  minRemaining: number;
  tokenState: {
    blockedUntil: number;
    backoffHits: number;
    disabled: boolean;
    unauthorizedHits: number;
  };
  canAcceptWork: () => boolean;
  schedule: (req: Request, res: Response) => Promise<void>;
  updateTokenState: (
    status: number,
    headers: Record<string, string>,
    remaining: string | undefined,
    body?: string
  ) => void;
};

function workersOf(
  middleware: Middleware
): Record<'core' | 'search' | 'code_search' | 'graphql', WorkerInternals[]> {
  return (
    middleware as unknown as {
      workersByResource: Record<'core' | 'search' | 'code_search' | 'graphql', WorkerInternals[]>;
    }
  ).workersByResource;
}

describe('Rate-limit compliance', () => {
  let fetch: ReturnType<typeof vi.spyOn>;
  let middleware: Middleware;

  beforeEach(async () => {
    vi.useFakeTimers({ now: 1700000000000 });
    fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(rateLimitResponse());
    middleware = new Middleware([FAKE_TOKEN, SECOND_TOKEN], {
      queueWaitTimeout: 120000,
      requestLifetimeTimeout: 120000
    });
    await middleware.refreshRateLimits();
  });

  afterEach(async () => {
    await middleware.destroy();
    fetch.mockRestore();
    vi.useRealTimers();
  });

  test('retry-after blocks every resource of the token for N seconds only', () => {
    const workers = workersOf(middleware);
    workers.core[0].updateTokenState(403, { 'retry-after': '30' }, '4000');

    for (const resource of Object.values(workers)) {
      expect(resource[0].canAcceptWork()).toBe(false);
      expect(resource[1].canAcceptWork()).toBe(true);
    }
    vi.advanceTimersByTime(29999);
    expect(workers.search[0].canAcceptWork()).toBe(false);
    vi.advanceTimersByTime(1);
    for (const resource of Object.values(workers)) expect(resource[0].canAcceptWork()).toBe(true);
  });

  test('secondary limits without headers wait at least 60s with exponential backoff', () => {
    const [worker] = workersOf(middleware).core;
    const blockedFor = (): number => worker.tokenState.blockedUntil - Date.now();

    worker.updateTokenState(429, {}, '4000');
    expect(blockedFor()).toBe(60000);
    vi.advanceTimersByTime(60000);
    worker.updateTokenState(429, {}, '4000');
    expect(blockedFor()).toBe(120000);
    vi.advanceTimersByTime(120000);
    worker.updateTokenState(429, {}, '4000');
    expect(blockedFor()).toBe(240000);
    vi.advanceTimersByTime(240000);

    worker.updateTokenState(200, {}, '4000');
    worker.updateTokenState(429, {}, '4000');
    expect(blockedFor()).toBe(60000);
  });

  test('permission 403 and primary-limit responses do not block the token', () => {
    const [worker] = workersOf(middleware).core;
    const reset = `${Math.floor(Date.now() / 1000) + 600}`;
    worker.updateTokenState(403, {}, '4000');
    worker.updateTokenState(403, { 'x-ratelimit-reset': reset, 'x-ratelimit-remaining': '0' }, '0');
    worker.updateTokenState(
      429,
      { 'x-ratelimit-reset': reset, 'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '0' },
      '0'
    );
    expect(worker.tokenState.blockedUntil).toBe(0);
    expect(worker.canAcceptWork()).toBe(true);
  });

  test.each([
    ['a past reset', { 'x-ratelimit-reset': `${Math.floor(1700000000000 / 1000) - 1}` }],
    ['a missing reset', {}],
    ['an invalid reset', { 'x-ratelimit-reset': 'soon' }],
    [
      'another resource',
      {
        'x-ratelimit-reset': `${Math.floor(1700000000000 / 1000) + 600}`,
        'x-ratelimit-resource': 'search'
      }
    ],
    [
      'an unknown resource',
      {
        'x-ratelimit-reset': `${Math.floor(1700000000000 / 1000) + 600}`,
        'x-ratelimit-resource': 'unknown'
      }
    ]
  ])('a 403 with remaining=0 and %s backs off for 60s', (_label, headers) => {
    const [worker] = workersOf(middleware).core;
    worker.updateTokenState(403, { ...headers, 'x-ratelimit-remaining': '0' }, '0');
    expect(worker.tokenState.blockedUntil - Date.now()).toBe(60000);
  });

  test('the reset is compared against GitHub time', () => {
    const [worker] = workersOf(middleware).core;
    (worker.tokenState as { clockOffset?: number }).clockOffset = 120000;
    worker.updateTokenState(
      403,
      {
        'x-ratelimit-reset': `${Math.floor(Date.now() / 1000) + 60}`,
        'x-ratelimit-remaining': '0'
      },
      '0'
    );
    expect(worker.tokenState.blockedUntil - Date.now()).toBe(60000);
  });

  test('concurrent rate-limit 403s of one event produce a single 60s pause', () => {
    const [worker] = workersOf(middleware).core;
    middleware.on('warn', () => undefined);
    const body = 'API rate limit exceeded for user ID 1';
    for (let index = 0; index < 10; index += 1) worker.updateTokenState(403, {}, '3000', body);
    expect(worker.tokenState.blockedUntil - Date.now()).toBe(60000);
    expect(worker.tokenState.backoffHits).toBe(1);

    // A longer retry-after still extends the pause without a backoff step.
    worker.updateTokenState(429, { 'retry-after': '300' }, '3000');
    expect(worker.tokenState.blockedUntil - Date.now()).toBe(300000);
    expect(worker.tokenState.backoffHits).toBe(1);
  });

  test.each([403, 429])('retry-after takes precedence over remaining=0 on %i', (status) => {
    const workers = workersOf(middleware);
    workers.core[0].updateTokenState(status, { 'retry-after': '30' }, '0');

    expect(workers.core[0].tokenState.blockedUntil - Date.now()).toBe(30000);
    for (const resource of Object.values(workers)) expect(resource[0].canAcceptWork()).toBe(false);
  });

  test.each(['', '   '])('blank retry-after %j falls back to the 60s backoff', (retryAfter) => {
    const [worker] = workersOf(middleware).core;
    worker.updateTokenState(429, { 'retry-after': retryAfter }, '4000');
    expect(worker.tokenState.blockedUntil - Date.now()).toBe(60000);
  });

  test('requests fail fast with 503 when every token is disabled', async () => {
    middleware.on('warn', () => undefined);
    for (const worker of workersOf(middleware).core) worker.updateTokenState(401, {}, undefined);
    const { req, res, status } = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });

    await middleware.schedule(req, res);

    expect(status).toHaveBeenCalledWith(StatusCodes.SERVICE_UNAVAILABLE);
  });

  test('the dispatcher wakes when the secondary block expires', async () => {
    await middleware.removeToken(SECOND_TOKEN);
    const [worker] = workersOf(middleware).core;
    const schedule = vi.spyOn(worker, 'schedule').mockResolvedValue(undefined);
    const { req, res } = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });

    worker.updateTokenState(429, { 'retry-after': '30' }, '4000');
    await middleware.schedule(req, res);
    await vi.advanceTimersByTimeAsync(29999);
    expect(schedule).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(schedule).toHaveBeenCalledTimes(1);
  });

  test('a refresh failing with 401 disables the token without retries', async () => {
    const warnings: string[] = [];
    middleware.on('warn', (message: string) => warnings.push(message));
    middleware.on('error', () => undefined);
    fetch.mockClear();
    fetch.mockResolvedValue(rateLimitResponse(undefined, StatusCodes.UNAUTHORIZED));

    await expect(middleware.refreshRateLimits()).rejects.toThrow('after 1 attempts');

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(warnings).toHaveLength(2);
    for (const resource of Object.values(workersOf(middleware))) {
      expect(resource.map((worker) => worker.canAcceptWork())).toEqual([false, false]);
    }
  });

  describe('tokens answering 401', () => {
    const REFRESH_MS = 15 * 60 * 1000;
    let warnings: string[];

    beforeEach(() => {
      warnings = [];
      middleware.on('warn', (message: string) => warnings.push(message));
      middleware.on('error', () => undefined);
    });

    test('a periodic /rate_limit success re-enables a token disabled by a 401', async () => {
      const [worker] = workersOf(middleware).core;
      worker.updateTokenState(401, {}, undefined);
      expect(worker.canAcceptWork()).toBe(false);

      await vi.advanceTimersByTimeAsync(REFRESH_MS);

      expect(worker.tokenState.disabled).toBe(false);
      for (const resource of Object.values(workersOf(middleware))) {
        expect(resource[0].canAcceptWork()).toBe(true);
      }
      expect(warnings).toEqual([
        expect.stringContaining('ending ' + FAKE_TOKEN.slice(-4) + ' disabled'),
        `Token ending ${FAKE_TOKEN.slice(-4)} re-enabled: /rate_limit succeeded`
      ]);
    });

    test('probes answering 401 remove the token after 4 consecutive 401s', async () => {
      fetch.mockImplementation(async (input: unknown, init?: RequestInit) =>
        String(input).endsWith('/rate_limit') &&
        (init?.headers as Record<string, string>).authorization === `token ${FAKE_TOKEN}`
          ? rateLimitResponse(undefined, StatusCodes.UNAUTHORIZED)
          : rateLimitResponse()
      );
      const [worker] = workersOf(middleware).core;
      worker.updateTokenState(401, {}, undefined);

      for (let refresh = 1; refresh < 3; refresh += 1)
        await vi.advanceTimersByTimeAsync(REFRESH_MS);
      expect(worker.tokenState.unauthorizedHits).toBe(3);
      expect(worker.tokenState.disabled).toBe(true);
      expect(middleware.tokens).toEqual([FAKE_TOKEN, SECOND_TOKEN]);

      await vi.advanceTimersByTimeAsync(REFRESH_MS);
      expect(middleware.tokens).toEqual([SECOND_TOKEN]);
      expect(warnings.at(-1)).toBe(
        `Token ending ${FAKE_TOKEN.slice(-4)} removed after 4 consecutive HTTP 401 responses`
      );
    });

    test('a passing probe keeps counting 401s of proxied requests', async () => {
      const [worker] = workersOf(middleware).core;
      for (let hit = 1; hit < 4; hit += 1) {
        worker.updateTokenState(401, {}, undefined);
        // Requests in flight when the token got disabled count once.
        worker.updateTokenState(401, {}, undefined);
        expect(worker.tokenState.unauthorizedHits).toBe(hit);
        await vi.advanceTimersByTimeAsync(REFRESH_MS);
        expect(worker.tokenState.disabled).toBe(false);
      }
      expect(middleware.tokens).toEqual([FAKE_TOKEN, SECOND_TOKEN]);

      worker.updateTokenState(401, {}, undefined);
      expect(middleware.tokens).toEqual([SECOND_TOKEN]);
    });

    test('a probe 401 after a request 401 of the same blip counts once', async () => {
      const [worker] = workersOf(middleware).core;
      let answer: (response: globalThis.Response) => void = () => undefined;
      fetch.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
      const refresh = middleware.refreshRateLimits().catch(() => undefined);

      worker.updateTokenState(401, {}, undefined);
      answer(rateLimitResponse(undefined, StatusCodes.UNAUTHORIZED));
      await refresh;

      expect(worker.tokenState.unauthorizedHits).toBe(1);
    });

    test('the probe of a disabled token retries 5xx and network errors', async () => {
      const [worker] = workersOf(middleware).core;
      worker.updateTokenState(401, {}, undefined);
      fetch
        .mockResolvedValueOnce(rateLimitResponse(undefined, StatusCodes.BAD_GATEWAY))
        .mockRejectedValueOnce(new Error('network unavailable'));

      const refresh = middleware.refreshRateLimits();
      await vi.advanceTimersByTimeAsync(1000);
      await refresh;

      expect(worker.tokenState.disabled).toBe(false);
    });

    test('a queued request dispatches once /rate_limit re-enables the token', async () => {
      const [worker, other] = workersOf(middleware).core;
      other.updateTokenState(429, { 'retry-after': '3600' }, '4000');
      worker.updateTokenState(401, {}, undefined);
      const schedule = vi.spyOn(worker, 'schedule').mockResolvedValue(undefined);
      const { req, res } = createStateAwareRequestResponse({
        headersSent: false,
        writableEnded: false,
        destroyed: false
      });

      await middleware.schedule(req, res);
      await vi.advanceTimersByTimeAsync(1000);
      expect(schedule).not.toHaveBeenCalled();

      await middleware.refreshRateLimits();
      await vi.advanceTimersByTimeAsync(0);
      expect(schedule).toHaveBeenCalledTimes(1);
    });

    test('a successful proxied request resets the 401 count', async () => {
      const [worker] = workersOf(middleware).core;
      worker.updateTokenState(401, {}, undefined);
      await vi.advanceTimersByTimeAsync(REFRESH_MS);
      expect(worker.tokenState.unauthorizedHits).toBe(1);

      worker.updateTokenState(200, {}, '4000');
      expect(worker.tokenState.unauthorizedHits).toBe(0);
    });
  });

  test('search and code_search scale minRemaining while core keeps the configured value', () => {
    const { core, search, code_search: codeSearch } = workersOf(middleware);
    const served = (worker: WorkerInternals, remaining: number): number => {
      worker.remaining = remaining;
      let count = 0;
      while (worker.canAcceptWork()) {
        worker.remaining -= 1;
        count += 1;
      }
      return count;
    };

    expect(served(search[0], 30)).toBe(27);
    expect(served(codeSearch[0], 10)).toBe(9);
    expect(core[0].minRemaining).toBe(100);
    expect(served(core[0], 150)).toBe(50);
  });
});
describe('Dispatch selection, request queue and account guard', () => {
  type RouterInternals = {
    queues: { core: { enqueue: (req: Request, res: Response) => void } };
    dispatch: (resource: 'core') => void;
    clients: Array<{ account?: { id: number; login: string } }>;
  };
  const internals = (middleware: Middleware): RouterInternals =>
    middleware as unknown as RouterInternals;
  const newRequest = (): ReturnType<typeof createStateAwareRequestResponse> =>
    createStateAwareRequestResponse({ headersSent: false, writableEnded: false, destroyed: false });

  let github: ReturnType<typeof spyOnGitHubFetch>;

  afterEach(() => {
    github?.spy.mockRestore();
    vi.useRealTimers();
  });

  type PickWorker = WorkerInternals & {
    reservations: number;
    tokenState: {
      blockedUntil: number;
      disabled: boolean;
      cpu: { entries: Array<[number, number]>; total: number };
    };
    queue: { concurrency: number };
  };

  /** Tokens with distinct accounts; schedule is mocked and records which token got each request. */
  async function pickSetup(
    count: number,
    random: () => number,
    minRemaining = 0
  ): Promise<{
    middleware: Middleware;
    workers: PickWorker[];
    run: (requests: number) => number[];
  }> {
    github = spyOnGitHubFetch();
    github.fetch.mockResolvedValue(rateLimitResponse());
    const tokens = times(count, (index) => repeat(String.fromCharCode(97 + index), 40));
    const middleware = new Middleware(tokens, { minRemaining, random });
    await middleware.refreshRateLimits();
    const workers = workersOf(middleware).core as unknown as PickWorker[];
    const order: number[] = [];
    workers.forEach((worker, index) => {
      worker.remaining = 5000;
      vi.spyOn(worker, 'schedule').mockImplementation(async () => {
        order.push(index);
      });
    });
    const run = (requests: number): number[] => {
      order.length = 0;
      for (let index = 0; index < requests; index += 1) {
        const { req, res } = newRequest();
        internals(middleware).queues.core.enqueue(req, res);
      }
      internals(middleware).dispatch('core');
      return [...order];
    };
    return { middleware, workers, run };
  }

  /** A random source that returns `values` in order, then repeats the last one. */
  const sequence =
    (...values: number[]): (() => number) =>
    () =>
      values.length > 1 ? (values.shift() as number) : values[0];

  test('spreads work over the eligible tokens instead of pinning the earliest reset', async () => {
    const { middleware, workers, run } = await pickSetup(4, seededRandom(7));
    try {
      workers.forEach((worker, index) => {
        worker.reset = 2000000000 + index * 600;
      });
      const counts = [0, 0, 0, 0];
      for (const index of run(40)) counts[index] += 1;
      expect(counts.filter((count) => count > 0).length).toBeGreaterThanOrEqual(3);
      expect(counts[0]).toBeLessThan(40);
    } finally {
      await middleware.destroy();
    }
  });

  test('of the two sampled tokens, fewer account requests in flight wins, then more headroom', async () => {
    // Each pick draws two numbers: 0.1 samples token 0 first, 0.9 samples token 1 first.
    const { middleware, workers, run } = await pickSetup(2, sequence(0.1, 0.5, 0.9, 0.5, 0.1));
    try {
      // Token 0 has work in flight on another resource of the same account.
      const graphql0 = workersOf(middleware).graphql[0] as unknown as PickWorker;
      graphql0.reservations = 2;
      expect(run(1)).toEqual([1]);
      graphql0.reservations = 0;

      // Same load: more headroom above the reserve wins over the token sampled first.
      workers[0].remaining = 4000;
      workers[1].remaining = 3000;
      expect(run(1)).toEqual([0]);
      workers[0].remaining = 3000;
      workers[1].remaining = 4000;
      expect(run(1)).toEqual([1]);

      // Full tie: the first sampled token (token 0 for 0.1).
      workers[0].remaining = 4000;
      expect(run(1)).toEqual([0]);
    } finally {
      await middleware.destroy();
    }
  });

  test('a token whose window has passed counts as full headroom, so it gets probed', async () => {
    // 0.9 samples token 1 first; token 0 still shows the old window's remaining.
    const { middleware, workers, run } = await pickSetup(2, sequence(0.9, 0.5));
    try {
      workers[0].remaining = 0;
      workers[0].reset = 1;
      workers[1].remaining = 4000;
      expect(run(1)).toEqual([0]);
    } finally {
      await middleware.destroy();
    }
  });

  test('full, paused, disabled, reserve-bound or out-of-budget tokens are never picked', async () => {
    const { middleware, workers, run } = await pickSetup(6, seededRandom(3), 100);
    try {
      workers[0].reservations = workers[0].queue.concurrency;
      workers[1].tokenState.blockedUntil = Date.now() + 60000;
      workers[2].tokenState.disabled = true;
      workers[3].remaining = 100;
      workers[3].reset = 4000000000;
      workers[4].tokenState.cpu.entries.push([Date.now(), 90000]);
      workers[4].tokenState.cpu.total = 90000;
      // Token 5 is the single eligible one: it gets every request.
      expect(run(10)).toEqual(times(10, () => 5));
    } finally {
      await middleware.destroy();
    }
  });

  test('a worker retry goes back to the queue head and bypasses the capacity limit', async () => {
    github = spyOnGitHubFetch();
    github.fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN], {
      minRemaining: 0,
      maxQueueDepthPerWorker: 1
    });

    try {
      await middleware.refreshRateLimits();
      const [worker] = workersOf(middleware).core as unknown as Array<
        WorkerInternals &
          EventEmitter & {
            tokenState: { cpu: { entries: Array<[number, number]>; total: number } };
          }
      >;
      const cpu = worker.tokenState.cpu;
      worker.remaining = 5000;
      const schedule = vi.spyOn(worker, 'schedule').mockResolvedValue(undefined);
      const [first, second, third] = [newRequest(), newRequest(), newRequest()];

      await middleware.schedule(first.req, first.res);
      await vi.waitFor(() => expect(schedule).toHaveBeenCalledTimes(1));
      // Exhaust the token's CPU budget, then free it again below.
      cpu.entries.push([Date.now(), 90000]);
      cpu.total = 90000;
      await middleware.schedule(second.req, second.res);

      worker.emit('retry', first.req, first.res);
      await middleware.schedule(third.req, third.res);

      const queue = middleware.getQueue('core');
      expect(first.status).not.toHaveBeenCalled();
      expect(third.status).toHaveBeenCalledWith(StatusCodes.SERVICE_UNAVAILABLE);
      expect(queue.items.map((item) => item.req)).toEqual([first.req, second.req]);

      cpu.entries = [];
      cpu.total = 0;
      internals(middleware).dispatch('core');
      expect(schedule.mock.calls.map(([req]) => req)).toEqual([first.req, first.req, second.req]);
    } finally {
      await middleware.destroy();
    }
  });

  test('queue removal keeps FIFO order and head insertions are served first', async () => {
    github = spyOnGitHubFetch();
    github.fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN]);

    try {
      const queue = middleware.getQueue('core');
      const requests = times(5, newRequest);
      for (const { req, res } of requests.slice(0, 4)) queue.enqueue(req, res);

      expect(queue.remove(requests[1].req, requests[1].res)).toBe(true);
      expect(queue.remove(requests[1].req, requests[1].res)).toBe(false);
      expect(queue.remove(requests[2].req, requests[0].res)).toBe(false);
      queue.enqueue(requests[4].req, requests[4].res, true);

      expect(queue.size).toBe(4);
      const served = times(4, () => queue.dequeue()?.req);
      expect(served).toEqual([4, 0, 2, 3].map((index) => requests[index].req));
      expect(queue.dequeue()).toBeUndefined();
    } finally {
      await middleware.destroy();
    }
  });

  test('rejects a second token of the same GitHub account with a warning', async () => {
    github = spyOnGitHubFetch(() => accountResponse(1, 'octocat'));
    github.fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN, SECOND_TOKEN]);
    const warnings: string[] = [];
    middleware.on('warn', (message: string) => warnings.push(message));

    try {
      await middleware.refreshRateLimits();
      await vi.waitFor(() => expect(middleware.tokens).toHaveLength(1));
      expect(warnings).toEqual([expect.stringMatching(/rejected: GitHub account octocat/)]);
      expect(workersOf(middleware).core).toHaveLength(1);
    } finally {
      await middleware.destroy();
    }
  });

  test('accepts tokens of distinct GitHub accounts', async () => {
    github = spyOnGitHubFetch();
    github.fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN, SECOND_TOKEN]);
    const warnings = vi.fn();
    middleware.on('warn', warnings);

    try {
      await middleware.refreshRateLimits();
      await vi.waitFor(() =>
        expect(internals(middleware).clients.every((client) => client.account)).toBe(true)
      );
      expect(middleware.tokens).toEqual([FAKE_TOKEN, SECOND_TOKEN]);
      expect(warnings).not.toHaveBeenCalled();
    } finally {
      await middleware.destroy();
    }
  });

  test('stops account lookups for a token whose /user responds with a plain 403', async () => {
    vi.useFakeTimers();
    const accountFor = vi.fn(() => accountResponse(0, '', StatusCodes.FORBIDDEN));
    github = spyOnGitHubFetch(accountFor);
    github.fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN]);

    try {
      await middleware.refreshRateLimits();
      await vi.advanceTimersByTimeAsync(5000);
      expect(accountFor).toHaveBeenCalledTimes(1);

      await middleware.refreshRateLimits();
      await vi.advanceTimersByTimeAsync(5000);
      expect(accountFor).toHaveBeenCalledTimes(1);
      expect(internals(middleware).clients[0]).not.toHaveProperty('account');
      expect(workersOf(middleware).core[0].tokenState.disabled).toBe(false);
    } finally {
      await middleware.destroy();
    }
  });

  test('disables a token whose /user responds 401', async () => {
    vi.useFakeTimers();
    const accountFor = vi.fn(() => accountResponse(0, '', StatusCodes.UNAUTHORIZED));
    github = spyOnGitHubFetch(accountFor);
    github.fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN]);
    const warnings: string[] = [];
    middleware.on('warn', (message: string) => warnings.push(message));

    try {
      await middleware.refreshRateLimits();
      await vi.advanceTimersByTimeAsync(5000);
      expect(accountFor).toHaveBeenCalledTimes(1);
      expect(workersOf(middleware).core[0].tokenState.disabled).toBe(true);
      // Disabled for being invalid, not merely skipped as an unresolvable account.
      expect(internals(middleware).clients[0]).not.toHaveProperty('accountUnresolvable');
      expect(warnings).toEqual([expect.stringMatching(/disabled: \/user responded with HTTP 401/)]);
    } finally {
      await middleware.destroy();
    }
  });

  test.each([{ 'x-ratelimit-remaining': '0' }, { 'retry-after': '60' }])(
    'retries the account lookup on a later refresh after a rate-limited 403 (%o)',
    async (headers) => {
      vi.useFakeTimers();
      const accountFor = vi.fn(() => accountResponse(0, '', StatusCodes.FORBIDDEN, headers));
      github = spyOnGitHubFetch(accountFor);
      github.fetch.mockResolvedValue(rateLimitResponse());
      const middleware = new Middleware([FAKE_TOKEN]);

      try {
        await middleware.refreshRateLimits();
        await vi.advanceTimersByTimeAsync(5000);
        const lookups = accountFor.mock.calls.length;

        accountFor.mockReturnValue(accountResponse(7, 'octocat'));
        await middleware.refreshRateLimits();
        await vi.advanceTimersByTimeAsync(0);
        expect(accountFor).toHaveBeenCalledTimes(lookups + 1);
        expect(internals(middleware).clients[0].account).toEqual({ id: 7, login: 'octocat' });
      } finally {
        await middleware.destroy();
      }
    }
  );

  test('skips the account lookup while the token has no core quota left', async () => {
    const accountFor = vi.fn(() => accountResponse(7, 'octocat'));
    github = spyOnGitHubFetch(accountFor);
    github.fetch.mockResolvedValue(
      rateLimitResponse({
        ...RATE_LIMIT_RESOURCES,
        core: { limit: 5000, remaining: 0, reset: 2000000000 }
      })
    );
    const middleware = new Middleware([FAKE_TOKEN]);

    try {
      await middleware.refreshRateLimits();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(accountFor).not.toHaveBeenCalled();
    } finally {
      await middleware.destroy();
    }
  });

  test('accepts a replacement token while the old token of the account is disabled', async () => {
    github = spyOnGitHubFetch(() => accountResponse(1, 'octocat'));
    github.fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN]);
    const warnings: string[] = [];
    middleware.on('warn', (message: string) => warnings.push(message));

    try {
      await middleware.refreshRateLimits();
      await vi.waitFor(() => expect(internals(middleware).clients[0].account).toBeDefined());
      workersOf(middleware).core[0].updateTokenState(401, {}, undefined);
      github.fetch.mockImplementation(async (_input, init) =>
        (init?.headers as Record<string, string>).authorization === `token ${FAKE_TOKEN}`
          ? rateLimitResponse(undefined, StatusCodes.UNAUTHORIZED)
          : rateLimitResponse()
      );

      middleware.addToken(SECOND_TOKEN);
      await middleware.refreshRateLimits().catch(() => undefined);
      await vi.waitFor(() => expect(internals(middleware).clients[1]?.account).toBeDefined());
      expect(middleware.tokens).toEqual([FAKE_TOKEN, SECOND_TOKEN]);
      expect(warnings.filter((message) => message.includes('rejected'))).toEqual([]);

      // The old token recovers: its account is resolved again and deduplicated.
      github.fetch.mockResolvedValue(rateLimitResponse());
      await middleware.refreshRateLimits();
      await vi.waitFor(() => expect(middleware.tokens).toEqual([SECOND_TOKEN]));
      expect(warnings).toContainEqual(
        expect.stringContaining(`ending ${FAKE_TOKEN.slice(-4)} re-enabled`)
      );
      expect(warnings).toContainEqual(expect.stringContaining('rejected: GitHub account octocat'));
    } finally {
      await middleware.destroy();
    }
  });

  test('keeps a token while its account lookup fails and retries with backoff', async () => {
    vi.useFakeTimers();
    const accountFor = vi
      .fn<() => Promise<globalThis.Response>>()
      .mockRejectedValueOnce(new Error('network unavailable'))
      .mockResolvedValue(accountResponse(1, 'octocat'));
    github = spyOnGitHubFetch(accountFor);
    github.fetch.mockResolvedValue(rateLimitResponse());
    const middleware = new Middleware([FAKE_TOKEN, SECOND_TOKEN]);
    const errors = vi.fn();
    middleware.on('error', errors);
    middleware.on('warn', () => undefined);

    try {
      await middleware.refreshRateLimits();
      await vi.advanceTimersByTimeAsync(0);
      expect(accountFor).toHaveBeenCalledTimes(2);
      expect(middleware.tokens).toHaveLength(2);

      await vi.advanceTimersByTimeAsync(250);
      expect(accountFor).toHaveBeenCalledTimes(3);
      expect(middleware.tokens).toHaveLength(1);
      expect(errors).not.toHaveBeenCalled();
    } finally {
      await middleware.destroy();
    }
  });
});

type BudgetWorker = {
  timeBudget: number;
  proxy: { proxy: (...args: never[]) => Promise<void> };
  canAcceptWork: (req?: Request) => boolean;
  schedule: (req: Request, res: Response) => Promise<void>;
  tokenState: {
    restPoints: { total: number };
    graphqlPoints: { total: number };
    contentMinute: { entries: unknown[]; total: number };
    contentHour: { entries: unknown[]; total: number };
    blockedUntil: number;
    mutationActive: boolean;
    mutationReadyAt: number;
  };
  queue: { add: (...args: never[]) => Promise<unknown> };
  destroy: () => Promise<void>;
};

type UpstreamOptions = {
  onResponse?: (data: { status: number; statusText: string; headers: object }) => Promise<void>;
};

describe('Per-token CPU budget and secondary-limit points', () => {
  let fetch: ReturnType<typeof vi.spyOn>;
  let middleware: Middleware;

  async function createMiddleware(
    opts: {
      timeBudgetMultiplier?: number;
      secondaryLimitFactor?: number;
      allowGraphQLMutations?: boolean;
      overrideAuthorization?: boolean;
      maxQueueDepthPerWorker?: number;
      requestLifetimeTimeout?: number;
    } = {},
    tokens: string[] = [FAKE_TOKEN]
  ): Promise<void> {
    middleware = new Middleware(tokens, {
      queueWaitTimeout: 120000,
      requestLifetimeTimeout: 120000,
      // GitHub's full limits; the default 0.9 factor has its own tests.
      secondaryLimitFactor: 1,
      ...opts
    });
    await middleware.refreshRateLimits();
  }

  function workers(): Record<'core' | 'search' | 'code_search' | 'graphql', BudgetWorker> {
    const all = workersOf(middleware) as unknown as Record<string, BudgetWorker[]>;
    return {
      core: all.core[0],
      search: all.search[0],
      code_search: all.code_search[0],
      graphql: all.graphql[0]
    };
  }

  /** Answer upstream calls instantly, reporting `duration` ms of measured upstream time. */
  function mockUpstream(worker: BudgetWorker, duration: number): ReturnType<typeof vi.fn> {
    const proxy = vi.fn(async (req: Request & { startedAt?: Date }, _res, options) => {
      const upstream = options as UpstreamOptions;
      req.startedAt = new Date(Date.now() - duration);
      await upstream.onResponse?.({ status: StatusCodes.OK, statusText: 'OK', headers: {} });
    });
    worker.proxy.proxy = proxy as unknown as BudgetWorker['proxy']['proxy'];
    return proxy;
  }

  function newRequest(method = 'GET'): { req: Request; res: Response } {
    const pair = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    pair.req.method = method;
    return pair;
  }

  async function run(worker: BudgetWorker, count: number, method = 'GET'): Promise<void> {
    for (let index = 0; index < count; index += 1) {
      const { req, res } = newRequest(method);
      await worker.schedule(req, res);
    }
  }

  async function submit(body: string): Promise<void> {
    const { req, res } = newRequest('POST');
    Object.assign(req, { url: '/graphql', path: '/graphql' });
    const scheduled = middleware.schedule(req, res);
    req.emit('data', Buffer.from(body));
    req.emit('end');
    await scheduled;
    await vi.advanceTimersByTimeAsync(0);
  }

  /** Keep upstream calls pending until `release` is called; `fail` rejects them instead. */
  function holdUpstream(worker: BudgetWorker): {
    proxy: ReturnType<typeof vi.fn>;
    release: () => void;
    fail: (error: Error) => void;
  } {
    let settle: (error?: Error) => void = () => undefined;
    const proxy = vi.fn(async (_req: Request, _res: Response, options) => {
      const error = await new Promise<Error | undefined>((resolve) => {
        settle = resolve;
      });
      if (error) throw error;
      await (options as UpstreamOptions).onResponse?.({
        status: StatusCodes.OK,
        statusText: 'OK',
        headers: {}
      });
    });
    worker.proxy.proxy = proxy as unknown as BudgetWorker['proxy']['proxy'];
    return { proxy, release: () => settle(), fail: (error) => settle(error) };
  }

  /** Empty the content-creation windows, for tests that only measure points. */
  function liftContentLimits(worker: BudgetWorker): void {
    for (const window of [worker.tokenState.contentMinute, worker.tokenState.contentHour]) {
      window.entries.length = 0;
      window.total = 0;
    }
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: 1700000000000 });
    fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(rateLimitResponse());
  });

  test('by default the CPU budget is 90% of the GitHub limit: 81s per token, 54s of it for GraphQL', async () => {
    await createMiddleware({ secondaryLimitFactor: undefined });
    const { core, graphql } = workers();
    mockUpstream(graphql, 18000);
    mockUpstream(core, 27000);

    await run(graphql, 3);
    expect(graphql.timeBudget).toBe(0);
    expect(graphql.canAcceptWork()).toBe(false);
    expect(core.timeBudget).toBe(27000);
    await run(core, 1);
    expect(core.timeBudget).toBe(0);
    expect(core.canAcceptWork()).toBe(false);
  });

  test('by default points are capped at 810 (REST) and 1800 (GraphQL) per minute', async () => {
    await createMiddleware({ secondaryLimitFactor: undefined });
    const { core, graphql } = workers();
    mockUpstream(core, 0);
    mockUpstream(graphql, 0);

    await run(core, 809);
    expect(core.canAcceptWork()).toBe(true);
    await run(core, 1);
    expect(core.canAcceptWork()).toBe(false);
    await run(graphql, 1799);
    expect(graphql.canAcceptWork()).toBe(true);
    await run(graphql, 1);
    expect(graphql.canAcceptWork()).toBe(false);
  });

  test('the factor scales CPU and points once; timeBudgetMultiplier scales only CPU', async () => {
    await createMiddleware({ secondaryLimitFactor: 0.5, timeBudgetMultiplier: 2 });
    const { core } = workers();
    mockUpstream(core, 0);
    await run(core, 450);
    expect(core.canAcceptWork()).toBe(false);
    expect(core.timeBudget).toBe(90000);

    vi.advanceTimersByTime(60000);
    mockUpstream(core, 45000);
    await run(core, 2);
    expect(core.timeBudget).toBe(0);
    expect(core.canAcceptWork()).toBe(false);
  });

  test('by default writes and mutations are capped at 72 per minute and 450 per hour', async () => {
    await createMiddleware({ secondaryLimitFactor: undefined });
    const { core, graphql } = workers();
    mockUpstream(core, 0);
    const mutation = { proxyContext: { isMutation: true } } as unknown as Request;
    const query = { proxyContext: { isMutation: false } } as unknown as Request;

    await run(core, 71, 'POST');
    expect(core.canAcceptWork(newRequest('DELETE').req)).toBe(true);
    await run(core, 1, 'PUT');
    expect(core.canAcceptWork(newRequest('PATCH').req)).toBe(false);
    expect(graphql.canAcceptWork(mutation)).toBe(false);
    expect(core.canAcceptWork(newRequest('GET').req)).toBe(true);
    expect(graphql.canAcceptWork(query)).toBe(true);

    // 72 per minute for five more minutes, then 18: 450 in the hour.
    for (let minute = 1; minute <= 6; minute += 1) {
      vi.advanceTimersByTime(60000);
      await run(core, minute < 6 ? 72 : 18, 'POST');
    }
    vi.advanceTimersByTime(60000);
    expect(core.canAcceptWork(newRequest('POST').req)).toBe(false);
    expect(core.canAcceptWork(newRequest('GET').req)).toBe(true);
    vi.advanceTimersByTime(53 * 60000);
    expect(core.canAcceptWork(newRequest('POST').req)).toBe(true);
  });

  test('a mutation queued behind a full content window is sent once the window frees', async () => {
    // factor 0.5: 40 content-creating requests per minute.
    await createMiddleware({ secondaryLimitFactor: 0.5, allowGraphQLMutations: true });
    const { graphql } = workers();
    const proxy = mockUpstream(graphql, 0);
    const mutation = JSON.stringify({ query: 'mutation { addStar { id } }' });
    for (let index = 0; index < 41; index += 1) await submit(mutation);

    // One mutation per second: 40 by t=39s, then the 41st waits for the first to leave the window.
    await vi.advanceTimersByTimeAsync(59999);
    expect(proxy).toHaveBeenCalledTimes(40);
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).toHaveBeenCalledTimes(41);
  });

  test('a token never has more requests in flight than the factor allows across resources', async () => {
    // floor(100 x 0.1) = 10 in flight; the multiplier keeps the 1s per in-flight CPU hold out of it.
    await createMiddleware({ secondaryLimitFactor: 0.1, timeBudgetMultiplier: 10 });
    const { core, graphql } = workers();
    holdUpstream(core);
    for (let index = 0; index < 10; index += 1) {
      const { req, res } = newRequest();
      void core.schedule(req, res);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(graphql.canAcceptWork()).toBe(false);
  });

  afterEach(async () => {
    await middleware.destroy();
    fetch.mockRestore();
    vi.useRealTimers();
  });

  test('status reports each token with its outcomes of the last minute and its limits', async () => {
    await createMiddleware();
    const { core } = workers();
    const statuses: Array<number | Error> = [200, 304, 404, 403, 502, new Error('ECONNRESET')];
    core.proxy.proxy = vi.fn(async (_req: Request, _res: Response, options: UpstreamOptions) => {
      const next = statuses.shift() as number | Error;
      if (next instanceof Error) throw next;
      await options.onResponse?.({ status: next, statusText: '', headers: {} });
    }) as unknown as BudgetWorker['proxy']['proxy'];
    await run(core, 6);

    const [token] = middleware.status().tokens;
    expect(token).toMatchObject({
      token: 'tttt',
      state: 'ok',
      inFlight: 0,
      requests: { ok: 2, clientError: 1, limited: 1, failed: 2 },
      core: { remaining: 3994, reset: 2000000000 },
      graphql: { remaining: 4500, reset: 2000000000 },
      cpu: { limit: 90000 },
      points: { used: 6, limit: 900 }
    });
    expect(middleware.status().queues).toEqual({ core: 0, search: 0, code_search: 0, graphql: 0 });

    vi.advanceTimersByTime(60000);
    expect(middleware.status().tokens[0]).toMatchObject({
      state: 'idle',
      requests: { ok: 0, clientError: 0, limited: 0, failed: 0 }
    });
  });

  test('outcome windows stay bounded without anyone reading the status', async () => {
    await createMiddleware();
    const { core } = workers();
    mockUpstream(core, 0);
    const outcomes = (core.tokenState as unknown as { outcomes: { ok: { entries: unknown[] } } })
      .outcomes;
    await run(core, 50);
    vi.advanceTimersByTime(60000);
    await run(core, 1);
    expect(outcomes.ok.entries).toHaveLength(1);
  });

  test('a request whose body fails after its status is counted once', async () => {
    await createMiddleware();
    const { core } = workers();
    core.proxy.proxy = vi.fn(async (_req: Request, _res: Response, options: UpstreamOptions) => {
      await options.onResponse?.({ status: 200, statusText: 'OK', headers: {} });
      throw new Error('ECONNRESET');
    }) as unknown as BudgetWorker['proxy']['proxy'];
    await run(core, 1);
    expect(middleware.status().tokens[0].requests).toEqual({
      ok: 1,
      clientError: 0,
      limited: 0,
      failed: 0
    });
  });

  test('status names why a token is not working, the most severe reason first', async () => {
    await createMiddleware({}, [FAKE_TOKEN]);
    const { core } = workers();
    const internals = core as unknown as {
      reservations: number;
      remaining: number;
      minRemaining: number;
      tokenState: BudgetWorker['tokenState'] & {
        cpu: { entries: Array<[number, number]>; total: number };
        restPoints: { entries: Array<[number, number]>; total: number };
        disabled: boolean;
      };
    };
    const state = (): { state: string; until?: number } => {
      const { state, until } = middleware.status().tokens[0];
      return { state, until };
    };

    expect(state()).toEqual({ state: 'idle', until: undefined });
    internals.reservations = 10;
    expect(state().state).toBe('busy');
    internals.tokenState.restPoints.entries.push([Date.now(), 900]);
    internals.tokenState.restPoints.total = 900;
    expect(state().state).toBe('points');
    internals.tokenState.cpu.entries.push([Date.now(), 90000]);
    internals.tokenState.cpu.total = 90000;
    expect(state().state).toBe('cpu');
    internals.remaining = internals.minRemaining;
    // Until the probe for the new window: one second after the reset.
    expect(state()).toEqual({ state: 'reserve', until: (2000000000 + 1) * 1000 });
    internals.tokenState.blockedUntil = Date.now() + 60000;
    expect(state()).toEqual({ state: 'paused', until: Date.now() + 60000 });
    internals.tokenState.disabled = true;
    expect(state()).toEqual({ state: 'disabled', until: undefined });
    internals.reservations = 0;
  });

  test('core and graphql share one 90s budget per token and graphql is capped at 60s', async () => {
    await createMiddleware();
    const { core, search, graphql } = workers();
    mockUpstream(graphql, 20000);
    mockUpstream(core, 30000);

    await run(graphql, 3);
    expect(graphql.canAcceptWork()).toBe(false);
    expect(graphql.timeBudget).toBe(0);
    expect(core.canAcceptWork()).toBe(true);
    expect(core.timeBudget).toBe(30000);

    await run(core, 1);
    expect(core.timeBudget).toBe(0);
    expect(core.canAcceptWork()).toBe(false);
    expect(search.canAcceptWork()).toBe(false);
  });

  test('the budget refills gradually as charges leave the 60s window', async () => {
    await createMiddleware();
    const { core, graphql } = workers();
    mockUpstream(graphql, 20000);

    for (let index = 0; index < 3; index += 1) {
      await run(graphql, 1);
      vi.advanceTimersByTime(10000);
    }
    expect(graphql.timeBudget).toBe(0);
    expect(core.timeBudget).toBe(30000);

    vi.advanceTimersByTime(29999);
    expect(graphql.canAcceptWork()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(graphql.timeBudget).toBe(20000);
    expect(graphql.canAcceptWork()).toBe(true);
    vi.advanceTimersByTime(10000);
    expect(graphql.timeBudget).toBe(40000);
    vi.advanceTimersByTime(10000);
    expect(graphql.timeBudget).toBe(60000);
    expect(core.timeBudget).toBe(90000);
  });

  test('timeBudgetMultiplier scales the shared budget and the graphql sub-budget', async () => {
    await createMiddleware({ timeBudgetMultiplier: 2 });
    const { core, graphql } = workers();
    mockUpstream(graphql, 40000);
    mockUpstream(core, 30000);

    await run(graphql, 3);
    expect(graphql.canAcceptWork()).toBe(false);
    expect(core.timeBudget).toBe(60000);

    await run(core, 1);
    expect(core.canAcceptWork()).toBe(true);
    await run(core, 1);
    expect(core.canAcceptWork()).toBe(false);
  });

  test('the dispatcher wakes when CPU budget frees up', async () => {
    await createMiddleware();
    const { core } = workers();
    mockUpstream(core, 45000);
    vi.advanceTimersByTime(10000);
    await run(core, 2);
    const proxy = mockUpstream(core, 0);

    const { req, res } = newRequest();
    await middleware.schedule(req, res);
    await vi.advanceTimersByTimeAsync(59999);
    expect(proxy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).toHaveBeenCalledTimes(1);
  });

  test('the 901st REST request within 60s waits until the window slides', async () => {
    await createMiddleware();
    const { core, search, graphql } = workers();
    const proxy = mockUpstream(core, 0);

    await run(core, 450);
    vi.advanceTimersByTime(30000);
    await run(core, 450);
    expect(core.canAcceptWork()).toBe(false);
    expect(search.canAcceptWork()).toBe(false);
    expect(graphql.canAcceptWork()).toBe(true);

    const { req, res } = newRequest();
    await middleware.schedule(req, res);
    await vi.advanceTimersByTimeAsync(29999);
    expect(proxy).toHaveBeenCalledTimes(900);
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).toHaveBeenCalledTimes(901);
    expect(core.tokenState.restPoints.total).toBe(451);
  });

  test('REST requests other than GET/HEAD/OPTIONS cost 5 points', async () => {
    await createMiddleware();
    const { core } = workers();
    mockUpstream(core, 0);

    for (let index = 0; index < 179; index += 1) {
      liftContentLimits(core);
      await run(core, 1, 'POST');
    }
    await run(core, 1, 'HEAD');
    await run(core, 1, 'OPTIONS');
    await run(core, 2, 'GET');
    expect(core.tokenState.restPoints.total).toBe(899);
    expect(core.canAcceptWork(newRequest('PATCH').req)).toBe(false);
    expect(core.canAcceptWork(newRequest('GET').req)).toBe(true);
  });

  test('graphql points are counted separately and mutations cost 5', async () => {
    await createMiddleware({ allowGraphQLMutations: true });
    const { core, graphql } = workers();
    const proxy = mockUpstream(graphql, 0);
    const query = JSON.stringify({ query: 'query { rateLimit { cost } }' });
    const mutation = JSON.stringify({ query: '# note\n mutation { addStar { id } }' });
    await submit(query);
    for (let index = 0; index < 399; index += 1) {
      // Points only: lift the 1s per-token mutation spacing and the content limits.
      graphql.tokenState.mutationReadyAt = 0;
      liftContentLimits(graphql);
      await submit(mutation);
    }
    expect(proxy).toHaveBeenCalledTimes(400);
    expect(graphql.tokenState.graphqlPoints.total).toBe(1996);
    expect(graphql.tokenState.restPoints.total).toBe(0);
    expect(core.canAcceptWork()).toBe(true);

    // A mutation needs 5 points: it waits instead of overshooting the 2000-point window.
    liftContentLimits(graphql);
    await submit(mutation);
    expect(proxy).toHaveBeenCalledTimes(400);
    expect(middleware.getQueue('graphql').size).toBe(1);
    expect(graphql.tokenState.graphqlPoints.total).toBe(1996);

    await vi.advanceTimersByTimeAsync(60000);
    expect(proxy).toHaveBeenCalledTimes(401);
    expect(graphql.tokenState.graphqlPoints.total).toBe(5);
  });

  async function submitGraphQL(
    payload: unknown
  ): Promise<{ status: ReturnType<typeof vi.fn>; json: ReturnType<typeof vi.fn> }> {
    const pair = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    Object.assign(pair.req, { method: 'POST', url: '/graphql', path: '/graphql' });
    const scheduled = middleware.schedule(pair.req, pair.res);
    pair.req.emit('data', Buffer.from(JSON.stringify(payload)));
    pair.req.emit('end');
    await scheduled;
    await vi.advanceTimersByTimeAsync(0);
    return pair;
  }

  const mixed = 'query A { rateLimit { cost } } mutation B { addStar { id } }';

  test.each([
    ['a query', { query: 'query { rateLimit { cost } }' }],
    ['the query of a mixed document', { query: mixed, operationName: 'A' }]
  ])('graphql forwards %s by default', async (_name, payload) => {
    await createMiddleware();
    const proxy = mockUpstream(workers().graphql, 0);
    const { status } = await submitGraphQL(payload);
    expect(proxy).toHaveBeenCalledTimes(1);
    expect(status).not.toHaveBeenCalled();
  });

  test.each([
    ['a mutation', { query: 'mutation { addStar { id } }' }],
    ['the mutation of a mixed document', { query: mixed, operationName: 'B' }],
    ['a batched array', [{ query: 'query { rateLimit { cost } }' }]]
  ])('graphql rejects %s with 405 before using a token', async (_name, payload) => {
    await createMiddleware();
    const { graphql } = workers();
    const proxy = mockUpstream(graphql, 0);
    const { status, json } = await submitGraphQL(payload);
    expect(status).toHaveBeenCalledWith(StatusCodes.METHOD_NOT_ALLOWED);
    expect(json).toHaveBeenCalledWith({ message: 'GraphQL mutations are not supported' });
    expect(proxy).not.toHaveBeenCalled();
    expect(graphql.tokenState.graphqlPoints.total).toBe(0);
    expect(middleware.getQueue('graphql').size).toBe(0);
  });

  const forbidden = { message: 'Authenticated-user endpoints are not available through the proxy' };

  test.each([
    '/user',
    '/user/',
    '/user/emails',
    '/user/repos?x=1',
    '/user/1abc',
    '/USER',
    '/User/Orgs',
    '/User/Emails',
    '/repos/../user',
    '/%75ser/keys'
  ])('rejects authenticated-user endpoint %s with 403 before using a token', async (url) => {
    await createMiddleware({ overrideAuthorization: true });
    const proxy = mockUpstream(workers().core, 0);
    const pair = newRequest();
    Object.assign(pair.req, { url, path: url.split('?')[0] });
    await middleware.schedule(pair.req, pair.res);
    await vi.advanceTimersByTimeAsync(0);
    expect((pair.res.status as Mock).mock.calls).toEqual([[StatusCodes.FORBIDDEN]]);
    expect(proxy).not.toHaveBeenCalled();
  });

  test.each(['/users/octocat', '/user-agent-like', '/repos/user/repo', '/user/583231'])(
    'forwards %s',
    async (url) => {
      await createMiddleware({ overrideAuthorization: true });
      const proxy = mockUpstream(workers().core, 0);
      const pair = newRequest();
      Object.assign(pair.req, { url, path: url });
      await middleware.schedule(pair.req, pair.res);
      await vi.advanceTimersByTimeAsync(0);
      expect(proxy).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    ['direct', '{ viewer { login } }'],
    ['aliased', 'query Me { me: viewer { login } }'],
    ['nested in a fragment', 'query { ...Root } fragment Root on Query { viewer { login } }'],
    ['in an inline fragment', 'query { ... on Query { nested: viewer { id } } }']
  ])('rejects GraphQL viewer (%s) with 403 before using a token', async (_name, query) => {
    await createMiddleware({ overrideAuthorization: true });
    const proxy = mockUpstream(workers().graphql, 0);
    const { status, json } = await submitGraphQL({ query });
    expect(status).toHaveBeenCalledWith(StatusCodes.FORBIDDEN);
    expect(json).toHaveBeenCalledWith(forbidden);
    expect(proxy).not.toHaveBeenCalled();
  });

  test('forwards /user and viewer with the client own token when authorization is kept', async () => {
    await createMiddleware({ overrideAuthorization: false });
    const proxy = mockUpstream(workers().core, 0);
    const graphqlProxy = mockUpstream(workers().graphql, 0);
    const pair = newRequest();
    Object.assign(pair.req, { url: '/user', path: '/user' });
    pair.req.headers.authorization = 'token client';
    await middleware.schedule(pair.req, pair.res);
    await vi.advanceTimersByTimeAsync(0);
    expect(proxy).toHaveBeenCalledTimes(1);

    const graphql = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    Object.assign(graphql.req, {
      method: 'POST',
      url: '/graphql',
      path: '/graphql',
      headers: { authorization: 'token client' }
    });
    const scheduled = middleware.schedule(graphql.req, graphql.res);
    graphql.req.emit('data', Buffer.from(JSON.stringify({ query: '{ viewer { login } }' })));
    graphql.req.emit('end');
    await scheduled;
    await vi.advanceTimersByTimeAsync(0);
    expect(graphqlProxy).toHaveBeenCalledTimes(1);
    expect(graphql.status).not.toHaveBeenCalled();
  });

  test.each(['/%67raphql', '/GraphQL', '/repos/../graphql'])(
    'applies the GraphQL policy to %s, the path sent upstream',
    async (url) => {
      await createMiddleware();
      const proxy = mockUpstream(workers().graphql, 0);
      const pair = newRequest('POST');
      Object.assign(pair.req, { url, path: url });
      const scheduled = middleware.schedule(pair.req, pair.res);
      pair.req.emit('data', Buffer.from(JSON.stringify({ query: 'mutation { addStar { id } }' })));
      pair.req.emit('end');
      await scheduled;
      await vi.advanceTimersByTimeAsync(0);
      expect((pair.res.status as Mock).mock.calls).toEqual([[StatusCodes.METHOD_NOT_ALLOWED]]);
      expect(proxy).not.toHaveBeenCalled();
    }
  );

  test('rejects an unresolvable request URL with 400 instead of throwing', async () => {
    await createMiddleware();
    const proxy = mockUpstream(workers().core, 0);
    const pair = newRequest();
    Object.assign(pair.req, { url: '//[', path: '//[' });
    await expect(middleware.schedule(pair.req, pair.res)).resolves.toBeUndefined();
    expect((pair.res.status as Mock).mock.calls).toEqual([[StatusCodes.BAD_REQUEST]]);
    expect(proxy).not.toHaveBeenCalled();
  });

  /** Hold mutations upstream until released or aborted; queries answer at once. */
  function holdMutations(worker: BudgetWorker): {
    proxy: ReturnType<typeof vi.fn>;
    release: () => void;
  } {
    const pending: Array<() => void> = [];
    const proxy = vi.fn(async (_req: Request, _res: Response, options) => {
      const upstream = options as UpstreamOptions & {
        body?: Buffer;
        abortController: AbortController;
      };
      if (String(upstream.body).includes('mutation')) {
        await new Promise<void>((resolve, reject) => {
          pending.push(resolve);
          upstream.abortController.signal.addEventListener('abort', () =>
            reject(new Error('aborted'))
          );
        });
      }
      await upstream.onResponse?.({ status: StatusCodes.OK, statusText: 'OK', headers: {} });
    });
    worker.proxy.proxy = proxy as unknown as BudgetWorker['proxy']['proxy'];
    return { proxy, release: () => pending.shift()?.() };
  }

  const mutationPayload = { query: 'mutation { addStar { id } }' };

  test('waiting mutations stay in the graphql queue and count towards its depth', async () => {
    await createMiddleware({ allowGraphQLMutations: true, maxQueueDepthPerWorker: 1 });
    const proxy = mockUpstream(workers().graphql, 0);
    await submitGraphQL(mutationPayload);
    await submitGraphQL(mutationPayload);
    expect(proxy).toHaveBeenCalledTimes(1);
    expect(middleware.getQueue('graphql').size).toBe(1);

    const { status, json } = await submitGraphQL(mutationPayload);
    expect(status).toHaveBeenCalledWith(StatusCodes.SERVICE_UNAVAILABLE);
    expect(json).toHaveBeenCalledWith({ message: 'Proxy queue is full' });
  });

  test('a waiting mutation goes to whichever token frees its mutation slot first', async () => {
    await createMiddleware({ allowGraphQLMutations: true }, [FAKE_TOKEN, SECOND_TOKEN]);
    const all = workersOf(middleware) as unknown as Record<string, BudgetWorker[]>;
    const busy = holdMutations(all.graphql[0]);
    const idle = mockUpstream(all.graphql[1], 0);

    await submitGraphQL(mutationPayload);
    await submitGraphQL(mutationPayload);
    expect(busy.proxy).toHaveBeenCalledTimes(1);
    expect(idle).toHaveBeenCalledTimes(1);

    await submitGraphQL(mutationPayload);
    await vi.advanceTimersByTimeAsync(999);
    expect(idle).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(idle).toHaveBeenCalledTimes(2);
    expect(busy.proxy).toHaveBeenCalledTimes(1);
  });

  test('a mutation retried before reaching GitHub does not delay the next attempt', async () => {
    await createMiddleware({ allowGraphQLMutations: true });
    const { graphql } = workers();
    const proxy = mockUpstream(graphql, 0);
    const add = graphql.queue.add.bind(graphql.queue);
    vi.spyOn(graphql.queue, 'add').mockImplementationOnce((...args) => {
      // Secondary limit hit between dispatch and start: the task retries without calling GitHub.
      graphql.tokenState.blockedUntil = Date.now() + 60000;
      return add(...args);
    });

    await submitGraphQL(mutationPayload);
    expect(proxy).not.toHaveBeenCalled();
    expect(middleware.getQueue('graphql').size).toBe(1);

    graphql.tokenState.blockedUntil = 0;
    middleware.notifyWorkerAvailability(graphql as never);
    await vi.advanceTimersByTimeAsync(0);
    expect(proxy).toHaveBeenCalledTimes(1);
  });

  test('lifetime expiry of an in-flight mutation frees the slot after the cooldown', async () => {
    await createMiddleware({ allowGraphQLMutations: true, requestLifetimeTimeout: 5000 });
    const { proxy } = holdMutations(workers().graphql);
    const first = await submitGraphQL(mutationPayload);
    await vi.advanceTimersByTimeAsync(3000);
    await submitGraphQL(mutationPayload);
    expect(proxy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2000);
    expect(first.status).toHaveBeenCalledWith(StatusCodes.GATEWAY_TIMEOUT);
    expect(proxy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1000);
    expect(proxy).toHaveBeenCalledTimes(2);
  });

  test('destroying a worker releases its mutation slot', async () => {
    await createMiddleware({ allowGraphQLMutations: true });
    const { graphql } = workers();
    holdMutations(graphql);
    await submitGraphQL(mutationPayload);
    expect(graphql.tokenState.mutationActive).toBe(true);
    await graphql.destroy();
    expect(graphql.tokenState.mutationActive).toBe(false);
  });

  test('allowGraphQLMutations forwards mutations 1s apart per token; queries are not delayed', async () => {
    await createMiddleware({ allowGraphQLMutations: true });
    const proxy = mockUpstream(workers().graphql, 0);
    const mutation = { query: 'mutation { addStar { id } }' };

    await submitGraphQL(mutation);
    expect(proxy).toHaveBeenCalledTimes(1);
    await submitGraphQL(mutation);
    expect(proxy).toHaveBeenCalledTimes(1);
    await submitGraphQL({ query: '{ rateLimit { cost } }' });
    expect(proxy).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(999);
    expect(proxy).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(proxy).toHaveBeenCalledTimes(3);
  });

  test.each([
    ['mutation { addStar { id } }', true],
    ['  # comment\nmutation Star { addStar { id } }', true],
    ['query { rateLimit { cost } }', false],
    ['{ rateLimit { cost } }', false],
    ['{ mutation }', false],
    ['fragment F on User { id }\nmutation { addStar { id } }', true],
    [', mutation { addStar { id } }', true],
    ['# note\rmutation { addStar { id } }', true],
    ['query A { rateLimit { cost } } mutation B { addStar { id } }', true],
    ['fragment F on User { id } query { rateLimit { ...F } }', false]
  ])('isGraphQLMutation(%j) is %s', (query, expected) => {
    expect(isGraphQLMutation(Buffer.from(JSON.stringify({ query })))).toBe(expected);
  });

  test.each([
    ['B', true],
    ['A', false],
    ['Unknown', true]
  ])('isGraphQLMutation selects operation %s by operationName', (operationName, expected) => {
    const query = 'query A { rateLimit { cost } } mutation B { addStar { id } }';
    const body = Buffer.from(JSON.stringify({ query, operationName }));
    expect(isGraphQLMutation(body)).toBe(expected);
    const reversed = 'mutation B { addStar { id } } query A { rateLimit { cost } }';
    expect(isGraphQLMutation(Buffer.from(JSON.stringify({ query: reversed, operationName })))).toBe(
      expected
    );
  });

  test('isGraphQLMutation treats batched array bodies as mutations', () => {
    const body = JSON.stringify([{ query: 'query { rateLimit { cost } }' }]);
    expect(isGraphQLMutation(Buffer.from(body))).toBe(true);
  });

  test('isGraphQLMutation does not treat an invalid document as a mutation', () => {
    expect(isGraphQLMutation(Buffer.from(JSON.stringify({ query: 'mutation {' })))).toBe(false);
  });

  test('graphql queued behind in-flight core work is dispatched as soon as core completes', async () => {
    await createMiddleware();
    const { core, graphql } = workers();
    mockUpstream(core, 88500);
    await run(core, 1);
    const held = holdUpstream(core);
    const graphqlProxy = mockUpstream(graphql, 0);

    const { req, res } = newRequest();
    void middleware.schedule(req, res);
    await vi.advanceTimersByTimeAsync(0);
    expect(held.proxy).toHaveBeenCalledTimes(1);

    // 88.5s used + 1s held by core leaves no room for graphql's 1s reservation.
    await submit(JSON.stringify({ query: '{ rateLimit { cost } }' }));
    expect(graphqlProxy).not.toHaveBeenCalled();

    held.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(graphqlProxy).toHaveBeenCalledTimes(1);
  });

  test('active requests hold their elapsed time against the CPU budget', async () => {
    await createMiddleware();
    const { core, graphql } = workers();
    const held = holdUpstream(core);
    const { req, res } = newRequest();
    void middleware.schedule(req, res);
    await vi.advanceTimersByTimeAsync(0);
    expect(held.proxy).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(88000);
    expect(core.canAcceptWork()).toBe(true);
    expect(graphql.canAcceptWork()).toBe(true);
    await vi.advanceTimersByTimeAsync(1500);
    expect(core.canAcceptWork()).toBe(false);
    expect(graphql.canAcceptWork()).toBe(false);

    held.release();
    await vi.advanceTimersByTimeAsync(0);
    expect(core.timeBudget).toBe(500);
  });

  test('requests that fail before a response still charge their elapsed CPU time', async () => {
    await createMiddleware();
    const { core } = workers();
    const held = holdUpstream(core);
    const { req, res } = newRequest();
    void middleware.schedule(req, res);
    await vi.advanceTimersByTimeAsync(20000);

    held.fail(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    await vi.advanceTimersByTimeAsync(0);
    expect(core.timeBudget).toBe(70000);
  });

  test('caller-supplied tokens are not charged to the pool token points', async () => {
    await createMiddleware();
    const { core } = workers();
    mockUpstream(core, 0);
    const { req, res } = newRequest();
    req.headers.authorization = 'token caller';
    await core.schedule(req, res);
    expect(core.tokenState.restPoints.total).toBe(0);
  });

  test('a start time in the future charges no CPU time', async () => {
    await createMiddleware();
    const { core } = workers();
    mockUpstream(core, -5000);
    await run(core, 1);
    expect(core.timeBudget).toBe(90000);
  });

  test.each([
    ['empty', Buffer.alloc(0)],
    ['missing', undefined],
    ['invalid JSON', Buffer.from('mutation {')],
    ['null JSON', Buffer.from('null')],
    ['non-string query', Buffer.from('{"query":1}')]
  ])('isGraphQLMutation is false for a %s body', (_name, body) => {
    expect(isGraphQLMutation(body)).toBe(false);
  });
});
/** A query costing 51 points: 1 search + 50 issue pages + 5000 comment pages, divided by 100. */
const COST_51_QUERY =
  'query($n: Int!) { search(first: $n, query: "x", type: REPOSITORY) { nodes { ... on Repository { issues(first: 100) { nodes { comments(first: 1) { totalCount } } } } } } }';

/** Deterministic PRNG (mulberry32) so property runs are reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

describe('minRemaining reserve', () => {
  type ReserveWorker = WorkerInternals & {
    proxy: BudgetWorker['proxy'];
    applyRateLimit: (limit: { remaining: number; reset: number }) => void;
  };
  type Upstream = {
    respond: (headers: Record<string, string>, status?: number) => Promise<void>;
    fail: () => void;
  };

  const NOW = Date.UTC(2030, 0, 1);
  let middleware: Middleware;
  let spy: MockInstance<typeof globalThis.fetch> | undefined;

  /** Answer /rate_limit with `resources` and a `Date` header `skew` ms off the local clock. */
  async function createMiddleware(
    resources: Record<string, { remaining: number; reset: number }>,
    skew: number | null = 0
  ): Promise<Mock<typeof globalThis.fetch>> {
    const github = spyOnGitHubFetch();
    spy = github.spy;
    github.fetch.mockImplementation(
      async () =>
        ({
          status: StatusCodes.OK,
          headers: new Headers(
            skew === null ? {} : { date: new Date(Date.now() + skew).toUTCString() }
          ),
          json: async () => ({ resources: { ...RATE_LIMIT_RESOURCES, ...resources } })
        }) as unknown as globalThis.Response
    );
    middleware = new Middleware([FAKE_TOKEN], {
      minRemaining: 100,
      queueWaitTimeout: 120000,
      requestLifetimeTimeout: 600000
    });
    await middleware.refreshRateLimits();
    return github.fetch;
  }

  function worker(resource: 'core' | 'graphql'): ReserveWorker {
    return workersOf(middleware)[resource][0] as ReserveWorker;
  }

  /** Hold every upstream call until the test answers or fails it. */
  function holdUpstream(target: ReserveWorker): Upstream[] {
    const calls: Upstream[] = [];
    target.proxy.proxy = vi.fn(
      (
        _req: Request,
        _res: Response,
        options: UpstreamOptions & { abortController: AbortController }
      ) =>
        new Promise<void>((resolve, reject) => {
          options.abortController.signal.addEventListener(
            'abort',
            () => reject(new DOMException('The operation was aborted', 'AbortError')),
            { once: true }
          );
          calls.push({
            respond: async (headers, status = StatusCodes.OK) => {
              await options.onResponse?.({ status, statusText: '', headers });
              resolve();
            },
            fail: () => reject(new Error('ECONNRESET'))
          });
        })
    ) as unknown as BudgetWorker['proxy']['proxy'];
    return calls;
  }

  function submit(
    path = '/',
    body?: Record<string, unknown>
  ): ReturnType<typeof createStateAwareRequestResponse> {
    const pair = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    Object.assign(pair.req, { url: path, path, method: body ? 'POST' : 'GET' });
    void middleware.schedule(pair.req, pair.res);
    if (body) {
      pair.req.emit('data', Buffer.from(JSON.stringify(body)));
      pair.req.emit('end');
    }
    return pair;
  }

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
  });

  afterEach(async () => {
    await middleware?.destroy();
    spy?.mockRestore();
    vi.useRealTimers();
  });

  test.each([
    ['without connections', '{ repository(owner: "a", name: "b") { name } }', {}, 1],
    [
      'of the GitHub documentation example',
      'query { viewer { login repositories(first: 100) { edges { repository: node { name issues(first: 50) { totalCount edges { node { title bodyHTML } } } } } } } }',
      {},
      1
    ],
    ['with nested connections', COST_51_QUERY, { n: 50 }, 51],
    ['with a missing page-size variable', COST_51_QUERY, {}, 101],
    [
      'through fragments',
      'query { search(first: 50, query: "x", type: REPOSITORY) { ...F } } fragment F on SearchResultItemConnection { nodes { ... on Repository { issues(last: 100) { nodes { comments(first: 1) { totalCount } } } } } }',
      {},
      51
    ]
  ])('inspectGraphQL estimates the cost of a query %s', (_name, query, variables, cost) => {
    expect(inspectGraphQL(Buffer.from(JSON.stringify({ query, variables }))).cost).toBe(cost);
  });

  test('inspectGraphQL counts each fragment once, so nested spreads stay linear', () => {
    const fragments = times(
      60,
      (index) => `fragment F${index} on Repository { ...F${index + 1} ...F${index + 1} }`
    ).join(' ');
    const query = `query { repository(owner: "a", name: "b") { ...F0 } } ${fragments} fragment F60 on Repository { name }`;
    expect(inspectGraphQL(Buffer.from(JSON.stringify({ query }))).cost).toBe(1);
  });

  test('a local clock ahead of GitHub only probes once the window is over by GitHub time', async () => {
    const reset = NOW / 1000 - 30;
    await createMiddleware({ core: { remaining: 100, reset } }, -60000);
    const core = worker('core');
    const calls = holdUpstream(core);

    for (let index = 0; index < 5; index += 1) submit();
    await vi.advanceTimersByTimeAsync(30000);
    expect(calls).toHaveLength(0);

    // GitHub reaches reset + 1 at local NOW + 31s: a single probe goes out.
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(1);
    expect(core.canAcceptWork()).toBe(false);

    // The probe still sees the old window: nothing else is sent while GitHub is behind.
    await calls[0].respond({
      'x-ratelimit-remaining': '100',
      'x-ratelimit-reset': `${reset}`,
      date: new Date(reset * 1000).toUTCString()
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(core.remaining).toBe(100);

    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1000);
    expect(calls).toHaveLength(2);

    // A newer reset ends probing and normal dispatch resumes.
    await calls[1].respond({
      'x-ratelimit-remaining': '4999',
      'x-ratelimit-reset': `${reset + 3600}`,
      date: new Date((reset + 2) * 1000).toUTCString()
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(5);
  });

  test('GraphQL queries reserve their estimated cost until they settle', async () => {
    const reset = NOW / 1000 + 3600;
    const fetch = await createMiddleware({ graphql: { remaining: 200, reset } });
    const graphql = worker('graphql');
    const calls = holdUpstream(graphql);
    const query = { query: COST_51_QUERY, variables: { n: 50 } };
    const refresh = async (remaining: number): Promise<void> => {
      fetch.mockResolvedValueOnce(
        rateLimitResponse({ ...RATE_LIMIT_RESOURCES, graphql: { remaining, reset } })
      );
      await middleware.refreshRateLimits();
      await vi.advanceTimersByTimeAsync(0);
    };

    submit('/graphql', query);
    submit('/graphql', query);
    await vi.advanceTimersByTimeAsync(0);
    // 200 - 51 = 149 leaves no room for another 51 above the reserve of 100.
    expect(calls).toHaveLength(1);
    expect(graphql.remaining).toBe(149);

    // Error: the reservation is released, so a refresh is no longer discounted by it.
    calls[0].fail();
    await refresh(200);
    expect(calls).toHaveLength(2);
    expect(graphql.remaining).toBe(149);

    // Abort: likewise released.
    const aborted = submit('/graphql', query);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(2);
    calls[1].fail();
    await refresh(200);
    expect(calls).toHaveLength(3);
    aborted.req.emit('aborted');
    await refresh(200);
    expect(graphql.remaining).toBe(200);

    // Response: settled against the header, which carries the real cost.
    submit('/graphql', query);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(4);
    await calls[3].respond({
      'x-ratelimit-remaining': '160',
      'x-ratelimit-reset': `${reset}`,
      'x-ratelimit-resource': 'graphql'
    });
    expect(graphql.remaining).toBe(160);
  });

  test('older responses cannot raise remaining within a window; a newer reset takes over once the window passes', async () => {
    const reset = NOW / 1000 + 3600;
    await createMiddleware({ core: { remaining: 4000, reset } });
    const core = worker('core');
    const calls = holdUpstream(core);
    for (let index = 0; index < 4; index += 1) submit();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(4);

    // GitHub counted them in order (3999..3996) but the responses arrive in reverse.
    for (let index = 3; index >= 0; index -= 1) {
      await calls[index].respond({
        'x-ratelimit-remaining': `${3999 - index}`,
        'x-ratelimit-reset': `${reset}`
      });
      expect(core.remaining).toBeLessThanOrEqual(3996);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(core.remaining).toBe(3996);

    submit();
    await vi.advanceTimersByTimeAsync(0);
    await calls[4].respond({
      'x-ratelimit-remaining': '4999',
      'x-ratelimit-reset': `${reset + 3600}`
    });
    // Both counters are live: the lower one binds until its reset passes.
    expect(core).toMatchObject({ remaining: 3996, reset });

    await vi.advanceTimersByTimeAsync((reset + 1) * 1000 - NOW);
    submit();
    await vi.advanceTimersByTimeAsync(0);
    expect(core).toMatchObject({ remaining: 4998, reset: reset + 3600 });
  });

  test('a /rate_limit refresh discounts requests still in flight', async () => {
    const reset = NOW / 1000 + 3600;
    await createMiddleware({ core: { remaining: 4000, reset } });
    const core = worker('core');
    const calls = holdUpstream(core);
    for (let index = 0; index < 3; index += 1) submit();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(3);
    expect(core.remaining).toBe(3997);

    // GitHub answered /rate_limit before counting the three requests.
    await middleware.refreshRateLimits();
    expect(core.remaining).toBe(3997);
  });

  const CHEAP_QUERY = { query: '{ repository(owner: "a", name: "b") { name } }' };

  test('GraphQL queries that can never fit above the reserve are rejected with 422', async () => {
    await createMiddleware({});
    const calls = holdUpstream(worker('graphql'));
    const pair = submit('/graphql', {
      query:
        'query { search(first: 100, query: "x", type: REPOSITORY) { nodes { ... on Repository { issues(first: 100) { nodes { comments(first: 100) { nodes { reactions(first: 100) { totalCount } } } } } } } } }'
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(pair.status).toHaveBeenCalledWith(StatusCodes.UNPROCESSABLE_ENTITY);
    expect(pair.json).toHaveBeenCalledWith({
      message: 'GraphQL query cost exceeds the available rate-limit budget'
    });
    expect(calls).toHaveLength(0);
  });

  test('a probe never carries a query that would cross the reserve of a fresh window', async () => {
    await createMiddleware({ graphql: { remaining: 100, reset: NOW / 1000 - 30 } });
    const graphql = worker('graphql') as ReserveWorker & {
      canAcceptWork: (req?: unknown) => boolean;
    };
    expect(graphql.canAcceptWork({ proxyContext: { cost: 4950 } })).toBe(false);
    expect(graphql.canAcceptWork({ proxyContext: { cost: 1 } })).toBe(true);
  });

  test('cheaper GraphQL queries pass a quota-blocked head in FIFO order', async () => {
    await createMiddleware({ graphql: { remaining: 200, reset: NOW / 1000 + 3600 } });
    const graphql = worker('graphql');
    const calls = holdUpstream(graphql);
    const expensive = { query: COST_51_QUERY, variables: { n: 50 } };
    submit('/graphql', expensive);
    submit('/graphql', expensive);
    const cheap = [submit('/graphql', CHEAP_QUERY), submit('/graphql', CHEAP_QUERY)];
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(3);
    expect(graphql.remaining).toBe(147);
    const proxy = graphql.proxy.proxy as unknown as Mock;
    expect(proxy.mock.calls.slice(1).map(([req]) => req)).toEqual(cheap.map(({ req }) => req));
  });

  test('responses of an older window or with malformed headers leave the estimate alone', async () => {
    const reset = NOW / 1000 + 3600;
    await createMiddleware({ core: { remaining: 4000, reset } });
    const core = worker('core');
    const calls = holdUpstream(core);
    for (let index = 0; index < 3; index += 1) submit();
    await vi.advanceTimersByTimeAsync(0);
    expect(core.remaining).toBe(3997);

    // A window that ended a minute ago.
    await calls[0].respond({
      'x-ratelimit-remaining': '4999',
      'x-ratelimit-reset': `${reset - 3660}`
    });
    expect(core).toMatchObject({ remaining: 3997, reset });
    await calls[1].respond({ 'x-ratelimit-remaining': 'abc', 'x-ratelimit-reset': `${reset}` });
    await calls[2].respond({ 'x-ratelimit-remaining': '10' });
    expect(core).toMatchObject({ remaining: 3997, reset });
  });

  test('two live counters: the estimate follows the lower one until its reset passes', async () => {
    const a = NOW / 1000 + 600;
    const b = a + 180;
    await createMiddleware({ core: { remaining: 3000, reset: a + 1 } });
    const core = worker('core');
    const calls = holdUpstream(core);
    for (let index = 0; index < 3; index += 1) submit();
    await vi.advanceTimersByTimeAsync(0);

    // Counter B (later reset, more remaining) answers first, then counter A.
    await calls[0].respond({ 'x-ratelimit-remaining': '3900', 'x-ratelimit-reset': `${b}` });
    await calls[1].respond({ 'x-ratelimit-remaining': '2998', 'x-ratelimit-reset': `${a}` });
    await calls[2].respond({ 'x-ratelimit-remaining': '3899', 'x-ratelimit-reset': `${b}` });
    expect(core).toMatchObject({ remaining: 2998, reset: a });

    // Once counter A (and the /rate_limit copy at a + 1) has passed, counter B takes over.
    await vi.advanceTimersByTimeAsync((a + 2) * 1000 - NOW);
    submit();
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(4);
    expect(core).toMatchObject({ remaining: 3898, reset: b });
  });

  test('a /rate_limit reset earlier than the headers counter still lowers the estimate', async () => {
    const a = NOW / 1000 + 600;
    const b = a + 180;
    await createMiddleware({ core: { remaining: 4000, reset: b } });
    const core = worker('core');
    // GitHub reports the enforced counter 1 s later on /rate_limit than on regular responses.
    core.applyRateLimit({ remaining: 1000, reset: a + 1 });
    expect(core).toMatchObject({ remaining: 1000, reset: a + 1 });
  });

  test('a 403 with remaining=0 and an earlier reset holds the worker until that reset', async () => {
    const a = NOW / 1000 + 60;
    const b = a + 180;
    await createMiddleware({ core: { remaining: 4000, reset: b } });
    const core = worker('core');
    const calls = holdUpstream(core);
    submit();
    await vi.advanceTimersByTimeAsync(0);
    await calls[0].respond(
      {
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': `${a}`,
        'x-ratelimit-resource': 'core'
      },
      StatusCodes.FORBIDDEN
    );
    submit();
    await vi.advanceTimersByTimeAsync((a - 1) * 1000 - NOW);
    expect(calls).toHaveLength(1);

    // Counter A resets: the retried request and the new one run on counter B.
    await vi.advanceTimersByTimeAsync(3000);
    expect(calls).toHaveLength(3);
  });

  test('without a Date header and a local clock ahead, probes back off', async () => {
    const reset = NOW / 1000 - 30;
    await createMiddleware({ core: { remaining: 100, reset } }, null);
    const core = worker('core');
    let github = 100;
    let inFlight = 0;
    let maxInFlight = 0;
    core.proxy.proxy = vi.fn(async (_req: Request, _res: Response, options: UpstreamOptions) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      github -= 1;
      // GitHub is still in the old window and keeps answering with the old reset.
      await options.onResponse?.({
        status: StatusCodes.OK,
        statusText: 'OK',
        headers: { 'x-ratelimit-remaining': `${github}`, 'x-ratelimit-reset': `${reset}` }
      });
      inFlight -= 1;
    }) as unknown as BudgetWorker['proxy']['proxy'];

    for (let index = 0; index < 30; index += 1) submit();
    await vi.advanceTimersByTimeAsync(60000);
    // Probes at 0, 1, 3, 7, 15 and 31 seconds: 1s doubling.
    expect(github).toBe(94);
    expect(maxInFlight).toBe(1);
  });

  test('the account lookup does not spend the core reserve', async () => {
    await createMiddleware({ core: { remaining: 100, reset: NOW / 1000 + 3600 } });
    const lookups = spy!.mock.calls.filter(([input]) => String(input).endsWith('/user'));
    expect(lookups).toHaveLength(0);
  });

  test('caller-supplied tokens do not reserve pool-token quota', async () => {
    await createMiddleware({ core: { remaining: 4000, reset: NOW / 1000 + 3600 } });
    const core = worker('core');
    const calls = holdUpstream(core);
    const pair = createStateAwareRequestResponse({
      headersSent: false,
      writableEnded: false,
      destroyed: false
    });
    Object.assign(pair.req.headers, { authorization: 'token caller' });
    void middleware.schedule(pair.req, pair.res);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls).toHaveLength(1);
    expect(core.remaining).toBe(4000);
  });

  test.each([
    [1, false],
    [2, false],
    [3, false],
    [1, true],
    [2, true]
  ])(
    'a burst never takes the simulated GitHub below minRemaining (seed %i, window rollover %s)',
    async (seed, rollover) => {
      vi.useRealTimers();
      const random = seededRandom(seed);
      const minRemaining = 100;
      // With rollover, GitHub's clock is 1.5s behind ours and its window ends 1-2s from now.
      const skew = rollover ? -1500 : 0;
      const githubNow = (): number => Date.now() + skew;
      const firstReset = Math.floor(githubNow() / 1000) + (rollover ? 2 : 3600);
      const github = new Map(
        [FAKE_TOKEN, SECOND_TOKEN].map((token) => [
          token,
          { core: 140, graphql: 160, reset: firstReset }
        ])
      );
      const refill = (state: { core: number; graphql: number; reset: number }): void => {
        if (githubNow() < state.reset * 1000) return;
        Object.assign(state, { core: 140, graphql: 160, reset: state.reset + 3600 });
      };
      const violations: string[] = [];

      const { fetch, spy: fetchSpy } = spyOnGitHubFetch();
      spy = fetchSpy;
      fetch.mockImplementation(async (_input, init) => {
        const token = (init?.headers as Record<string, string>).authorization.slice(6);
        const state = github.get(token)!;
        refill(state);
        return {
          status: StatusCodes.OK,
          headers: new Headers({ date: new Date(githubNow()).toUTCString() }),
          json: async () => ({
            resources: {
              ...RATE_LIMIT_RESOURCES,
              core: { remaining: state.core, reset: state.reset },
              graphql: { remaining: state.graphql, reset: state.reset }
            }
          })
        } as unknown as globalThis.Response;
      });

      const mockAgent = new MockAgent();
      mockAgent.disableNetConnect();
      mockAgent
        .get('https://api.github.com')
        .intercept({ path: () => true, method: () => true })
        .reply(async (opts) => {
          // GitHub counts the request on arrival; the response comes back after a random delay.
          const token = (opts.headers as Record<string, string>).authorization.slice(6);
          const resource = opts.path.startsWith('/graphql') ? 'graphql' : 'core';
          const state = github.get(token)!;
          refill(state);
          const conditional = resource === 'core' && random() < 0.3;
          const cost =
            resource === 'graphql'
              ? JSON.parse(String(opts.body)).variables.cost
              : conditional
                ? 0
                : 1;
          const statusCode =
            state[resource] < cost ? 403 : conditional ? StatusCodes.NOT_MODIFIED : StatusCodes.OK;
          if (statusCode !== 403) state[resource] -= cost;
          if (state[resource] < minRemaining) {
            violations.push(`${resource} of ${token.slice(-4)} at ${state[resource]}`);
          }
          const headers = {
            'x-ratelimit-limit': '5000',
            'x-ratelimit-remaining': `${state[resource]}`,
            'x-ratelimit-reset': `${state.reset}`,
            'x-ratelimit-resource': resource,
            date: new Date(githubNow()).toUTCString()
          };
          await sleep(Math.floor(random() * 25));
          return { statusCode, data: '', responseOptions: { headers } };
        })
        .persist();

      middleware = new Middleware([FAKE_TOKEN, SECOND_TOKEN], {
        minRemaining,
        maxQueueDepthPerWorker: 1000,
        queueWaitTimeout: rollover ? 5000 : 1500,
        dispatcher: mockAgent
      });
      await middleware.refreshRateLimits();
      const app = express();
      app.use((req, res) => middleware.schedule(req, res));
      const server = createServer(app).listen(0);

      try {
        // Each GraphQL query costs `cost` points: `cost` aliases of a 1-point (101 pages) query.
        const graphqlBody = (cost: number): Record<string, unknown> => ({
          query: `query { ${times(cost, (index) => `q${index}: search(first: 100, query: "x", type: ISSUE) { nodes { ... on Issue { comments(first: 1) { totalCount } } } }`).join(' ')} }`,
          variables: { cost }
        });
        const statuses = await Promise.all([
          ...times(200, (index) => request(server).get(`/repos/a/b/issues/${index}`)),
          ...times(80, () =>
            request(server)
              .post('/graphql')
              .send(graphqlBody(1 + Math.floor(random() * 8)))
          )
        ]).then((responses) => responses.map((response) => response.status));

        expect(violations).toEqual([]);
        expect(statuses).not.toContain(403);
        for (const state of github.values()) {
          if (rollover) {
            // Probes found the new window and traffic resumed in it.
            expect(state.reset).toBe(firstReset + 3600);
            expect(state.core).toBeLessThan(140);
          } else {
            // The estimate is exact once settled: REST uses the whole budget above the reserve.
            expect(state.core).toBe(minRemaining);
          }
        }
      } finally {
        server.close();
        await middleware.destroy();
        await mockAgent.close();
      }
    },
    20000
  );
});