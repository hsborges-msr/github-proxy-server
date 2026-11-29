/* Author: Hudson S. Borges */

import EventEmitter, { once } from 'node:events';
import { createServer, get, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { PassThrough, Writable } from 'node:stream';
import { brotliCompressSync, deflateSync, gzipSync } from 'node:zlib';

import { StatusCodes } from 'http-status-codes';
import {
  Agent,
  type Dispatcher,
  MockAgent,
  type MockPool,
  Headers as UndiciHeaders,
  request as undiciRequest
} from 'undici';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>();
  return { ...actual, request: vi.fn(actual.request) };
});

import { buildUpstreamUrl, ProxyClient } from './proxy-client';

describe('ProxyClient', () => {
  let client: ProxyClient;
  let mockAgent: MockAgent | undefined;
  let mockPool!: MockPool;

  const TARGET = 'https://api.example.com';
  const TIMEOUT = 5000;

  function intercept(method: string, path: string, body?: unknown) {
    return mockPool.intercept({
      method,
      path,
      ...(body === undefined
        ? {}
        : {
            body: (value: string): boolean =>
              Buffer.from(value).toString() ===
              (typeof body === 'string' ? body : JSON.stringify(body))
          })
    });
  }

  function normalizeHeaders(
    headers: UndiciHeaders | Record<string, string> | undefined
  ): Record<string, string> {
    return Object.fromEntries(new UndiciHeaders(headers).entries());
  }

  afterEach(async () => {
    await mockAgent?.close();
    mockAgent = undefined;
  });

  describe('constructor', () => {
    test('should create client with basic options', () => {
      const proxyClient = new ProxyClient({
        target: TARGET,
        timeout: TIMEOUT
      });

      expect(proxyClient).toBeInstanceOf(ProxyClient);
    });

    test('should create client with custom agent', async () => {
      const agent = new Agent({ keepAliveTimeout: 60000 });
      const proxyClient = new ProxyClient({
        target: TARGET,
        timeout: TIMEOUT,
        dispatcher: agent
      });

      expect(proxyClient).toBeInstanceOf(ProxyClient);
      await agent.close();
    });
  });

  describe('proxy method', () => {
    beforeEach(() => {
      mockAgent = new MockAgent();
      mockAgent.disableNetConnect();
      mockPool = mockAgent.get(TARGET);
      client = new ProxyClient({
        target: TARGET,
        timeout: TIMEOUT,
        dispatcher: mockAgent
      });
    });

    test('should proxy GET request successfully', async () => {
      intercept('GET', '/test').reply(StatusCodes.OK, { success: true });

      const { req, res } = createMockRequestResponse('GET', '/test');

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.OK);
      expect(res.writableFinished).toBe(true);
    });

    test('should proxy POST request with body', async () => {
      const requestBody = { data: 'test' };

      intercept('POST', '/test', requestBody).reply(StatusCodes.CREATED, { id: 123 });

      const { req, res } = createMockRequestResponse('POST', '/test', requestBody);

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.CREATED);
      expect(res.writableFinished).toBe(true);
    });

    test('should accept a request body exactly at the configured limit', async () => {
      client = new ProxyClient({
        target: TARGET,
        timeout: TIMEOUT,
        maxRequestBodyBytes: 7,
        dispatcher: mockAgent
      });
      intercept('POST', '/at-limit', '"12345"').reply(StatusCodes.OK, 'ok');
      const { req, res } = createMockRequestResponse('POST', '/at-limit', '12345', {
        'content-length': '7'
      });

      await expect(client.proxy(req, res)).resolves.toBeUndefined();
      expect(res.writableFinished).toBe(true);
    });

    test('should reject a declared body larger than the configured limit before buffering', async () => {
      client = new ProxyClient({ target: TARGET, timeout: TIMEOUT, maxRequestBodyBytes: 4 });
      const { req, res } = createMockRequestResponse('POST', '/too-large', '12345', {
        'content-length': '5'
      });

      await expect(client.proxy(req, res)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
      expect(req.resume).toHaveBeenCalledTimes(1);
    });

    test('should reject a chunked body when it exceeds the configured limit', async () => {
      client = new ProxyClient({ target: TARGET, timeout: TIMEOUT, maxRequestBodyBytes: 4 });
      const { req, res } = createMockRequestResponse('POST', '/too-large', '12345');

      await expect(client.proxy(req, res)).rejects.toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
    });

    test('should abort and clean up listeners while waiting for a slow upload', async () => {
      const timeoutClient = new ProxyClient({ target: TARGET, timeout: 10 });
      const req = Object.assign(new EventEmitter(), {
        method: 'POST',
        url: '/slow-upload',
        headers: { host: 'localhost:3000' },
        socket: { remoteAddress: '127.0.0.1', encrypted: false }
      }) as unknown as IncomingMessage;
      const { res } = createMockRequestResponse('POST', '/slow-upload');

      await expect(timeoutClient.proxy(req, res)).rejects.toMatchObject({ code: 'ETIMEDOUT' });
      expect(req.listenerCount('data')).toBe(0);
      expect(req.listenerCount('end')).toBe(0);
      expect(req.listenerCount('error')).toBe(0);
    });

    test('should copy request headers', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/test').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: { success: true } };
      });

      const { req, res } = createMockRequestResponse('GET', '/test', undefined, {
        'user-agent': 'test-agent',
        'x-custom-header': 'custom-value'
      });

      await client.proxy(req, res);

      expect(receivedHeaders['user-agent']).toBe('test-agent');
      expect(receivedHeaders['x-custom-header']).toBe('custom-value');
    });

    test('should filter hop-by-hop request headers and connection tokens', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/hop-by-hop').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: 'ok' };
      });

      const { req, res } = createMockRequestResponse('GET', '/hop-by-hop', undefined, {
        connection: 'keep-alive, x-request-hop',
        'keep-alive': 'timeout=5',
        'x-request-hop': 'remove-me',
        te: 'trailers',
        'x-end-to-end': 'preserve-me'
      });

      await client.proxy(req, res);

      expect(receivedHeaders.connection).toBeUndefined();
      expect(receivedHeaders['keep-alive']).toBeUndefined();
      expect(receivedHeaders['x-request-hop']).toBeUndefined();
      expect(receivedHeaders.te).toBeUndefined();
      expect(receivedHeaders['x-end-to-end']).toBe('preserve-me');
    });

    test('should preserve trusted forwarded headers named by inbound Connection', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/forwarded-connection').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: 'ok' };
      });

      const { req, res } = createMockRequestResponse('GET', '/forwarded-connection', undefined, {
        connection: 'x-forwarded-for, x-forwarded-host, x-forwarded-proto',
        'x-forwarded-for': 'spoofed-for',
        'x-forwarded-host': 'spoofed-host',
        'x-forwarded-proto': 'spoofed-proto'
      });

      await client.proxy(req, res);

      expect(receivedHeaders['x-forwarded-for']).toBe('127.0.0.1');
      expect(receivedHeaders['x-forwarded-host']).toBe('localhost:3000');
      expect(receivedHeaders['x-forwarded-proto']).toBe('http');
    });

    test('should preserve modified authorization despite an inbound Connection token', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/authorization').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: 'ok' };
      });

      const { req, res } = createMockRequestResponse('GET', '/authorization', undefined, {
        connection: 'authorization'
      });

      await client.proxy(req, res, {
        modifyHeaders: (headers) => ({ ...headers, authorization: 'token injected' })
      });

      expect(receivedHeaders.authorization).toBe('token injected');
    });

    test('should add forwarded metadata from the immediate request', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/test').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: { success: true } };
      });

      const { req, res } = createMockRequestResponse('GET', '/test', undefined, {
        host: 'incoming.example.com'
      });

      await client.proxy(req, res);

      expect(receivedHeaders['x-forwarded-for']).toBe('127.0.0.1');
      expect(receivedHeaders['x-forwarded-proto']).toBe('http');
      expect(receivedHeaders['x-forwarded-host']).toBe('incoming.example.com');
    });

    test('should derive HTTPS protocol from the request socket', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/test').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: { success: true } };
      });

      const { req, res } = createMockRequestResponse(
        'GET',
        '/test',
        undefined,
        {},
        { encrypted: true }
      );

      await client.proxy(req, res);

      expect(receivedHeaders['x-forwarded-proto']).toBe('https');
    });

    test('should replace spoofed forwarded headers with immediate request metadata', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/test').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: { success: true } };
      });

      const { req, res } = createMockRequestResponse('GET', '/test', undefined, {
        host: 'incoming.example.com',
        'x-forwarded-for': 'spoofed-client',
        'x-forwarded-host': 'spoofed.example.com',
        'x-forwarded-proto': 'https'
      });

      await client.proxy(req, res);

      expect(receivedHeaders['x-forwarded-for']).toBe('127.0.0.1');
      expect(receivedHeaders['x-forwarded-host']).toBe('incoming.example.com');
      expect(receivedHeaders['x-forwarded-proto']).toBe('http');
    });

    test('should send an empty forwarded host when the request has no host', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/test').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: { success: true } };
      });

      const { req, res } = createMockRequestResponse('GET', '/test');
      delete req.headers.host;

      await client.proxy(req, res);

      expect(receivedHeaders['x-forwarded-host']).toBe('');
    });

    test('should modify headers via modifyHeaders callback', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/test').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: { success: true } };
      });

      const { req, res } = createMockRequestResponse('GET', '/test');

      await client.proxy(req, res, {
        modifyHeaders: (headers) => {
          headers.authorization = 'Bearer test-token';
          return headers;
        }
      });

      expect(receivedHeaders.authorization).toBe('Bearer test-token');
    });

    test('should call onResponse callback', async () => {
      intercept('GET', '/test').reply(StatusCodes.OK, { success: true });

      const { req, res } = createMockRequestResponse('GET', '/test');

      const onResponse = vi.fn();

      await client.proxy(req, res, { onResponse });

      expect(onResponse).toHaveBeenCalledOnce();
      expect(onResponse).toHaveBeenCalledWith(
        expect.objectContaining({
          status: StatusCodes.OK,
          statusText: expect.any(String),
          headers: expect.any(Object)
        })
      );
    });

    test('should allow header manipulation in onResponse', async () => {
      intercept('GET', '/test').reply(
        StatusCodes.OK,
        { success: true },
        {
          headers: { 'x-rate-limit': '100' }
        }
      );

      const { req, res } = createMockRequestResponse('GET', '/test');

      await client.proxy(req, res, {
        onResponse: async (data) => {
          // Remove rate limit header
          delete data.headers['x-rate-limit'];
        }
      });

      // The header should be removed before copying to response
      expect(res.getHeader('x-rate-limit')).toBeUndefined();
    });

    test('should copy response headers', async () => {
      intercept('GET', '/test').reply(
        StatusCodes.OK,
        { success: true },
        { headers: { 'content-type': 'application/json', 'x-custom-header': 'custom-value' } }
      );

      const { req, res } = createMockRequestResponse('GET', '/test');

      await client.proxy(req, res);

      expect(res.getHeader('content-type')).toBe('application/json');
      expect(res.getHeader('x-custom-header')).toBe('custom-value');
    });

    test('should filter hop-by-hop response headers and preserve repeated cookies', async () => {
      intercept('GET', '/response-headers').reply(StatusCodes.OK, '', {
        headers: {
          connection: 'x-response-hop',
          'x-response-hop': 'remove-me',
          'x-end-to-end': 'preserve-me',
          'set-cookie': ['first=1; Path=/', 'second=2; Path=/']
        }
      });

      const { req, res } = createMockRequestResponse('GET', '/response-headers');

      await client.proxy(req, res);

      expect(res.getHeader('connection')).toBeUndefined();
      expect(res.getHeader('x-response-hop')).toBeUndefined();
      expect(res.getHeader('x-end-to-end')).toBe('preserve-me');
      expect(res.getHeader('set-cookie')).toEqual(['first=1; Path=/', 'second=2; Path=/']);
    });

    test('should handle empty response body', async () => {
      intercept('GET', '/test').reply(StatusCodes.NO_CONTENT);

      const { req, res } = createMockRequestResponse('GET', '/test');

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.NO_CONTENT);
      expect(res.writableFinished).toBe(true);
    });

    test('should handle large response bodies with streaming', async () => {
      const largeBody = 'x'.repeat(1024 * 1024); // 1MB
      intercept('GET', '/large').reply(StatusCodes.OK, largeBody);

      const { req, res } = createMockRequestResponse('GET', '/large');

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.OK);
      expect(res.writableFinished).toBe(true);
    });

    test('should throw ETIMEDOUT on timeout', async () => {
      const shortTimeout = 100;
      const timeoutClient = new ProxyClient({
        target: TARGET,
        timeout: shortTimeout,
        dispatcher: mockAgent
      });

      intercept('GET', '/slow')
        .reply(StatusCodes.OK)
        .delay(shortTimeout * 2);

      const { req, res } = createMockRequestResponse('GET', '/slow');

      await expect(timeoutClient.proxy(req, res)).rejects.toMatchObject({
        code: 'ETIMEDOUT'
      });
    });

    test('should cancel an active upstream request with the caller controller', async () => {
      const controller = new AbortController();
      intercept('GET', '/cancel')
        .reply(StatusCodes.OK)
        .delay(TIMEOUT * 2);

      const { req, res } = createMockRequestResponse('GET', '/cancel');
      const proxy = client.proxy(req, res, { abortController: controller });
      controller.abort();

      await expect(proxy).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    });

    test('should not mutate the response after cancellation during onResponse', async () => {
      const controller = new AbortController();
      let releaseResponse!: () => void;
      const responseHandling = new Promise<void>((resolve) => {
        releaseResponse = resolve;
      });
      let onResponseStarted!: () => void;
      const responseStarted = new Promise<void>((resolve) => {
        onResponseStarted = resolve;
      });
      intercept('GET', '/cancel-on-response').reply(StatusCodes.OK);

      const { req, res } = createMockRequestResponse('GET', '/cancel-on-response');
      const proxy = client.proxy(req, res, {
        abortController: controller,
        onResponse: async () => {
          onResponseStarted();
          await responseHandling;
        }
      });

      await responseStarted;
      controller.abort();
      releaseResponse();

      await expect(proxy).rejects.toMatchObject({ code: 'ETIMEDOUT' });
      expect(res.statusCode).toBe(0);
      expect(res.writableFinished).toBe(false);
    });

    test('should stop streamed writes after downstream cancellation', async () => {
      const controller = new AbortController();
      const body = new PassThrough();
      const request = vi.mocked(undiciRequest).mockResolvedValue({
        statusCode: StatusCodes.OK,
        headers: {},
        body
      } as unknown as Dispatcher.ResponseData);
      const { req, res } = createMockRequestResponse('GET', '/stream-cancel');

      try {
        const proxy = client.proxy(req, res, { abortController: controller });
        await vi.waitFor(() => expect(body.listenerCount('data')).toBeGreaterThan(0));
        controller.abort();
        body.write('late chunk');

        await expect(proxy).rejects.toMatchObject({ code: 'ETIMEDOUT' });
        expect(res.writableFinished).toBe(false);
        expect(res.write).not.toHaveBeenCalled();
        expect(body.destroyed).toBe(true);
      } finally {
        request.mockRestore();
      }
    });

    test('should honour downstream backpressure while streaming', async () => {
      const body = new PassThrough();
      const request = vi.mocked(undiciRequest).mockResolvedValue({
        statusCode: StatusCodes.OK,
        headers: {},
        body
      } as unknown as Dispatcher.ResponseData);
      const { req, res, chunks } = createMockRequestResponse(
        'GET',
        '/backpressure',
        undefined,
        {},
        {},
        {
          highWaterMark: 1,
          writeDelay: true
        }
      );

      try {
        const proxy = client.proxy(req, res);
        await vi.waitFor(() => expect(body.listenerCount('data')).toBeGreaterThan(0));
        body.write('a');
        body.write('b');
        await vi.waitFor(() => expect(body.isPaused()).toBe(true));
        expect(chunks.length).toBeLessThan(2);
        body.end('c');

        await proxy;
        expect(Buffer.concat(chunks).toString()).toBe('abc');
        expect(res.listenerCount('drain')).toBe(0);
        expect(res.writableFinished).toBe(true);
      } finally {
        request.mockRestore();
      }
    });

    test('should map an abort while streaming to a real ServerResponse to ETIMEDOUT', async () => {
      const controller = new AbortController();
      const body = new PassThrough();
      const request = vi.mocked(undiciRequest).mockResolvedValue({
        statusCode: StatusCodes.OK,
        headers: {},
        body
      } as unknown as Dispatcher.ResponseData);
      let proxied!: Promise<void>;
      const server = createServer((req, res) => {
        proxied = client.proxy(req, res, { abortController: controller });
        proxied.catch(() => undefined);
      });

      try {
        server.listen(0);
        await once(server, 'listening');
        const { port } = server.address() as AddressInfo;
        body.write('partial');
        const clientRequest = get({ port, path: '/stream-abort' });
        clientRequest.on('error', () => undefined);
        const [response] = (await once(clientRequest, 'response')) as [IncomingMessage];
        response.on('error', () => undefined);
        response.resume();
        controller.abort();

        await expect(proxied).rejects.toMatchObject({ code: 'ETIMEDOUT' });
      } finally {
        request.mockRestore();
        server.closeAllConnections();
        server.close();
      }
    });

    test('should destroy the upstream body when the client disconnects', async () => {
      const body = new PassThrough();
      const request = vi.mocked(undiciRequest).mockResolvedValue({
        statusCode: StatusCodes.OK,
        headers: {},
        body
      } as unknown as Dispatcher.ResponseData);
      const { req, res } = createMockRequestResponse('GET', '/client-disconnect');

      try {
        const proxy = client.proxy(req, res);
        await vi.waitFor(() => expect(body.listenerCount('data')).toBeGreaterThan(0));
        res.destroy();

        await expect(proxy).rejects.toMatchObject({ code: 'ERR_STREAM_PREMATURE_CLOSE' });
        expect(body.destroyed).toBe(true);
      } finally {
        request.mockRestore();
      }
    });

    test('should handle network errors', async () => {
      intercept('GET', '/error').replyWithError(new Error('Network error'));

      const { req, res } = createMockRequestResponse('GET', '/error');

      await expect(client.proxy(req, res)).rejects.toThrow('Network error');
    });

    test('should handle HTTP error responses', async () => {
      intercept('GET', '/not-found').reply(StatusCodes.NOT_FOUND, { error: 'Not Found' });

      const { req, res } = createMockRequestResponse('GET', '/not-found');

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.NOT_FOUND);
      expect(res.writableFinished).toBe(true);
    });

    test('should handle redirect responses with redirect: manual', async () => {
      intercept('GET', '/redirect').reply(StatusCodes.MOVED_PERMANENTLY, undefined, {
        headers: { location: 'https://api.example.com/new-location' }
      });

      const { req, res } = createMockRequestResponse('GET', '/redirect');

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.MOVED_PERMANENTLY);
      expect(res.getHeader('location')).toBe('https://api.example.com/new-location');
    });

    test('should handle array headers', async () => {
      intercept('GET', '/test').reply(StatusCodes.OK, { success: true });

      const { req, res } = createMockRequestResponse('GET', '/test', undefined, {
        accept: ['application/json', 'text/html']
      });

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.OK);
    });

    test('should remove host header to avoid conflicts', async () => {
      let receivedHeaders: Record<string, string> = {};

      intercept('GET', '/test').reply(({ headers }) => {
        receivedHeaders = normalizeHeaders(headers);
        return { statusCode: StatusCodes.OK, data: { success: true } };
      });

      const { req, res } = createMockRequestResponse('GET', '/test', undefined, {
        host: 'original-host.com'
      });

      await client.proxy(req, res);

      // Host header should not be forwarded (or it should be the target host)
      expect(receivedHeaders.host).not.toBe('original-host.com');
    });

    test('should handle PUT requests', async () => {
      const requestBody = { updated: true };

      intercept('PUT', '/resource/123', requestBody).reply(StatusCodes.OK, { success: true });

      const { req, res } = createMockRequestResponse('PUT', '/resource/123', requestBody);

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.OK);
      expect(res.writableFinished).toBe(true);
    });

    test('should handle DELETE requests', async () => {
      intercept('DELETE', '/resource/123').reply(StatusCodes.NO_CONTENT);

      const { req, res } = createMockRequestResponse('DELETE', '/resource/123');

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.NO_CONTENT);
      expect(res.writableFinished).toBe(true);
    });

    test('should handle PATCH requests', async () => {
      const requestBody = { field: 'new-value' };

      intercept('PATCH', '/resource/123', requestBody).reply(StatusCodes.OK, { success: true });

      const { req, res } = createMockRequestResponse('PATCH', '/resource/123', requestBody);

      await client.proxy(req, res);

      expect(res.statusCode).toBe(StatusCodes.OK);
      expect(res.writableFinished).toBe(true);
    });

    test('should reject and destroy the upstream body on downstream write errors', async () => {
      intercept('GET', '/streaming-error').reply(StatusCodes.OK, 'test response');

      const { req, res } = createMockRequestResponse(
        'GET',
        '/streaming-error',
        undefined,
        {},
        {},
        {
          writeError: new Error('Write error during streaming')
        }
      );

      await expect(client.proxy(req, res)).rejects.toThrow('Write error during streaming');
    });

    test('should allow header mutation in onResponse callback', async () => {
      intercept('GET', '/test').reply(
        StatusCodes.OK,
        { success: true },
        { headers: { 'x-rate-limit': '100', 'x-scope': 'repo' } }
      );

      const { req, res } = createMockRequestResponse('GET', '/test');

      await client.proxy(req, res, {
        onResponse: async (data) => {
          // Mutate headers: delete existing and add new
          delete data.headers['x-rate-limit'];
          delete data.headers['x-scope'];
          data.headers['x-custom'] = 'value';
        }
      });

      expect(res.getHeader('x-rate-limit')).toBeUndefined();
      expect(res.getHeader('x-scope')).toBeUndefined();
      expect(res.getHeader('x-custom')).toBe('value');
    });

    test('should pass a gzip body through byte-identical with its encoding headers', async () => {
      const compressed = gzipSync(JSON.stringify({ success: true }));
      intercept('GET', '/gzip').reply(StatusCodes.OK, compressed, {
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': String(compressed.length)
        }
      });

      const { req, res, chunks } = createMockRequestResponse('GET', '/gzip');

      await client.proxy(req, res);

      expect(res.getHeader('content-encoding')).toBe('gzip');
      expect(res.getHeader('content-length')).toBe(String(compressed.length));
      expect(Buffer.concat(chunks).equals(compressed)).toBe(true);
    });

    describe('inspectErrorBodies', () => {
      test.each([
        ['gzip', gzipSync],
        ['br', brotliCompressSync],
        ['deflate', deflateSync],
        ['identity', (value: string): Buffer => Buffer.from(value)]
      ])(
        'should decode a %s 403 body for onResponse and forward the raw bytes',
        async (encoding, compress) => {
          const message = JSON.stringify({ message: 'API rate limit exceeded for user ID 1' });
          const compressed = compress(message);
          intercept('GET', '/limited').reply(StatusCodes.FORBIDDEN, compressed, {
            headers: { 'content-encoding': encoding, 'content-length': String(compressed.length) }
          });
          const onResponse = vi.fn();
          const { req, res, chunks } = createMockRequestResponse('GET', '/limited');

          await client.proxy(req, res, { inspectErrorBodies: true, onResponse });

          expect(onResponse).toHaveBeenCalledWith(expect.objectContaining({ body: message }));
          expect(res.statusCode).toBe(StatusCodes.FORBIDDEN);
          expect(res.getHeader('content-encoding')).toBe(encoding);
          expect(Buffer.concat(chunks).equals(compressed)).toBe(true);
        }
      );

      test('should write nothing and destroy the upstream body when onResponse discards', async () => {
        const body = new PassThrough();
        body.end('{"message":"You have exceeded a secondary rate limit"}');
        const request = vi.mocked(undiciRequest).mockResolvedValue({
          statusCode: StatusCodes.TOO_MANY_REQUESTS,
          headers: {},
          body
        } as unknown as Dispatcher.ResponseData);
        const { req, res, chunks } = createMockRequestResponse('GET', '/limited');

        try {
          await client.proxy(req, res, {
            inspectErrorBodies: true,
            onResponse: () => 'discard'
          });

          expect(body.destroyed).toBe(true);
          expect(res.statusCode).toBe(0);
          expect(res.setHeader).not.toHaveBeenCalled();
          expect(res.writableEnded).toBe(false);
          expect(chunks).toHaveLength(0);
        } finally {
          request.mockRestore();
        }
      });

      const CAP = 64 * 1024;
      const KiB = 1024;
      const LAYOUTS: Array<[string, number[]]> = [
        ['many small chunks', Array.from({ length: 300 }, () => KiB)],
        ['a chunk straddling the cap', [CAP - 10, 20, 50 * KiB]],
        ['a chunk ending exactly at the cap', [CAP, 1, 30 * KiB]],
        ['one chunk above the cap', [200 * KiB]],
        ['uneven chunks', [1, 63 * KiB, 2 * KiB - 1, 7, 100 * KiB, 3]],
        ['four 50 KiB chunks', [50 * KiB, 50 * KiB, 50 * KiB, 50 * KiB]],
        ['a body of exactly the cap', [CAP]],
        ['a body ending at the cap', [CAP - 10, 10]]
      ];

      test.each(
        LAYOUTS.flatMap(([name, sizes]) => [
          [name, 'pre-buffered', sizes],
          [name, 'one chunk per tick', sizes]
        ])
      )('should forward a 403 body above the cap intact: %s, %s', async (_name, timing, sizes) => {
        // Position-dependent ASCII, so a dropped, duplicated or reordered byte changes the result.
        const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-';
        const total = sizes.reduce((sum, size) => sum + size, 0);
        const original = Buffer.from(
          Array.from({ length: total }, (_, index) => ALPHABET[index % ALPHABET.length]).join('')
        );
        const body = new PassThrough();
        const request = vi.mocked(undiciRequest).mockResolvedValue({
          statusCode: StatusCodes.FORBIDDEN,
          headers: {},
          body
        } as unknown as Dispatcher.ResponseData);
        const pieces: Buffer[] = [];
        let offset = 0;
        for (const size of sizes) {
          pieces.push(original.subarray(offset, offset + size));
          offset += size;
        }
        const feed = async (): Promise<void> => {
          for (const piece of pieces) {
            body.write(piece);
            if (timing === 'one chunk per tick') await new Promise(setImmediate);
          }
          body.end();
        };
        const onResponse = vi.fn();
        const { req, res, chunks } = createMockRequestResponse('GET', '/large-403');

        try {
          if (timing === 'pre-buffered') await feed();
          const fed = timing === 'pre-buffered' ? Promise.resolve() : feed();
          await client.proxy(req, res, { inspectErrorBodies: true, onResponse });
          await fed;

          const inspected: string = onResponse.mock.calls[0][0].body;
          expect(inspected).toBe(original.subarray(0, CAP).toString());
          expect(Buffer.concat(chunks).equals(original)).toBe(true);
          expect(res.writableFinished).toBe(true);
        } finally {
          request.mockRestore();
        }
      });

      test('should forward a large 403 body intact from a real upstream socket', async () => {
        const total = 300 * 1024;
        const original = Buffer.from(
          Array.from({ length: total }, (_, index) => String.fromCharCode(97 + (index % 23))).join(
            ''
          )
        );
        const upstream = createServer(async (_req, res) => {
          res.writeHead(StatusCodes.FORBIDDEN);
          // Irregular writes with pauses, so chunk boundaries fall on and around the cap.
          for (let offset = 0; offset < total; ) {
            const size = Math.min(total - offset, offset < 64 * 1024 ? 4093 : 17000);
            res.write(original.subarray(offset, offset + size));
            offset += size;
            await new Promise(setImmediate);
          }
          res.end();
        });
        const agent = new Agent();
        try {
          upstream.listen(0);
          await once(upstream, 'listening');
          const { port } = upstream.address() as AddressInfo;
          const realClient = new ProxyClient({
            target: `http://127.0.0.1:${port}`,
            timeout: TIMEOUT,
            dispatcher: agent
          });
          const onResponse = vi.fn();
          const { req, res, chunks } = createMockRequestResponse('GET', '/large-403');

          await realClient.proxy(req, res, { inspectErrorBodies: true, onResponse });

          expect(onResponse.mock.calls[0][0].body).toBe(original.subarray(0, 64 * 1024).toString());
          expect(Buffer.concat(chunks).equals(original)).toBe(true);
        } finally {
          await agent.close();
          upstream.close();
        }
      });

      test('should stream other responses without buffering them', async () => {
        const body = new PassThrough();
        const request = vi.mocked(undiciRequest).mockResolvedValue({
          statusCode: StatusCodes.OK,
          headers: {},
          body
        } as unknown as Dispatcher.ResponseData);
        const onResponse = vi.fn();
        const { req, res, chunks } = createMockRequestResponse('GET', '/stream');

        try {
          const proxy = client.proxy(req, res, { inspectErrorBodies: true, onResponse });
          body.write('first');
          // Headers and the first chunk reach the client while upstream is still sending.
          await vi.waitFor(() => expect(chunks).toHaveLength(1));
          expect(onResponse).toHaveBeenCalledWith(expect.objectContaining({ body: undefined }));
          body.end('second');
          await proxy;
          expect(Buffer.concat(chunks).toString()).toBe('firstsecond');
        } finally {
          request.mockRestore();
        }
      });
    });

    test('should send a pre-read body without consuming the request again', async () => {
      intercept('POST', '/buffered', 'buffered').reply(StatusCodes.OK, 'ok');
      const { req, res } = createMockRequestResponse('POST', '/buffered', 'ignored');

      await client.proxy(req, res, { body: Buffer.from('buffered') });

      expect(res.statusCode).toBe(StatusCodes.OK);
      expect(req.on).not.toHaveBeenCalled();
    });
  });

  describe('upstream origin pinning', () => {
    const UNSAFE_TARGETS = [
      '//evil.example/x',
      '///evil.example/x',
      '/\\evil.example/x',
      '/\\/evil.example/x',
      '/%2F%2Fevil.example/x',
      '/%2fevil.example/x',
      '/%5Cevil.example/x',
      '/%5c%5cevil.example/x',
      'http://evil.example/x',
      'https://evil.example/x',
      'evil.example/x',
      '*',
      '/\t/evil.example/x',
      '/\n/evil.example/x',
      '/\r/evil.example/x',
      '/\t\\evil.example/x',
      '/\r\n\\evil.example/x',
      '/repos/o/r\x00',
      '/repos/o/r\x7f'
    ];

    test.each(UNSAFE_TARGETS)('should not build an upstream URL for %s', (requestUrl) => {
      expect(buildUpstreamUrl(TARGET, requestUrl)).toBeUndefined();
    });

    test.each(UNSAFE_TARGETS)('should reject %s without any network call', async (requestUrl) => {
      mockAgent = new MockAgent();
      mockAgent.disableNetConnect();
      const evil = mockAgent.get('https://evil.example');
      evil
        .intercept({ path: () => true, method: 'GET' })
        .reply(StatusCodes.OK)
        .persist();
      client = new ProxyClient({ target: TARGET, timeout: TIMEOUT, dispatcher: mockAgent });
      vi.mocked(undiciRequest).mockClear();
      const { req, res } = createMockRequestResponse('GET', requestUrl);

      await expect(client.proxy(req, res)).rejects.toMatchObject({
        code: 'INVALID_REQUEST_PATH'
      });
      expect(undiciRequest).not.toHaveBeenCalled();
      expect(mockAgent.pendingInterceptors()).toHaveLength(1);
    });

    test.each([
      '/',
      '/repos/o/r',
      '/repos/o/r/branches/feature%2Fx',
      '/repos/o/r/contents/a%20b%5Cc',
      '/search/code?q=foo+bar%2F%2Fbaz&per_page=100',
      '/users/o?since=1&q=%2F%2Fevil.example'
    ])('should forward %s byte-identical to the target origin', async (requestUrl) => {
      const seen: string[] = [];
      const upstream = createServer((req, res) => {
        seen.push(req.url ?? '');
        res.end('ok');
      });
      try {
        upstream.listen(0);
        await once(upstream, 'listening');
        const { port } = upstream.address() as AddressInfo;
        client = new ProxyClient({ target: `http://127.0.0.1:${port}/ignored`, timeout: TIMEOUT });
        const { req, res } = createMockRequestResponse('GET', requestUrl);

        await client.proxy(req, res);

        expect(res.statusCode).toBe(StatusCodes.OK);
        expect(seen).toEqual([requestUrl]);
      } finally {
        upstream.close();
      }
    });
  });
});

