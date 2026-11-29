import { timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { get, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';

import { StatusCodes } from 'http-status-codes';
import repeat from 'lodash/repeat.js';
import times from 'lodash/times.js';
import nock from 'nock';
import request from 'supertest';
import { withFile } from 'tmp-promise';
import { MockAgent, type MockPool } from 'undici';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { type CliOpts, createProxyServer, parseTokens, readTokensFile } from './server.js';

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) };
});

const createdApps: Array<ReturnType<typeof createProxyServer>> = [];
let mockAgent: MockAgent;
let mockPool: MockPool;

beforeAll(() => {
  mockAgent = new MockAgent();
  mockAgent.disableNetConnect();
  mockPool = mockAgent.get('https://api.github.com');
  mockPool.intercept({ path: '/', method: 'GET' }).reply(StatusCodes.OK).persist();
  mockPool
    .intercept({
      path: '/user',
      method: 'GET',
      headers: { authorization: `token ${repeat('i', 40)}` }
    })
    .reply(StatusCodes.UNAUTHORIZED)
    .persist();
  mockPool.intercept({ path: '/user', method: 'GET' }).reply(StatusCodes.OK).persist();
  mockPool
    .intercept({
      path: '/auth-check',
      method: 'GET',
      headers: { authorization: `token ${repeat('i', 40)}` }
    })
    .reply(StatusCodes.UNAUTHORIZED)
    .persist();
  mockPool.intercept({ path: '/auth-check', method: 'GET' }).reply(StatusCodes.OK).persist();
  mockPool.intercept({ path: '/graphql', method: 'POST' }).reply(StatusCodes.OK).persist();
});

afterAll(async () => {
  await mockAgent.close();
  nock.cleanAll();
  nock.restore();
});

function createTestApp(options: CliOpts): ReturnType<typeof createProxyServer> {
  const app = createProxyServer(options);
  createdApps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(createdApps.splice(0).map((app) => app.destroy()));
});

describe('Test tokens file parser', () => {
  test('it should check tokens length', () => {
    expect(() => parseTokens(times(15, () => 'a').join(''))).toThrowError();
    expect(() => parseTokens(times(40, () => 'a').join(''))).not.toThrowError();
  });

  test('it should skip lines starting with # (comments)', () => {
    expect(() => parseTokens('# this is a comment')).not.toThrowError();
    expect(parseTokens('# this is a comment')).toHaveLength(0);
  });

  test('it should support tokens with owner (<owner>:<token>)', () => {
    const token = times(40, () => 'a').join('');
    expect(parseTokens(`hsborges-msr:${token}`)).toEqual([token]);
    expect(
      parseTokens(
        times(2, (number) => `hsborges-msr-${number}:${times(40, () => number).join('')}`).join(
          '\n'
        )
      )
    ).toHaveLength(2);
  });

  test('it should remove duplicated tokens', () => {
    const token = times(40, () => 'a').join('');
    expect(parseTokens(times(2, () => `hsborges-msr:${token}`).join('\n'))).toEqual([token]);
  });

  test('it should read tokens from a file', async () => {
    await withFile(async ({ path }) => {
      const token = repeat('0', 40);
      writeFileSync(path, token);
      expect(readTokensFile(path)).toEqual([token]);
    });
  });

  test('it should throw an error if a file not exists', () => {
    expect(() => readTokensFile('./not-exists.txt')).toThrowError();
  });
});

describe('Test create proxy server', () => {
  let params: CliOpts;

  beforeAll(() => {
    nock('https://api.github.com', { allowUnmocked: false })
      .get('/rate_limit')
      .matchHeader('authorization', `token ${repeat('i', 40)}`)
      .reply(401)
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

  beforeEach(async () => {
    params = {
      tokens: [repeat('0', 40)],
      minRemaining: 0,
      requestTimeout: 500,
      silent: true,
      dispatcher: mockAgent
    };
  });

  test('it should emit an error if no valid tokens are provided', async () => {
    params.tokens = ['invalid'];
    expect(() => createProxyServer(params)).toThrowError();
  });

  test.each([
    ['requestTimeout', { requestTimeout: 0 }],
    ['minRemaining', { minRemaining: -1 }],
    ['timeBudgetMultiplier', { timeBudgetMultiplier: Infinity }],
    ['secondaryLimitFactor', { secondaryLimitFactor: 0 }]
  ])('it should validate direct %s configuration', (_name, invalidOptions) => {
    expect(() => createProxyServer({ ...params, ...invalidOptions })).toThrow(`Invalid ${_name}`);
  });

  test('it should expose the router status, one entry per token', () => {
    const app = createTestApp(params);
    const status = app.status();
    expect(status.tokens).toHaveLength(params.tokens.length);
    expect(status.queues).toEqual({ core: 0, search: 0, code_search: 0, graphql: 0 });
  });

  test('it should expose an idempotent asynchronous app destroy method', async () => {
    const app = createTestApp(params);
    const destruction = app.destroy();

    expect(app.destroy()).toBe(destruction);
    await destruction;
  });

  test('it should accept GET requests and reject unsupported methods', async () => {
    const app = createTestApp(params);
    await request(app).get('/').expect(StatusCodes.OK);

    for (const method of ['post', 'patch', 'put', 'delete'] as const) {
      await request(app)
        [method]('/')
        .expect(StatusCodes.METHOD_NOT_ALLOWED)
        .expect({ message: 'Endpoint not supported' });
    }
  });

  test('it should pass a gzip upstream body through byte-identical', async () => {
    const compressed = gzipSync(JSON.stringify({ data: repeat('x', 4096) }));
    mockPool
      .intercept({ path: '/gzip-passthrough', method: 'GET' })
      .reply(StatusCodes.OK, compressed, {
        headers: {
          'content-type': 'application/json',
          'content-encoding': 'gzip',
          'content-length': String(compressed.length)
        }
      });
    const app = createTestApp(params);

    const server = app.listen(0);
    try {
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const [response] = (await once(
        get({ port, path: '/gzip-passthrough', headers: { 'accept-encoding': 'gzip' } }),
        'response'
      )) as [IncomingMessage];
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk as Buffer);

      expect(response.statusCode).toBe(StatusCodes.OK);
      expect(response.headers['content-encoding']).toBe('gzip');
      expect(response.headers['content-length']).toBe(String(compressed.length));
      expect(Buffer.concat(chunks).equals(compressed)).toBe(true);
    } finally {
      server.close();
    }
  });

  test('it should still compress identity upstream bodies when the client accepts it', async () => {
    const payload = JSON.stringify({ data: repeat('x', 4096) });
    mockPool.intercept({ path: '/identity', method: 'GET' }).reply(StatusCodes.OK, payload, {
      headers: { 'content-type': 'application/json' }
    });
    const app = createTestApp(params);

    const response = await request(app)
      .get('/identity')
      .set('accept-encoding', 'gzip')
      .expect(StatusCodes.OK);

    expect(response.headers['content-encoding']).toBe('gzip');
    expect(response.body).toEqual(JSON.parse(payload));
  });

  test('it should accept POSTs only to /graphql', async () => {
    const app = createTestApp(params);
    await request(app).post('/graphql').expect(StatusCodes.OK);
  });

  test.each(['/GRAPHQL', '/GraphQL'])(
    'it should apply the GraphQL policy to the case variant %s',
    async (path) => {
      const app = createTestApp(params);
      await request(app)
        .post(path)
        .send({ query: 'mutation { addStar { id } }' })
        .expect(StatusCodes.METHOD_NOT_ALLOWED);
      await request(app)
        .post(path)
        .send({ query: '{ viewer { login } }' })
        .expect(StatusCodes.FORBIDDEN);
    }
  );

  test.each(['/USER', '/User/Emails'])('it should block the case variant %s', async (path) => {
    await request(createTestApp(params)).get(path).expect(StatusCodes.FORBIDDEN);
  });

  test('it should reject GraphQL mutations unless allowGraphQLMutations is set', async () => {
    const mutation = { query: 'mutation { addStar { id } }' };
    await request(createTestApp(params))
      .post('/graphql')
      .send(mutation)
      .expect(StatusCodes.METHOD_NOT_ALLOWED)
      .expect({ message: 'GraphQL mutations are not supported' });
    await request(createTestApp({ ...params, allowGraphQLMutations: true }))
      .post('/graphql')
      .send(mutation)
      .expect(StatusCodes.OK);
  });

  test('it should expose only the public health contract when monitoring is disabled', async () => {
    const app = createTestApp({ ...params, statusMonitor: false });

    await request(app).get('/status').expect(StatusCodes.OK).expect({ status: 'ok' });
    await request(app).get('/status/').expect(StatusCodes.OK).expect({ status: 'ok' });
    await request(app).get('/status/unknown').expect(StatusCodes.NOT_FOUND);
    await request(app).get('/metrics').expect(StatusCodes.NOT_FOUND);
  });

  test('it should emit logs when enabled', async () => {
    const app = createTestApp({ ...params, silent: false });

    const logs: string[] = [];
    app.on('log', (data) => logs.push(data.toString()));

    await request(app).get('/').expect(StatusCodes.OK);
    expect(logs.length).toBeGreaterThan(0);

    const currentLength = logs.length;
    await request(app).get('/').expect(StatusCodes.OK);
    expect(logs.length).toBe(currentLength + 1);
  });

  test('it should not emit logs when disabled', async () => {
    const app = createTestApp({ ...params, silent: true });

    const logs: string[] = [];
    app.on('log', (data) => logs.push(data.toString()));

    await request(app).get('/').expect(StatusCodes.OK);
    expect(logs.length).toBe(0);
  });

  test('it should emit an error when invalid token are detected', async () => {
    const app = createTestApp({ ...params, tokens: [repeat('i', 40)] });

    const errors: string[] = [];
    app.on('error', (data) => errors.push(data.toString()));

    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(errors.length).toBeGreaterThan(0);
  });

  test('it should not pass authorization tokens by default', async () => {
    const app = createTestApp(params);

    await request(app)
      .get('/auth-check')
      .set('Authorization', `token ${repeat('i', 40)}`)
      .expect(StatusCodes.OK);
    await request(app).get('/auth-check').expect(StatusCodes.OK);
  });

  test('it should allow users to user own authorization tokens', async () => {
    const app = createTestApp({ ...params, overrideAuthorization: false });

    await request(app)
      .get('/auth-check')
      .set('Authorization', `token ${repeat('i', 40)}`)
      .expect(StatusCodes.UNAUTHORIZED);

    await request(app).get('/auth-check').expect(StatusCodes.OK);
  });

  test('it should block authenticated-user endpoints only when a pool token is injected', async () => {
    const forbidden = {
      message: 'Authenticated-user endpoints are not available through the proxy'
    };
    const viewer = { query: '{ viewer { login } }' };
    const clientToken = `token ${repeat('i', 40)}`;
    const overriding = createTestApp(params);
    await request(overriding).get('/user').expect(StatusCodes.FORBIDDEN).expect(forbidden);
    await request(overriding)
      .get('/user')
      .set('Authorization', clientToken)
      .expect(StatusCodes.FORBIDDEN);
    await request(overriding).post('/graphql').send(viewer).expect(StatusCodes.FORBIDDEN);

    const passthrough = createTestApp({ ...params, overrideAuthorization: false });
    await request(passthrough).get('/user').expect(StatusCodes.FORBIDDEN);
    await request(passthrough)
      .get('/user')
      .set('Authorization', clientToken)
      .expect(StatusCodes.UNAUTHORIZED);
    await request(passthrough)
      .post('/graphql')
      .set('Authorization', clientToken)
      .send(viewer)
      .expect(StatusCodes.OK);
  });

  test.each([
    '//evil.example/x',
    '///evil.example/x',
    '/\\evil.example/x',
    '/%2F%2Fevil.example/x',
    '/%5Cevil.example/x',
    'http://evil.example/x'
  ])('it should reject %s with 400 before contacting any host', async (path) => {
    const evil = mockAgent.get('http://evil.example');
    evil
      .intercept({ path: () => true, method: 'GET' })
      .reply(StatusCodes.OK)
      .persist();
    const secureEvil = mockAgent.get('https://evil.example');
    secureEvil
      .intercept({ path: () => true, method: 'GET' })
      .reply(StatusCodes.OK)
      .persist();
    const app = createTestApp(params);
    const server = app.listen(0);
    try {
      await once(server, 'listening');
      const { port } = server.address() as AddressInfo;
      const [response] = (await once(get({ port, path }), 'response')) as [IncomingMessage];
      const chunks: Buffer[] = [];
      for await (const chunk of response) chunks.push(chunk as Buffer);

      expect(response.statusCode).toBe(StatusCodes.BAD_REQUEST);
      expect(JSON.parse(Buffer.concat(chunks).toString())).toEqual({
        message: 'Invalid request path'
      });
      expect(
        mockAgent.pendingInterceptors().filter(({ origin }) => String(origin).includes('evil'))
      ).toHaveLength(2);
    } finally {
      server.close();
      await evil.close();
      await secureEvil.close();
    }
  });
});

describe('Test proxy authentication', () => {
  let params: CliOpts;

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

  beforeEach(() => {
    params = {
      tokens: [repeat('0', 40)],
      minRemaining: 0,
      requestTimeout: 500,
      silent: true,
      dispatcher: mockAgent,
      auth: {
        username: 'testuser',
        password: 'testpass'
      }
    };
  });

  test('it should require authentication when auth is configured', async () => {
    const app = createTestApp(params);
    await request(app).get('/').expect(StatusCodes.UNAUTHORIZED);
    await request(app).post('/graphql').expect(StatusCodes.UNAUTHORIZED);
  });

  test('it should accept valid credentials', async () => {
    const app = createTestApp(params);
    await request(app).get('/').auth('testuser', 'testpass').expect(StatusCodes.OK);
  });

  test('it should reject invalid username', async () => {
    const app = createTestApp(params);
    await request(app).get('/').auth('wronguser', 'testpass').expect(StatusCodes.UNAUTHORIZED);
  });

  test('it should reject invalid password', async () => {
    const app = createTestApp(params);
    await request(app).get('/').auth('testuser', 'wrongpass').expect(StatusCodes.UNAUTHORIZED);
  });

  test('it should compare credentials in constant time', async () => {
    const app = createTestApp(params);
    vi.mocked(timingSafeEqual).mockClear();
    await request(app).get('/').auth('testuser', 'wrongpass').expect(StatusCodes.UNAUTHORIZED);
    expect(timingSafeEqual).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['shorter', 'testuser', 'test'],
    ['longer', 'testuser', 'testpass-and-more'],
    ['empty', '', '']
  ])('it should reject %s credentials safely', async (_name, username, password) => {
    const app = createTestApp(params);
    await request(app).get('/').auth(username, password).expect(StatusCodes.UNAUTHORIZED);
  });

  test.each(['Bearer not-basic', 'Basic not-base64'])(
    'it should reject malformed authorization header %s',
    async (authorization) => {
      const app = createTestApp(params);
      await request(app)
        .get('/')
        .set('Authorization', authorization)
        .expect(StatusCodes.UNAUTHORIZED);
    }
  );

  test('it should return WWW-Authenticate header on unauthorized', async () => {
    const app = createTestApp(params);
    const response = await request(app).get('/').expect(StatusCodes.UNAUTHORIZED);
    expect(response.headers['www-authenticate']).toBe('Basic realm="GitHub Proxy Server"');
  });

  test('it should allow access to /status without authentication', async () => {
    const app = createTestApp({ ...params, statusMonitor: true });
    const response = await request(app).get('/status');
    expect(response.status).toBe(StatusCodes.OK);
    expect(response.body).toEqual({ status: 'ok' });

    await request(app).get('/status/').expect(StatusCodes.OK).expect({ status: 'ok' });
    await request(app).get('/status/unknown').expect(StatusCodes.NOT_FOUND);
    await request(app).get('/metrics').expect(StatusCodes.UNAUTHORIZED);
    await request(app).get('/metrics/stats').expect(StatusCodes.UNAUTHORIZED);
    await request(app).get('/metrics/metrics').expect(StatusCodes.UNAUTHORIZED);
    await request(app).get('/metrics/stats').auth('testuser', 'testpass').expect(StatusCodes.OK);
    await request(app).get('/metrics/metrics').auth('testuser', 'testpass').expect(StatusCodes.OK);
    await request(app)
      .get('/metrics/')
      .auth('testuser', 'testpass')
      .expect(StatusCodes.OK)
      .expect('Content-Type', /text\/html/);
    await request(app)
      .get('/metrics/favicon.png')
      .auth('testuser', 'testpass')
      .expect(StatusCodes.OK)
      .expect('Content-Type', 'image/png');
    await request(app).get('/status-other').expect(StatusCodes.UNAUTHORIZED);
    await request(app).get('/status-metrics').expect(StatusCodes.UNAUTHORIZED);
  });

  test('it should keep disabled metrics unavailable while protecting the health namespace', async () => {
    const app = createTestApp({ ...params, statusMonitor: false });

    await request(app).get('/status').expect(StatusCodes.OK);
    await request(app).get('/status/unknown').expect(StatusCodes.NOT_FOUND);
    await request(app).get('/metrics').expect(StatusCodes.UNAUTHORIZED);
    await request(app).get('/metrics').auth('testuser', 'testpass').expect(StatusCodes.NOT_FOUND);
  });

  test('it should work with POST /graphql when authenticated', async () => {
    const app = createTestApp(params);
    await request(app).post('/graphql').auth('testuser', 'testpass').expect(StatusCodes.OK);
  });

  test('it should not require auth when auth option is not provided', async () => {
    const app = createTestApp({ ...params, auth: undefined });
    await request(app).get('/').expect(StatusCodes.OK);
  });
});