/**
 * Helper function to create mock request and response objects
 */
function createMockRequestResponse(
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string | string[]> = {},
  socketOptions: { encrypted?: boolean; remoteAddress?: string } = {},
  resOptions: { highWaterMark?: number; writeDelay?: boolean; writeError?: Error } = {}
): { req: IncomingMessage; res: ServerResponse; chunks: Buffer[] } {
  const req = {
    method,
    url,
    headers: {
      ...headers,
      host: headers.host || 'localhost:3000'
    },
    socket: {
      remoteAddress: socketOptions.remoteAddress || '127.0.0.1',
      encrypted: socketOptions.encrypted || false
    },
    resume: vi.fn(),
    on: vi.fn((event: string, callback: (chunk?: Buffer) => void) => {
      if (event === 'data' && body) {
        // Emit body data
        setImmediate(() => callback(Buffer.from(JSON.stringify(body))));
      } else if (event === 'end') {
        // Emit end event
        setImmediate(() => callback());
      }
      return req;
    })
  } as unknown as IncomingMessage;

  const responseHeaders = new Map<string, string | number | string[]>();
  const chunks: Buffer[] = [];

  const res = new Writable({
    highWaterMark: resOptions.highWaterMark,
    write(chunk: Buffer, _encoding, callback) {
      if (resOptions.writeError) return callback(resOptions.writeError);
      chunks.push(chunk);
      if (resOptions.writeDelay) setTimeout(callback, 5);
      else callback();
    }
  }) as unknown as ServerResponse;
  Object.assign(res, {
    statusCode: 0,
    statusMessage: '',
    setHeader: vi.fn((name: string, value: string | number | string[]) => {
      responseHeaders.set(name.toLowerCase(), value);
    }),
    getHeader: vi.fn((name: string) => {
      return responseHeaders.get(name.toLowerCase());
    })
  });
  vi.spyOn(res, 'write');

  return { req, res, chunks };
}