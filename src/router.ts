/* Author: Hudson S. Borges */
import EventEmitter from 'node:events';

import type { Request, Response } from 'express';
import {
  type FieldNode,
  type FragmentDefinitionNode,
  Kind,
  type OperationDefinitionNode,
  OperationTypeNode,
  parse,
  type SelectionSetNode
} from 'graphql';
import { StatusCodes } from 'http-status-codes';
import PQueue from 'p-queue';
import { Agent, type Dispatcher } from 'undici';

import {
  buildUpstreamUrl,
  PayloadTooLargeError,
  ProxyClient,
  type ProxyHeaderValue,
  readRequestBody
} from './proxy-client.js';

export type ProxyRouterOpts = {
  requestTimeout: number;
  minRemaining: number;
  maxRequestBodyBytes?: number;
  maxQueueDepthPerWorker?: number;
  queueWaitTimeout?: number;
  requestLifetimeTimeout?: number;
  overrideAuthorization?: boolean;
  timeBudgetMultiplier?: number;
  /** Fraction of every GitHub secondary rate limit the proxy may use (default 0.9) */
  secondaryLimitFactor?: number;
  externalBaseUrl?: string;
  /** Forward GraphQL mutations (rejected with 405 by default) */
  allowGraphQLMutations?: boolean;
  dispatcher?: Dispatcher;
  /** Random source in [0, 1) for token selection (default Math.random), injectable for tests */
  random?: () => number;
};

type ExtendedRequest = Request & {
  startedAt?: Date;
  abortController?: AbortController;
  proxyContext?: RequestContext;
};

type APIResources = 'core' | 'search' | 'code_search' | 'graphql';

type RateLimit = {
  remaining: number;
  reset: number;
};

type RateLimitResources = Record<APIResources, RateLimit>;

type GitHubAccount = { id: number; login: string };

/** In-flight state of one retried GitHub lookup (rate limits or account) of a token. */
type RefreshSlot = {
  refreshController?: AbortController;
  refreshTimeout?: NodeJS.Timeout;
  retryTimer?: NodeJS.Timeout;
  retryWaitResolve?: () => void;
};

/** Charges (CPU milliseconds, secondary-limit points or writes) inside a sliding window. */
type UsageWindow = { entries: Array<[at: number, amount: number]>; total: number; span: number };

/** State shared by the four resource workers of one token (secondary limits are per user). */
type TokenState = {
  blockedUntil: number;
  backoffHits: number;
  disabled: boolean;
  /** Consecutive 401 answers (requests and probes); reset by a successful proxied request */
  unauthorizedHits: number;
  cpu: UsageWindow;
  graphqlCpu: UsageWindow;
  restPoints: UsageWindow;
  graphqlPoints: UsageWindow;
  /** Content-creating requests (REST writes and GraphQL mutations) in the last minute and hour */
  contentMinute: UsageWindow;
  contentHour: UsageWindow;
  /** Answered requests of the last minute by outcome, for the status snapshot */
  outcomes: Record<RequestOutcome, UsageWindow>;
  /** A GraphQL mutation of this token is in flight (mutations run one at a time per token) */
  mutationActive: boolean;
  /** Earliest time the token may start its next GraphQL mutation */
  mutationReadyAt: number;
  /** GitHub clock minus the local clock in ms, from the last `Date` response header */
  clockOffset: number;
  workers: Partial<Record<APIResources, ProxyWorker>>;
};

const REFRESH_MAX_ATTEMPTS = 3;
const REFRESH_BACKOFF_BASE_MS = 250;
const REFRESH_BACKOFF_MAX_MS = 2000;
const GITHUB_API_ORIGIN = 'https://api.github.com';
const REQUEST_BODY_DEFAULT = 1024 * 1024;
const QUEUE_DEPTH_DEFAULT = 50;
const QUEUE_WAIT_DEFAULT = 30000;
const REQUEST_LIFETIME_DEFAULT = 120000;
const SECONDARY_BACKOFF_BASE_MS = 60000;
const SECONDARY_BACKOFF_MAX_MS = 15 * 60000;
/** Consecutive 401s that drop a token (about 1 hour of 15-minute refreshes). */
const UNAUTHORIZED_REMOVAL_HITS = 4;
/** Upstream attempts of a request answered with a rate-limit error before it is forwarded. */
const RATE_LIMIT_MAX_ATTEMPTS = 3;
const DIAGNOSTIC_BODY_CHARS = 500;
const DIAGNOSTIC_HEADERS = [
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-used',
  'x-ratelimit-reset',
  'x-ratelimit-resource',
  'retry-after',
  'x-github-request-id'
];
const BUDGET_WINDOW_MS = 60000;
/** GitHub asks for at least one second between mutative requests of a user. */
const MUTATION_INTERVAL_MS = 1000;
const AUTHENTICATED_USER_MESSAGE =
  'Authenticated-user endpoints are not available through the proxy';
const CPU_BUDGET_MS = 90000;
const GRAPHQL_CPU_BUDGET_MS = 60000;
const REST_POINTS_PER_MINUTE = 900;
const GRAPHQL_POINTS_PER_MINUTE = 2000;
const MUTATION_POINTS = 5;
const MAX_CONCURRENT_REQUESTS = 100;
const CONTENT_PER_MINUTE = 80;
const CONTENT_PER_HOUR = 500;
const SECONDARY_LIMIT_FACTOR_DEFAULT = 0.9;
const PROBE_COOLDOWN_MS = 1000;
const PROBE_COOLDOWN_MAX_MS = 60000;
const GRAPHQL_COST_MESSAGE = 'GraphQL query cost exceeds the available rate-limit budget';

function createUsageWindow(span = BUDGET_WINDOW_MS): UsageWindow {
  return { entries: [], total: 0, span };
}

/** Drop charges older than the window and return what is still counted. */
function windowUsage(window: UsageWindow, now: number): number {
  let first = window.entries[0];
  while (first && first[0] <= now - window.span) {
    window.total -= first[1];
    window.entries.shift();
    first = window.entries[0];
  }
  return window.total;
}

function chargeWindow(window: UsageWindow, amount: number, now: number): void {
  // Prune here too: windows nobody reads (e.g. request outcomes without a view) stay bounded.
  windowUsage(window, now);
  window.entries.push([now, amount]);
  window.total += amount;
}

/**
 * Earliest time at which `needed` more units fit under `limit`.
 * @returns `now` if they already fit, Infinity if expiring charges can never make room
 */
function windowFreeAt(window: UsageWindow, limit: number, needed: number, now: number): number {
  let total = windowUsage(window, now);
  if (total + needed <= limit) return now;
  for (const [at, amount] of window.entries) {
    total -= amount;
    if (total + needed <= limit) return at + window.span;
  }
  return Number.POSITIVE_INFINITY;
}

/**
 * Whether a GraphQL request body selects a mutation. Ambiguous payloads (batched arrays, several
 * operations without operationName, unknown operationName) count as mutations; unparsable
 * documents do not, since GitHub rejects them without executing anything.
 * @param body - Buffered request body
 */
export function isGraphQLMutation(body: Buffer | undefined): boolean {
  return inspectGraphQL(body).mutation;
}

/**
 * Parse a GraphQL request body once and report whether its selected operation is a mutation
 * (see isGraphQLMutation) and whether it selects `viewer` at any depth, through fragments and
 * aliases. Ambiguous payloads count as selecting `viewer` when any of their operations does
 * (batched arrays always do); unparsable documents do not. `cost` is an upper bound of the
 * primary rate-limit points using GitHub's formula: every connection (`first`/`last`) costs one
 * request per parent node, the sum is divided by 100 and rounded, with a minimum of 1. Variables
 * that are not numbers count as 100; ambiguous payloads take their most expensive operation.
 * @param body - Buffered request body
 */
export function inspectGraphQL(body: Buffer | undefined): {
  mutation: boolean;
  viewer: boolean;
  cost: number;
} {
  const none = { mutation: false, viewer: false, cost: 1 };
  if (!body?.length) return none;
  let payload: unknown;
  try {
    payload = JSON.parse(body.toString());
  } catch {
    return none;
  }
  if (Array.isArray(payload)) return { mutation: true, viewer: true, cost: 1 };
  if (!isRecord(payload) || typeof payload.query !== 'string') return none;

  let definitions: ReturnType<typeof parse>['definitions'];
  try {
    definitions = parse(payload.query).definitions;
  } catch {
    return none;
  }
  const operations: OperationDefinitionNode[] = [];
  const fragments = new Map<string, FragmentDefinitionNode>();
  for (const definition of definitions) {
    if (definition.kind === Kind.OPERATION_DEFINITION) operations.push(definition);
    if (definition.kind === Kind.FRAGMENT_DEFINITION) {
      fragments.set(definition.name.value, definition);
    }
  }
  const { operationName } = payload;
  const selected =
    typeof operationName === 'string' && operationName
      ? operations.find((operation) => operation.name?.value === operationName)
      : operations.length === 1
        ? operations[0]
        : undefined;

  const visited = new Set<string>();
  const selectsViewer = (selectionSet: SelectionSetNode | undefined): boolean =>
    !!selectionSet?.selections.some((selection) => {
      if (selection.kind === Kind.FIELD) {
        return selection.name.value === 'viewer' || selectsViewer(selection.selectionSet);
      }
      if (selection.kind === Kind.INLINE_FRAGMENT) return selectsViewer(selection.selectionSet);
      const name = selection.name.value;
      if (visited.has(name)) return false;
      visited.add(name);
      return selectsViewer(fragments.get(name)?.selectionSet);
    });
  const variables = isRecord(payload.variables) ? payload.variables : {};
  const pageSize = (field: FieldNode): number | undefined => {
    const argument = field.arguments?.find(({ name }) => ['first', 'last'].includes(name.value));
    if (!argument) return undefined;
    const { value } = argument;
    const size =
      value.kind === Kind.INT
        ? Number(value.value)
        : value.kind === Kind.VARIABLE
          ? variables[value.name.value]
          : undefined;
    return typeof size === 'number' && size >= 0 ? Math.min(size, 100) : 100;
  };
  // Pages of one selection under a single parent; each fragment is counted once (cycles as 0).
  const fragmentRequests = new Map<string, number>();
  const requests = (selectionSet: SelectionSetNode | undefined): number => {
    let total = 0;
    for (const selection of selectionSet?.selections ?? []) {
      if (selection.kind === Kind.FIELD) {
        const size = pageSize(selection);
        const nested = requests(selection.selectionSet);
        total += size === undefined ? nested : 1 + size * nested;
      } else if (selection.kind === Kind.INLINE_FRAGMENT) {
        total += requests(selection.selectionSet);
      } else {
        const name = selection.name.value;
        if (!fragmentRequests.has(name)) {
          fragmentRequests.set(name, 0);
          fragmentRequests.set(name, requests(fragments.get(name)?.selectionSet));
        }
        total += fragmentRequests.get(name) ?? 0;
      }
    }
    return total;
  };

  const candidates = selected ? [selected] : operations;
  return {
    mutation: selected ? selected.operation === OperationTypeNode.MUTATION : operations.length > 0,
    viewer: candidates.some((operation) => selectsViewer(operation.selectionSet)),
    cost: Math.max(
      1,
      ...candidates.map((operation) => Math.round(requests(operation.selectionSet) / 100))
    )
  };
}

/**
 * The path a request is sent to upstream (see buildUpstreamUrl), decoded and lowercased so policy
 * checks see what GitHub routes on: Express matches case-insensitively and GitHub decodes escapes.
 * @param url - Request URL relative to the proxy root
 * @returns undefined when the request target is not a valid upstream path
 */
export function upstreamPolicyPath(url: string | undefined): string | undefined {
  const upstream = buildUpstreamUrl(GITHUB_API_ORIGIN, url);
  if (!upstream) return undefined;
  try {
    return decodeURIComponent(upstream.pathname).toLowerCase();
  } catch {
    // Malformed escapes are matched as written; GitHub rejects them anyway.
    return upstream.pathname.toLowerCase();
  }
}

/**
 * Whether a normalised upstream path is an authenticated-user REST endpoint (`/user`, `/user/...`).
 * `/user/{account_id}` is the public user lookup by numeric ID, so it is not one.
 * @param path - Path returned by upstreamPolicyPath
 */
export function isAuthenticatedUserPath(path: string): boolean {
  return path === '/user' || (path.startsWith('/user/') && !/^\/user\/\d+$/.test(path));
}

/** Whether a queued request is a GraphQL mutation (classified by the router before queueing). */
function isQueuedMutation(req: Request | undefined): boolean {
  return !!(req as ExtendedRequest | undefined)?.proxyContext?.isMutation;
}

/**
 * Whether a request counts against the content-creation limits. GitHub does not define which
 * requests create content, so every write (5 points: REST non-GET or GraphQL mutation) counts.
 */
function createsContent(points: number): boolean {
  return points === MUTATION_POINTS;
}

/** Secondary-limit points of a request, from its method or its buffered GraphQL body. */
function requestPoints(req: Request | undefined, resource: APIResources): number {
  if (!req) return 1;
  if (resource === 'graphql') {
    const context = (req as ExtendedRequest).proxyContext;
    if (!context) return 1;
    context.isMutation ??= isGraphQLMutation(context.body);
    return context.isMutation ? MUTATION_POINTS : 1;
  }
  return ['GET', 'HEAD', 'OPTIONS'].includes(req.method) ? 1 : MUTATION_POINTS;
}

type RequestContextState = 'queued' | 'active' | 'settled';

type RequestContext = {
  req: ExtendedRequest;
  res: Response;
  controller: AbortController;
  acceptedAt: number;
  enqueuedAt: number;
  queueDeadline: number;
  lifetimeDeadline: number;
  state: RequestContextState;
  queueTimer?: NodeJS.Timeout;
  lifetimeTimer?: NodeJS.Timeout;
  worker?: ProxyWorker;
  timeoutReason?: 'queue' | 'lifetime';
  /** Request body buffered by the router before queueing (undefined for GET/HEAD) */
  body?: Buffer;
  /** Cached isGraphQLMutation(body), parsed once per request */
  isMutation?: boolean;
  /** Cached inspectGraphQL(body).viewer, parsed together with isMutation */
  selectsViewer?: boolean;
  /** Cached inspectGraphQL(body).cost, the GraphQL points reserved while the request is in flight */
  cost?: number;
  /** Rate-limited 403/429 answers received so far; bounds the retries on other tokens */
  rateLimitAttempts?: number;
  onDisconnect: () => void;
};

type DispatchState = {
  notificationQueued: boolean;
  resetTimer?: NodeJS.Timeout;
};

function headerString(value: ProxyHeaderValue | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(', ') : value;
}

/**
 * Whether GitHub refused the request because of a (primary or secondary) rate limit. GitHub's
 * headers can disagree with what it enforces, so a 403 is also judged by its message.
 * @param status - Upstream HTTP status
 * @param headers - Upstream response headers
 * @param body - Decoded (possibly truncated) response body
 */
function isRateLimitError(
  status: number,
  headers: Record<string, ProxyHeaderValue>,
  body: string | undefined
): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  return (
    !!headerString(headers['retry-after'])?.trim() ||
    headerString(headers['x-ratelimit-remaining']) === '0' ||
    /rate limit/i.test(body ?? '')
  );
}

function rebaseGitHubUrl(url: URL, externalBaseUrl: string): string {
  const external = new URL(externalBaseUrl);
  const basePath = external.pathname === '/' ? '' : external.pathname.replace(/\/$/, '');
  const rebased = new URL(external.origin);
  rebased.pathname = `${basePath}${url.pathname}`;
  rebased.search = url.search;
  rebased.hash = url.hash;
  return rebased.toString();
}

function rewriteLocation(value: ProxyHeaderValue, externalBaseUrl: string): ProxyHeaderValue {
  const rewrite = (header: string): string => {
    try {
      const url = new URL(header);
      return url.origin === GITHUB_API_ORIGIN ? rebaseGitHubUrl(url, externalBaseUrl) : header;
    } catch {
      return header;
    }
  };
  return Array.isArray(value) ? value.map(rewrite) : rewrite(value);
}

function rewriteLink(value: ProxyHeaderValue, externalBaseUrl: string): ProxyHeaderValue {
  const rewrite = (header: string): string =>
    header.replace(/<([^>]*)>/g, (reference, target: string) => {
      try {
        const url = new URL(target);
        return url.origin === GITHUB_API_ORIGIN
          ? `<${rebaseGitHubUrl(url, externalBaseUrl)}>`
          : reference;
      } catch {
        return reference;
      }
    });
  return Array.isArray(value) ? value.map(rewrite) : rewrite(value);
}

class RefreshFailure extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parseRateLimitResources(value: unknown): RateLimitResources {
  if (!isRecord(value)) throw new RefreshFailure('invalid resource shape');

  const resources = {} as RateLimitResources;
  for (const resource of ['core', 'search', 'code_search', 'graphql'] as APIResources[]) {
    const data = value[resource];
    if (
      !isRecord(data) ||
      typeof data.remaining !== 'number' ||
      !Number.isSafeInteger(data.remaining) ||
      data.remaining < 0 ||
      typeof data.reset !== 'number' ||
      !Number.isSafeInteger(data.reset) ||
      data.reset < 0
    ) {
      throw new RefreshFailure('invalid resource shape');
    }
    resources[resource] = { remaining: data.remaining, reset: data.reset };
  }

  return resources;
}

function parseGitHubAccount(value: unknown): GitHubAccount {
  if (!isRecord(value) || !Number.isSafeInteger(value.id) || typeof value.login !== 'string') {
    throw new RefreshFailure('invalid account shape');
  }
  return { id: value.id as number, login: value.login };
}

export const NUMERIC_CONFIGURATION_LIMITS = {
  port: { min: 0, max: 65535 },
  requestTimeout: { min: 1, max: 120000 },
  minRemaining: { min: 0, max: 5000 },
  timeBudgetMultiplier: { min: 1, max: 10 },
  secondaryLimitFactor: { min: 0.1, max: 1 },
  maxRequestBodyBytes: { min: REQUEST_BODY_DEFAULT, max: REQUEST_BODY_DEFAULT * 16 },
  maxQueueDepthPerWorker: { min: 1, max: 1000 },
  queueWaitTimeout: { min: 1, max: 120000 },
  requestLifetimeTimeout: { min: 1, max: 600000 }
} as const;

function parseNumericConfiguration(
  value: unknown,
  name: keyof typeof NUMERIC_CONFIGURATION_LIMITS,
  integer: boolean
): number {
  const limits = NUMERIC_CONFIGURATION_LIMITS[name];
  const pattern = integer ? /^\+?\d+$/ : /^\+?(?:\d+(?:\.\d+)?|\.\d+)$/;
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && pattern.test(value)
        ? Number(value)
        : Number.NaN;
  const isValid =
    Number.isFinite(number) &&
    Math.abs(number) <= Number.MAX_SAFE_INTEGER &&
    (!integer || Number.isInteger(number)) &&
    number >= limits.min &&
    number <= limits.max;

  if (!isValid) {
    const kind = integer ? 'a safe integer' : 'a finite safe number';
    throw new Error(`Invalid ${name}: expected ${kind} between ${limits.min} and ${limits.max}.`);
  }

  return number;
}

export function parsePort(value: unknown): number {
  return parseNumericConfiguration(value, 'port', true);
}

export function parseRequestTimeout(value: unknown): number {
  return parseNumericConfiguration(value, 'requestTimeout', true);
}

export function parseMinRemaining(value: unknown): number {
  return parseNumericConfiguration(value, 'minRemaining', true);
}

export function parseTimeBudgetMultiplier(value: unknown): number {
  return parseNumericConfiguration(value, 'timeBudgetMultiplier', false);
}

export function parseSecondaryLimitFactor(value: unknown): number {
  return parseNumericConfiguration(value, 'secondaryLimitFactor', false);
}

export function parseMaxRequestBodyBytes(value: unknown): number {
  return parseNumericConfiguration(value, 'maxRequestBodyBytes', true);
}

export function parseMaxQueueDepthPerWorker(value: unknown): number {
  return parseNumericConfiguration(value, 'maxQueueDepthPerWorker', true);
}

export const parseMaxQueueDepth = parseMaxQueueDepthPerWorker;

export function parseQueueWaitTimeout(value: unknown): number {
  return parseNumericConfiguration(value, 'queueWaitTimeout', true);
}

export function parseRequestLifetimeTimeout(value: unknown): number {
  return parseNumericConfiguration(value, 'requestLifetimeTimeout', true);
}

export function parseExternalBaseUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string')
    throw new Error('Invalid externalBaseUrl: expected an absolute HTTP(S) URL.');

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid externalBaseUrl: expected an absolute HTTP(S) URL.');
  }

  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Invalid externalBaseUrl: expected an absolute HTTP(S) URL.');
  }

  return url.toString().replace(/\/$/, '');
}

export function validateProxyRouterOptions(options: ProxyRouterOpts): ProxyRouterOpts {
  const requestTimeout = parseRequestTimeout(options.requestTimeout);
  const minRemaining = parseMinRemaining(options.minRemaining);
  const timeBudgetMultiplier =
    options.timeBudgetMultiplier === undefined
      ? undefined
      : parseTimeBudgetMultiplier(options.timeBudgetMultiplier);
  const secondaryLimitFactor = parseSecondaryLimitFactor(
    options.secondaryLimitFactor ?? SECONDARY_LIMIT_FACTOR_DEFAULT
  );
  const externalBaseUrl = parseExternalBaseUrl(options.externalBaseUrl);
  const maxRequestBodyBytes = parseMaxRequestBodyBytes(
    options.maxRequestBodyBytes ?? REQUEST_BODY_DEFAULT
  );
  const maxQueueDepthPerWorker = parseMaxQueueDepthPerWorker(
    options.maxQueueDepthPerWorker ?? QUEUE_DEPTH_DEFAULT
  );
  const queueWaitTimeout = parseQueueWaitTimeout(options.queueWaitTimeout ?? QUEUE_WAIT_DEFAULT);
  const requestLifetimeTimeout = parseRequestLifetimeTimeout(
    options.requestLifetimeTimeout ?? REQUEST_LIFETIME_DEFAULT
  );

  return {
    ...options,
    requestTimeout,
    minRemaining,
    maxRequestBodyBytes,
    maxQueueDepthPerWorker,
    queueWaitTimeout,
    requestLifetimeTimeout,
    timeBudgetMultiplier,
    secondaryLimitFactor,
    externalBaseUrl
  };
}

const GITHUB_TOKEN_PATTERNS = [
  /^[A-Za-z0-9]{40}$/,
  /^gh[opusr]_[A-Za-z0-9]{36}$/,
  /^github_pat_[A-Za-z0-9_]{82}$/
];

export function validateGitHubToken(token: unknown): asserts token is string {
  if (typeof token !== 'string' || !GITHUB_TOKEN_PATTERNS.some((pattern) => pattern.test(token))) {
    throw new Error('Invalid access token detected (unsupported GitHub credential format).');
  }
}

type ScheduledRequest = Omit<QueuedRequest, 'req'> & {
  req: ExtendedRequest;
  context: RequestContext;
  settle: () => void;
};

function disposalError(errors: unknown[], message: string): Error | undefined {
  if (!errors.length) return undefined;
  if (errors.length === 1) {
    return errors[0] instanceof Error ? errors[0] : new Error(String(errors[0]));
  }
  return new AggregateError(errors, message);
}

function terminateResponse(res: Response): void {
  if (!res.writableEnded && !res.destroyed) res.destroy();
}

function requestDisconnected(req: ExtendedRequest): boolean {
  // Node auto-destroys a request once its body was fully read (the router buffers it first).
  return Boolean((req.destroyed && !req.complete) || req.aborted || req.socket?.destroyed);
}

function responseUnavailable(res: Response): boolean {
  return Boolean(res.headersSent || res.writableEnded || res.destroyed);
}

function terminatePartialResponse(req: ExtendedRequest, res: Response): void {
  if (requestDisconnected(req) || res.writableEnded || res.destroyed || !res.headersSent) return;
  res.destroy();
}

function sendJsonResponse(
  req: ExtendedRequest,
  res: Response,
  status: number,
  body: Record<string, string>
): void {
  if (requestDisconnected(req) || responseUnavailable(res)) return;
  res.status(status).json(body);
}

function disposeUnreadRequest(req: ExtendedRequest): void {
  if (requestDisconnected(req) || req.readableEnded || req.complete) return;
  if (typeof req.resume === 'function') {
    req.resume();
  } else if (typeof req.destroy === 'function') {
    req.destroy();
  }
}

function rejectRequest(
  req: ExtendedRequest,
  res: Response,
  status: number,
  body: Record<string, string>,
  retryAfter?: string
): void {
  if (!requestDisconnected(req) && !res.writableEnded && !res.destroyed) {
    if (res.headersSent) {
      terminatePartialResponse(req, res);
    } else {
      if (retryAfter !== undefined) res.setHeader('Retry-After', retryAfter);
      sendJsonResponse(req, res, status, body);
    }
  }
  disposeUnreadRequest(req);
}

function createRequestContext(
  req: ExtendedRequest,
  res: Response,
  onDisconnect?: (context: RequestContext) => void
): RequestContext {
  const controller = new AbortController();
  let context!: RequestContext;
  const disconnect = (): void => {
    if (context.state === 'settled') return;
    controller.abort();
    onDisconnect?.(context);
  };

  context = {
    req,
    res,
    controller,
    acceptedAt: Date.now(),
    enqueuedAt: Date.now(),
    queueDeadline: 0,
    lifetimeDeadline: 0,
    state: 'queued',
    onDisconnect: disconnect
  };

  req.once?.('aborted', disconnect);
  req.once?.('error', disconnect);
  req.socket?.once?.('close', disconnect);
  res.once?.('close', disconnect);
  req.proxyContext = context;
  return context;
}

function cleanupRequestContext(context: RequestContext): void {
  if (context.queueTimer) clearTimeout(context.queueTimer);
  if (context.lifetimeTimer) clearTimeout(context.lifetimeTimer);
  context.queueTimer = undefined;
  context.lifetimeTimer = undefined;
  context.req.removeListener?.('aborted', context.onDisconnect);
  context.req.removeListener?.('error', context.onDisconnect);
  context.req.socket?.removeListener?.('close', context.onDisconnect);
  context.res.removeListener?.('close', context.onDisconnect);
  if (context.req.proxyContext === context) delete context.req.proxyContext;
  context.worker = undefined;
  context.state = 'settled';
}

export interface WorkerLogger {
  resource: APIResources;
  token: string;
  running: number;
  remaining: number;
  reset: number;
  timeBudget?: number;
  status?: number | string;
  duration: number;
}

/** Outcome of an answered request: 2xx/3xx, other 4xx, 403/429, 5xx or no response. */
export type RequestOutcome = 'ok' | 'clientError' | 'limited' | 'failed';

/** Why a token is (not) working, from most to least severe. */
export type TokenCondition =
  | 'disabled'
  | 'paused'
  | 'reserve'
  | 'cpu'
  | 'points'
  | 'busy'
  | 'ok'
  | 'idle';

export type TokenStatus = {
  /** Last 4 characters of the token */
  token: string;
  login?: string;
  state: TokenCondition;
  /** Local time (ms) at which a paused or reserve-bound token resumes */
  until?: number;
  /** Requests in flight or reserved across every resource of the token */
  inFlight: number;
  /** Answered requests of the last minute */
  requests: Record<RequestOutcome, number>;
  core: { remaining: number; reset: number };
  graphql: { remaining: number; reset: number };
  /** Upstream time of the last minute against the CPU budget, in ms */
  cpu: { used: number; limit: number };
  /** REST points of the last minute against the limit */
  points: { used: number; limit: number };
};

export type RouterStatus = {
  queues: Record<APIResources, number>;
  tokens: TokenStatus[];
};

function outcomeOf(status: number | string): RequestOutcome {
  if (typeof status !== 'number' || status >= 500) return 'failed';
  if (status === 403 || status === 429) return 'limited';
  return status >= 400 ? 'clientError' : 'ok';
}

export interface QueuedRequest {
  req: Request;
  res: Response;
}

export interface RequestQueue {
  readonly items: QueuedRequest[];
  enqueue(req: Request, res: Response, atHead?: boolean): void;
  dequeue(): QueuedRequest | undefined;
  peek(): QueuedRequest | undefined;
  remove(req: Request, res: Response): boolean;
  get size(): number;
}

class ProxyWorker extends EventEmitter {
  readonly queue: PQueue;

  readonly proxy: ProxyClient;
  readonly token: string;
  readonly schedule;

  private readonly opts: ProxyRouterOpts;
  private readonly scheduledRequests = new Set<ScheduledRequest>();
  private readonly ownedContexts = new Set<RequestContext>();
  private router?: ProxyRouter;
  private reservations = 0;
  /** Quota points held by requests sent upstream whose response has not arrived yet */
  private reserved = 0;
  /**
   * Lowest x-ratelimit-remaining seen per reset that has not passed: under load GitHub reports
   * two counters for one account, and /rate_limit reports the reset 1 s later (see #57)
   */
  private readonly windows = new Map<number, number>();
  /** Earliest time of the next probe, after probes that did not see a newer window */
  private nextProbeAt = 0;
  private probeMisses = 0;
  private readonly activeRequests = new Set<ExtendedRequest>();
  private destroyed = false;
  private destroyPromise?: Promise<void>;

  private emitError(error: unknown, token?: string): void {
    if (!this.listenerCount('error')) return;
    try {
      this.emit('error', error, token);
    } catch {
      // Error listeners must not turn refresh failures into unhandled rejections.
    }
  }

  readonly defaults: {
    resource: APIResources;
    limit: number;
    reset: number;
  };

  readonly tokenState: TokenState;
  readonly minRemaining: number;

  remaining = 0;
  reset: number = Date.now() / 1000 + 1;

  constructor(
    token: string,
    opts: ProxyRouterOpts & { resource: APIResources; tokenState: TokenState }
  ) {
    super({});

    this.token = token;
    this.opts = opts;
    this.tokenState = opts.tokenState;

    switch (opts.resource) {
      case 'code_search':
        this.defaults = { resource: opts.resource, limit: 10, reset: 1000 * 60 };
        break;
      case 'search':
        this.defaults = { resource: opts.resource, limit: 30, reset: 1000 * 60 };
        break;
      default:
        this.defaults = {
          resource: opts.resource,
          limit: 5000,
          reset: 1000 * 60 * 60
        };
    }

    // Per-minute buckets (search, code_search) are smaller than the default reserve.
    this.minRemaining =
      this.defaults.limit < 5000
        ? Math.min(opts.minRemaining, Math.floor(this.defaults.limit * 0.1))
        : opts.minRemaining;

    this.proxy = new ProxyClient({
      target: 'https://api.github.com',
      timeout: opts.requestTimeout,
      maxRequestBodyBytes: opts.maxRequestBodyBytes,
      dispatcher: opts.dispatcher
    });

    let maxConcurrent = 1;
    if (['graphql', 'core'].includes(opts.resource)) maxConcurrent = 10;

    this.queue = new PQueue({ concurrency: maxConcurrent });
    // 'next' fires once pending drops; token-wide in-flight work gates every sibling worker.
    this.queue.addEventListener('next', () => {
      if (!this.destroyed) this.notifyTokenWorkers();
    });

    this.schedule = async (req: ExtendedRequest, res: Response): Promise<void> => {
      if (this.destroyed) {
        terminateResponse(res);
        return;
      }

      const context = req.proxyContext ?? createRequestContext(req, res);
      if (context.state === 'settled') return;
      context.state = 'active';
      context.worker = this;
      this.ownedContexts.add(context);
      if (context.queueTimer) clearTimeout(context.queueTimer);
      context.queueTimer = undefined;

      let settleTask!: () => void;
      const completion = new Promise<void>((resolve) => {
        settleTask = resolve;
      });
      const scheduledRequest = { req, res, context, settle: settleTask };
      this.scheduledRequests.add(scheduledRequest);
      const abortController = context.controller;
      let activeAbortController: AbortController | undefined = abortController;
      // Claimed before queue.add so the dispatcher sees it; released once the task settles.
      const holdsMutation = this.defaults.resource === 'graphql' && !!context.isMutation;
      if (holdsMutation) this.tokenState.mutationActive = true;
      let sentUpstream = false;
      // The outcome counts once: a body that fails after its status was logged is not a failure.
      let outcomeCounted = false;
      let retryRequested = false;
      let mutationReleased = !holdsMutation;
      const releaseMutation = (): void => {
        if (mutationReleased) return;
        mutationReleased = true;
        this.tokenState.mutationActive = false;
        // Only a mutation that reached GitHub imposes the cooldown on the next one.
        if (sentUpstream) this.tokenState.mutationReadyAt = Date.now() + MUTATION_INTERVAL_MS;
        if (!this.destroyed) this.router?.notifyWorkerAvailability(this);
      };

      try {
        void this.queue
          .add(async () => {
            try {
              if (
                this.destroyed ||
                requestDisconnected(req) ||
                res.writableEnded ||
                res.destroyed ||
                abortController.signal.aborted
              ) {
                if (context.timeoutReason === 'lifetime') {
                  sendJsonResponse(req, res, StatusCodes.GATEWAY_TIMEOUT, {
                    message: 'Request lifetime exceeded'
                  });
                }
                this.log();
                return;
              }

              if (context.state !== 'active') return;

              const now = Date.now();
              const points = requestPoints(req, this.defaults.resource);
              const noTimeBudget =
                this.budgetReadyAt(
                  points,
                  this.inFlightMs(Object.values(this.tokenState.workers), false, now),
                  this.inFlightMs([this], false, now),
                  now
                ) > now;
              const hasAuthorization = opts.overrideAuthorization
                ? false
                : !!req.headers.authorization;
              const quotaCost = this.costOf(req);

              if (
                noTimeBudget ||
                !this.hasQuota(quotaCost, this.activeRequests.size) ||
                this.isUnavailable
              ) {
                this.emit('retry', req, res);
                return;
              }

              // Caller-supplied tokens spend their own quota, not the pool token's.
              const cost = hasAuthorization ? 0 : quotaCost;
              const probeReset =
                this.remaining - quotaCost < this.minRemaining ? this.reset : undefined;
              req.startedAt = new Date();
              this.remaining -= cost;
              this.reserved += cost;
              let costReleased = false;
              const releaseCost = (): void => {
                if (costReleased) return;
                costReleased = true;
                this.reserved -= cost;
              };
              // Caller-supplied tokens are not ours: their usage is not charged to the pool token.
              if (!hasAuthorization) {
                chargeWindow(this.pointsWindow, points, now);
                if (createsContent(points)) {
                  chargeWindow(this.tokenState.contentMinute, 1, now);
                  chargeWindow(this.tokenState.contentHour, 1, now);
                }
              }
              this.activeRequests.add(req);
              let cpuCharged = hasAuthorization;

              req.abortController = abortController;
              const abortRequest = (): void => abortController.abort();
              const abortResponse = (): void => {
                if (!res.writableEnded) abortController.abort();
              };
              req.once?.('aborted', abortRequest);
              req.once?.('error', abortRequest);
              req.socket?.once?.('close', abortRequest);
              res.once?.('close', abortResponse);

              try {
                sentUpstream = true;
                let proxied: Promise<void> | undefined;
                proxied = this.proxy.proxy(req, res, {
                  abortController,
                  body: context.body,
                  inspectErrorBodies: !hasAuthorization,
                  modifyHeaders: (headers) => {
                    if (!hasAuthorization) headers.authorization = `token ${token}`;
                    return headers;
                  },
                  onResponse: async (data) => {
                    releaseCost();
                    if (this.destroyed) return;

                    const date = Date.parse(headerString(data.headers.date) ?? '');
                    if (Number.isFinite(date)) this.tokenState.clockOffset = date - Date.now();

                    if (opts.externalBaseUrl) {
                      const link = data.headers.link;
                      if (link !== undefined)
                        data.headers.link = rewriteLink(link, opts.externalBaseUrl);
                      const location = data.headers.location;
                      if (location !== undefined) {
                        data.headers.location = rewriteLocation(location, opts.externalBaseUrl);
                      }
                    }

                    // Only update rate limits if we injected the token
                    if (!hasAuthorization) {
                      const status = data.status.toString();
                      const rateLimitRemaining = headerString(
                        data.headers['x-ratelimit-remaining']
                      );
                      const rateLimitReset = headerString(data.headers['x-ratelimit-reset']);
                      const rateLimitLimit = headerString(data.headers['x-ratelimit-limit']);
                      const rateLimitResource = headerString(data.headers['x-ratelimit-resource']);
                      // Unknown buckets must not touch any worker; hasOwn guards prototype keys.
                      const target =
                        rateLimitResource === undefined
                          ? this
                          : Object.hasOwn(this.tokenState.workers, rateLimitResource)
                            ? this.tokenState.workers[rateLimitResource as APIResources]
                            : undefined;

                      this.updateTokenState(
                        data.status,
                        data.headers,
                        rateLimitRemaining,
                        data.body,
                        proxied
                      );

                      if (rateLimitRemaining && target) {
                        target.updateLimits({
                          status,
                          'x-ratelimit-remaining': rateLimitRemaining,
                          'x-ratelimit-reset': rateLimitReset || '',
                          'x-ratelimit-limit': rateLimitLimit || ''
                        });
                      }

                      cpuCharged = true;
                      this.chargeCpu(req.startedAt);
                      this.router?.notifyWorkerAvailability(this);

                      this.log(data.status, req.startedAt);
                      outcomeCounted = true;

                      if (data.status === 403 || data.status === 429) {
                        this.warnErrorResponse(req, data.status, data.headers, data.body);
                        if (isRateLimitError(data.status, data.headers, data.body)) {
                          context.rateLimitAttempts = (context.rateLimitAttempts ?? 0) + 1;
                          if (context.rateLimitAttempts < RATE_LIMIT_MAX_ATTEMPTS) {
                            retryRequested = true;
                            return 'discard';
                          }
                        }
                      }

                      // Remove rate limit and scope headers
                      for (const key of Object.keys(data.headers)) {
                        if (/(ratelimit|scope)/i.test(key)) {
                          delete data.headers[key];
                        }
                      }

                      const exposeHeaders = headerString(
                        data.headers['access-control-expose-headers']
                      );
                      if (exposeHeaders) {
                        const filtered = exposeHeaders
                          .split(', ')
                          .filter((header) => !/(ratelimit|scope)/i.test(header))
                          .join(', ');
                        if (filtered) {
                          data.headers['access-control-expose-headers'] = filtered;
                        } else {
                          delete data.headers['access-control-expose-headers'];
                        }
                      }
                    }
                  }
                });
                await proxied;
              } finally {
                releaseCost();
                if (probeReset !== undefined) this.settleProbe(probeReset);
                this.activeRequests.delete(req);
                // Timeouts and aborts before headers never reach onResponse but still cost CPU.
                if (!cpuCharged) this.chargeCpu(req.startedAt);
                req.removeListener?.('aborted', abortRequest);
                req.removeListener?.('error', abortRequest);
                req.socket?.removeListener?.('close', abortRequest);
                res.removeListener?.('close', abortResponse);
                if (req.abortController === abortController) delete req.abortController;
              }
              // Emitted after the cleanup above so the next attempt starts from a released state.
              if (retryRequested) this.emit('retry', req, res);
            } catch (error) {
              activeAbortController?.abort();
              const err = error as Error & { code?: string };
              const errorCode = err.code || err.message;
              this.log(
                errorCode === 'ETIMEDOUT' ? 'ETIMEDOUT' : ProxyRouterResponse.PROXY_ERROR,
                req.startedAt,
                outcomeCounted ? null : 'failed'
              );

              if (!this.destroyed) {
                if (error instanceof PayloadTooLargeError) {
                  rejectRequest(req, res, 413, {
                    message: 'Request body too large'
                  });
                } else if (context.timeoutReason === 'lifetime') {
                  rejectRequest(req, res, StatusCodes.GATEWAY_TIMEOUT, {
                    message: 'Request lifetime exceeded'
                  });
                } else if (!requestDisconnected(req) && !responseUnavailable(res)) {
                  res.status(StatusCodes.BAD_GATEWAY).send();
                } else {
                  terminatePartialResponse(req, res);
                }
              }
            } finally {
              releaseMutation();
              activeAbortController = undefined;
              this.scheduledRequests.delete(scheduledRequest);
              if (context.state === 'active') {
                this.router?.completeWork(context);
                if (!this.router) cleanupRequestContext(context);
              }
              this.ownedContexts.delete(context);
              settleTask();
            }
          })
          .catch(() => {
            releaseMutation();
            this.scheduledRequests.delete(scheduledRequest);
            settleTask();
          });
        await completion;
      } catch {
        releaseMutation();
        this.scheduledRequests.delete(scheduledRequest);
        settleTask();
      }
    };
  }

  applyRateLimit(limit: RateLimit): void {
    if (this.destroyed) return;

    this.applyWindow(limit.remaining, limit.reset);
    this.log(undefined, new Date());
    this.router?.notifyWorkerAvailability(this);
  }

  /** True while the token is disabled or blocked by a secondary rate limit. */
  get isUnavailable(): boolean {
    return this.tokenState.disabled || this.tokenState.blockedUntil > Date.now();
  }

  /**
   * Disable the token for all resources (e.g. revoked OAuth authorization).
   * @param reason - Why the token was disabled, included in the warning
   */
  disableToken(reason: string): void {
    if (this.tokenState.disabled) return;
    this.tokenState.disabled = true;
    this.emit('warn', `Token ending ${this.token.slice(-4)} disabled: ${reason}`);
    this.notifyTokenWorkers();
  }

  /**
   * Disable the token after an HTTP 401 and count it; remove the token from the pool once
   * UNAUTHORIZED_REMOVAL_HITS 401s came in a row. A later successful probe re-enables it.
   * @param reason - Why the token was disabled, included in the warning
   * @param settled - Proxied request answered with the 401; removal waits until it settles
   */
  handleUnauthorized(reason: string, settled?: Promise<unknown>): void {
    this.tokenState.unauthorizedHits += 1;
    this.disableToken(reason);
    if (this.tokenState.unauthorizedHits < UNAUTHORIZED_REMOVAL_HITS) return;
    this.emit(
      'warn',
      `Token ending ${this.token.slice(-4)} removed after ${this.tokenState.unauthorizedHits} consecutive HTTP 401 responses`
    );
    const router = this.router;
    const remove = (): void => {
      void router?.removeToken(this.token).catch((error: unknown) => this.emitError(error));
    };
    if (settled) void settled.then(remove, remove);
    else remove();
  }

  /** Return a disabled token to the pool after its /rate_limit probe succeeded. */
  enableToken(): void {
    if (!this.tokenState.disabled) return;
    this.tokenState.disabled = false;
    this.emit('warn', `Token ending ${this.token.slice(-4)} re-enabled: /rate_limit succeeded`);
    this.notifyTokenWorkers();
  }

  private notifyTokenWorkers(): void {
    for (const worker of Object.values(this.tokenState.workers)) {
      this.router?.notifyWorkerAvailability(worker);
    }
  }

  /**
   * React to 401 and secondary rate limits (403/429) of a request made with the pool token.
   * @param status - Upstream HTTP status
   * @param headers - Upstream response headers
   * @param remaining - Value of x-ratelimit-remaining, if present
   * @param body - Decoded 403/429 body, used to recognise rate-limit messages
   * @param settled - The proxied request, so a 401 removing the token waits until it is answered
   */
  private updateTokenState(
    status: number,
    headers: Record<string, ProxyHeaderValue>,
    remaining: string | undefined,
    body?: string,
    settled?: Promise<unknown>
  ): void {
    if (status === 401) {
      // Requests in flight when the token got disabled fail together: one hit.
      if (!this.tokenState.disabled) {
        this.handleUnauthorized('upstream responded with HTTP 401', settled);
      }
      return;
    }

    const retryAfterHeader = headerString(headers['retry-after'])?.trim();
    const retryAfter = retryAfterHeader ? Number(retryAfterHeader) : Number.NaN;
    const hasRetryAfter = Number.isFinite(retryAfter) && retryAfter >= 0;

    if (status < 400) {
      this.tokenState.backoffHits = 0;
      this.tokenState.unauthorizedHits = 0;
      return;
    }
    // Any other 403 is a permission error.
    if (!isRateLimitError(status, headers, body)) return;
    if (!hasRetryAfter) {
      // remaining=0 of this worker's own bucket with a future reset (GitHub time) is a primary
      // limit that updateLimits holds until x-ratelimit-reset, whatever the other counters say.
      const resource = headerString(headers['x-ratelimit-resource']);
      const reset = Number(headerString(headers['x-ratelimit-reset']));
      if (
        remaining === '0' &&
        (resource === undefined || resource === this.defaults.resource) &&
        Number.isFinite(reset) &&
        reset * 1000 > Date.now() + this.tokenState.clockOffset
      ) {
        return;
      }
      // Requests in flight when the token got limited fail together: one event, one backoff step.
      if (this.tokenState.blockedUntil > Date.now()) return;
    }

    let delay: number;
    if (hasRetryAfter) {
      delay = retryAfter * 1000;
    } else {
      delay = Math.min(
        SECONDARY_BACKOFF_BASE_MS * 2 ** this.tokenState.backoffHits,
        SECONDARY_BACKOFF_MAX_MS
      );
      this.tokenState.backoffHits += 1;
    }
    this.tokenState.blockedUntil = Math.max(this.tokenState.blockedUntil, Date.now() + delay);
    this.emit(
      'warn',
      `Token ending ${this.token.slice(-4)} hit a rate limit; paused for ${Math.ceil(delay / 1000)}s`
    );
    this.notifyTokenWorkers();
  }

  /**
   * Warn about a 403/429 answered to the pool token, with what GitHub support needs to trace it.
   * @param req - Proxied request
   * @param status - Upstream HTTP status
   * @param headers - Upstream response headers, before the rate-limit headers are removed
   * @param body - Decoded response body, truncated in the message
   */
  private warnErrorResponse(
    req: Request,
    status: number,
    headers: Record<string, ProxyHeaderValue>,
    body: string | undefined
  ): void {
    const details = DIAGNOSTIC_HEADERS.map(
      (name) => `${name}=${headerString(headers[name]) ?? '-'}`
    ).join(' ');
    this.emit(
      'warn',
      `Token ending ${this.token.slice(-4)} got HTTP ${status} for ${req.method} ${req.originalUrl ?? req.url}: ${details} body=${JSON.stringify((body ?? '').slice(0, DIAGNOSTIC_BODY_CHARS))}`
    );
  }

  private updateLimits(headers: Record<string, string>): void {
    if (!headers['x-ratelimit-remaining']) return;
    if (/401/i.test(headers.status)) {
      if (Number.parseInt(headers['x-ratelimit-limit'], 10) > 0) this.remaining = 0;
      else this.remaining -= 1;
    } else {
      this.applyWindow(
        Number.parseInt(headers['x-ratelimit-remaining'], 10),
        Number.parseInt(headers['x-ratelimit-reset'], 10)
      );
    }
    this.router?.notifyWorkerAvailability(this);
  }

  /**
   * Update the estimate from GitHub's count. Each reset is a counter whose count never grows, so
   * an out-of-order value cannot raise it. The estimate is the lowest counter not yet reset, minus
   * in-flight requests since GitHub may not have counted them yet.
   * @param remaining - GitHub's remaining count
   * @param reset - Counter reset in epoch seconds
   */
  private applyWindow(remaining: number, reset: number): void {
    if (!Number.isFinite(remaining) || !Number.isFinite(reset)) return;
    // A late response of a counter that already reset says nothing about the newer ones.
    if (reset < this.githubSeconds && reset < Math.max(...this.windows.keys())) return;
    if (reset > this.reset) this.probeMisses = 0;
    this.windows.set(reset, Math.min(this.windows.get(reset) ?? remaining, remaining));
    this.expireWindows(true);
  }

  /**
   * Drop counters whose reset has passed by GitHub's clock and follow the lowest one left. The
   * newest counter stays even once passed, so hasQuota can probe from it for the next window.
   * @param recompute - Recompute the estimate even if no counter expired
   */
  private expireWindows(recompute = false): void {
    const now = this.githubSeconds;
    const newest = Math.max(...this.windows.keys());
    let binding: [reset: number, remaining: number] | undefined;
    for (const [reset, remaining] of this.windows) {
      if (reset < now && reset !== newest) {
        this.windows.delete(reset);
        recompute = true;
      } else if (
        !binding ||
        remaining < binding[1] ||
        (remaining === binding[1] && reset > binding[0])
      ) {
        binding = [reset, remaining];
      }
    }
    if (!recompute || !binding) return;
    this.reset = binding[0];
    this.remaining = binding[1] - this.reserved;
  }

  /** Current epoch second by GitHub's clock. */
  private get githubSeconds(): number {
    return Math.floor((Date.now() + this.tokenState.clockOffset) / 1000);
  }

  /** Quota points of a request in this worker's bucket: the GraphQL estimate, otherwise 1. */
  costOf(req?: Request): number {
    if (this.defaults.resource !== 'graphql') return 1;
    return (req as ExtendedRequest | undefined)?.proxyContext?.cost ?? 1;
  }

  /**
   * Whether a request fits above the reserve. Once the window is over by GitHub's clock a single
   * probe may run (while nothing else is in flight) to learn the new window.
   * @param cost - Quota points of the request
   * @param inFlight - Requests of this worker already in flight
   */
  private hasQuota(cost: number, inFlight: number): boolean {
    this.expireWindows();
    if (this.remaining - cost >= this.minRemaining) return true;
    return (
      inFlight === 0 &&
      cost <= this.defaults.limit - this.minRemaining &&
      Date.now() >= this.nextProbeAt &&
      this.reset < this.githubSeconds
    );
  }

  /** Local time at which a quota-blocked worker may probe for a new window. */
  get probeAt(): number {
    return Math.max((this.reset + 1) * 1000 - this.tokenState.clockOffset, this.nextProbeAt);
  }

  /**
   * Back off probing (1s, doubling up to 60s) when a probe did not reveal a newer window, e.g.
   * without a `Date` header while the local clock is ahead of GitHub.
   * @param reset - Window reset when the probe was sent
   */
  private settleProbe(reset: number): void {
    if (this.reset > reset) return;
    this.nextProbeAt =
      Date.now() + Math.min(PROBE_COOLDOWN_MS * 2 ** this.probeMisses, PROBE_COOLDOWN_MAX_MS);
    this.probeMisses += 1;
  }

  /**
   * Emit a log event and count the outcome of an answered request.
   * @param status - Upstream status, or an error code
   * @param startedAt - When the request was sent upstream
   * @param outcome - Outcome to count, when the status alone does not tell; null counts nothing
   */
  private log(
    status?: number | string,
    startedAt?: Date,
    outcome: RequestOutcome | null | undefined = status === undefined
      ? undefined
      : outcomeOf(status)
  ): void {
    if (this.destroyed) return;
    if (outcome) chargeWindow(this.tokenState.outcomes[outcome], 1, Date.now());

    this.emit('log', {
      resource: this.defaults.resource,
      token: this.token.slice(-4),
      running: this.queue.pending,
      remaining: this.remaining,
      reset: this.reset,
      timeBudget: this.timeBudget,
      status: status,
      duration: startedAt ? Date.now() - startedAt.getTime() : 0
    } satisfies WorkerLogger);
  }

  private get pointsWindow(): UsageWindow {
    return this.defaults.resource === 'graphql'
      ? this.tokenState.graphqlPoints
      : this.tokenState.restPoints;
  }

  /**
   * CPU held by in-flight work: active requests hold their elapsed time (at least 1s), requests
   * about to start (and reservations, if asked) hold 1s each.
   * @param workers - Workers whose in-flight work is counted
   * @param withReservations - Whether reservations count as in-flight work
   * @param now - Current time in milliseconds
   */
  private inFlightMs(workers: ProxyWorker[], withReservations: boolean, now: number): number {
    let total = 0;
    for (const worker of workers) {
      let starting = worker.queue.pending + (withReservations ? worker.reservations : 0);
      for (const active of worker.activeRequests) {
        starting -= 1;
        total += Math.max(1000, now - (active.startedAt?.getTime() ?? now));
      }
      total += Math.max(0, starting) * 1000;
    }
    return total;
  }

  /**
   * Charge the measured upstream time of a pool-token request to the token's CPU budget.
   * @param startedAt - When the request was sent upstream
   */
  private chargeCpu(startedAt: Date | undefined): void {
    const now = Date.now();
    const duration = startedAt ? Math.max(0, now - startedAt.getTime()) : 0;
    chargeWindow(this.tokenState.cpu, duration, now);
    if (this.defaults.resource === 'graphql') {
      chargeWindow(this.tokenState.graphqlCpu, duration, now);
    }
  }

  /**
   * Earliest time at which the token's CPU budget (shared, plus the GraphQL sub-budget) covers the
   * in-flight requests and the secondary-limit points window has room for `points` more.
   * @param points - Points of the next request
   * @param tokenInFlight - CPU ms held by the token's in-flight work, including the next request
   * @param ownInFlight - CPU ms held by this worker's in-flight work, including the next request
   * @param now - Current time in milliseconds
   */
  private budgetReadyAt(
    points: number,
    tokenInFlight: number,
    ownInFlight: number,
    now: number
  ): number {
    const multiplier = this.opts.timeBudgetMultiplier || 1;
    const graphql = this.defaults.resource === 'graphql';
    const content = createsContent(points);
    return Math.max(
      windowFreeAt(this.tokenState.cpu, this.limit(CPU_BUDGET_MS) * multiplier, tokenInFlight, now),
      graphql
        ? windowFreeAt(
            this.tokenState.graphqlCpu,
            this.limit(GRAPHQL_CPU_BUDGET_MS) * multiplier,
            ownInFlight,
            now
          )
        : now,
      windowFreeAt(
        this.pointsWindow,
        this.limit(graphql ? GRAPHQL_POINTS_PER_MINUTE : REST_POINTS_PER_MINUTE),
        points,
        now
      ),
      content
        ? windowFreeAt(this.tokenState.contentMinute, this.limit(CONTENT_PER_MINUTE), 1, now)
        : now,
      content
        ? windowFreeAt(this.tokenState.contentHour, this.limit(CONTENT_PER_HOUR), 1, now)
        : now
    );
  }

  /**
   * A GitHub secondary limit scaled by the safety factor. The CPU budgets are further scaled by
   * timeBudgetMultiplier (measured response time against GitHub's CPU time), never by this twice.
   * @param githubLimit - The limit GitHub documents
   */
  private limit(githubLimit: number): number {
    return Math.floor(
      githubLimit * (this.opts.secondaryLimitFactor ?? SECONDARY_LIMIT_FACTOR_DEFAULT)
    );
  }

  /**
   * Earliest time at which CPU budget and points allow this worker to accept `req`.
   * @param req - Next queued request, if known
   */
  budgetWakeAt(req?: Request): number {
    const now = Date.now();
    const budgetAt = this.budgetReadyAt(
      requestPoints(req, this.defaults.resource),
      this.inFlightMs(Object.values(this.tokenState.workers), true, now) + 1000,
      this.inFlightMs([this], true, now) + 1000,
      now
    );
    if (this.defaults.resource !== 'graphql' || !isQueuedMutation(req)) {
      return budgetAt;
    }
    // An in-flight mutation releases the slot itself (and notifies), so there is no time to wake at.
    if (this.tokenState.mutationActive) return Number.POSITIVE_INFINITY;
    return Math.max(budgetAt, this.tokenState.mutationReadyAt);
  }

  /** Remaining CPU budget of this worker in milliseconds (shared with the token's workers). */
  get timeBudget(): number {
    const now = Date.now();
    const multiplier = this.opts.timeBudgetMultiplier || 1;
    const shared = this.limit(CPU_BUDGET_MS) * multiplier - windowUsage(this.tokenState.cpu, now);
    if (this.defaults.resource !== 'graphql') return shared;
    const graphql =
      this.limit(GRAPHQL_CPU_BUDGET_MS) * multiplier - windowUsage(this.tokenState.graphqlCpu, now);
    return Math.min(shared, graphql);
  }

  canAcceptWork(req?: Request): boolean {
    if (this.destroyed) return false;

    return (
      this.queue.pending + this.reservations < (this.queue.concurrency ?? 1) &&
      this.tokenInFlight < this.limit(MAX_CONCURRENT_REQUESTS) &&
      this.budgetWakeAt(req) <= Date.now() &&
      !this.isUnavailable &&
      this.hasQuota(this.costOf(req), this.queue.pending + this.reservations)
    );
  }

  /** Quota above the reserve; a window that has passed by GitHub's clock counts as full. */
  get headroom(): number {
    const remaining = this.reset < this.githubSeconds ? this.defaults.limit : this.remaining;
    return remaining - this.minRemaining;
  }

  /**
   * Snapshot of the token this core worker belongs to, for the live view and the summary log.
   * @param login - Account login, once resolved
   */
  status(login?: string): TokenStatus {
    const now = Date.now();
    const state = this.tokenState;
    const graphql = state.workers.graphql;
    const cpu = {
      used: windowUsage(state.cpu, now),
      limit: this.limit(CPU_BUDGET_MS) * (this.opts.timeBudgetMultiplier || 1)
    };
    const points = {
      used: windowUsage(state.restPoints, now),
      limit: this.limit(REST_POINTS_PER_MINUTE)
    };
    const requests = {
      ok: windowUsage(state.outcomes.ok, now),
      clientError: windowUsage(state.outcomes.clientError, now),
      limited: windowUsage(state.outcomes.limited, now),
      failed: windowUsage(state.outcomes.failed, now)
    };

    let condition: TokenCondition;
    let until: number | undefined;
    if (state.disabled) condition = 'disabled';
    else if (state.blockedUntil > now) [condition, until] = ['paused', state.blockedUntil];
    else if (this.remaining - 1 < this.minRemaining && this.reset >= this.githubSeconds) {
      [condition, until] = ['reserve', this.probeAt];
    } else if (cpu.used + 1000 > cpu.limit) condition = 'cpu';
    else if (points.used + 1 > points.limit) condition = 'points';
    else if (this.queue.pending + this.reservations >= (this.queue.concurrency ?? 1)) {
      condition = 'busy';
    } else condition = Object.values(requests).some((count) => count > 0) ? 'ok' : 'idle';

    return {
      token: this.token.slice(-4),
      login,
      state: condition,
      until,
      inFlight: this.tokenInFlight,
      requests,
      core: { remaining: this.remaining, reset: this.reset },
      graphql: { remaining: graphql?.remaining ?? 0, reset: graphql?.reset ?? 0 },
      cpu,
      points
    };
  }

  /** Requests in flight or reserved across every resource of the token (one GitHub account). */
  get tokenInFlight(): number {
    let total = 0;
    for (const worker of Object.values(this.tokenState.workers)) {
      total += worker.queue.pending + worker.reservations;
    }
    return total;
  }

  reserveWork(req?: Request): boolean {
    if (!this.canAcceptWork(req)) return false;
    this.reservations += 1;
    return true;
  }

  releaseReservation(): void {
    if (!this.reservations) return;
    this.reservations -= 1;
    this.notifyTokenWorkers();
  }

  setRouter(router: ProxyRouter): void {
    if (this.destroyed) return;

    this.router = router;
    router.notifyWorkerAvailability(this);
  }

  get isDestroyed(): boolean {
    return this.destroyed;
  }

  destroy(): Promise<void> {
    if (this.destroyPromise) return this.destroyPromise;

    this.destroyed = true;
    this.queue.pause();
    this.queue.clear();
    // Cleared tasks never reach their finally; the slot must not stay claimed forever.
    if (this.defaults.resource === 'graphql') this.tokenState.mutationActive = false;

    this.removeAllListeners();

    this.destroyPromise = (async () => {
      const errors: unknown[] = [];
      this.router?.completeWorkerContexts(this);

      for (const context of [...this.ownedContexts]) {
        if (context.worker && context.worker !== this) continue;
        context.controller.abort();
        this.router?.completeWork(context);
        if (!this.router) cleanupRequestContext(context);
        disposeUnreadRequest(context.req);
        terminateResponse(context.res);
        this.ownedContexts.delete(context);
      }

      for (const { req, res, context, settle } of this.scheduledRequests) {
        try {
          context.controller.abort();
          req.abortController?.abort();
          this.router?.completeWork(context);
          disposeUnreadRequest(req);
          terminateResponse(res);
        } catch (error) {
          errors.push(error);
        } finally {
          settle();
        }
      }
      this.scheduledRequests.clear();
      this.router = undefined;

      const error = disposalError(errors, 'Proxy worker destruction failed');
      if (error) throw error;
    })();
    return this.destroyPromise;
  }
}

/** FIFO queue with O(1) removal; `front` holds re-enqueued (retried) requests ahead of the rest. */
class QueueImpl implements RequestQueue {
  private readonly front = new Map<Request, QueuedRequest>();
  private readonly back = new Map<Request, QueuedRequest>();

  get items(): QueuedRequest[] {
    return [...this.front.values(), ...this.back.values()];
  }

  enqueue(req: Request, res: Response, atHead = false): void {
    (atHead ? this.front : this.back).set(req, { req, res });
  }

  dequeue(): QueuedRequest | undefined {
    const next = this.peek();
    if (next) (this.front.size ? this.front : this.back).delete(next.req);
    return next;
  }

  peek(): QueuedRequest | undefined {
    return (this.front.size ? this.front : this.back).values().next().value;
  }

  remove(req: Request, res: Response): boolean {
    for (const map of [this.front, this.back]) {
      if (map.get(req)?.res === res) return map.delete(req);
    }
    return false;
  }

  get size(): number {
    return this.front.size + this.back.size;
  }
}

export enum ProxyRouterResponse {
  PROXY_ERROR = StatusCodes.METHOD_NOT_ALLOWED
}

export default class ProxyRouter extends EventEmitter {
  private readonly options: ProxyRouterOpts;

  private readonly queues: {
    core: RequestQueue;
    search: RequestQueue;
    code_search: RequestQueue;
    graphql: RequestQueue;
  };

  private readonly clients: Array<
    RefreshSlot & {
      token: string;
      core: ProxyWorker;
      search: ProxyWorker;
      code_search: ProxyWorker;
      graphql: ProxyWorker;
      refreshTimers: NodeJS.Timeout[];
      refreshPromise?: Promise<void>;
      account?: GitHubAccount;
      accountUnresolvable?: boolean;
      accountLookup: RefreshSlot;
      accountPromise?: Promise<void>;
      removed?: boolean;
    }
  >;

  private destroyed = false;
  private destroyPromise?: Promise<void>;
  // Shared by every worker: tokens are only a header, so connections are not token-bound.
  private readonly agent?: Agent;
  private readonly removals = new Set<Promise<void>>();
  private readonly requestContexts = new Set<RequestContext>();
  private readonly dispatchStates: Record<APIResources, DispatchState> = {
    core: { notificationQueued: false },
    search: { notificationQueued: false },
    code_search: { notificationQueued: false },
    graphql: { notificationQueued: false }
  };

  private emitError(error: unknown): void {
    if (!this.listenerCount('error')) return;
    try {
      this.emit('error', error);
    } catch {
      // Error listeners must not turn cleanup failures into unhandled exceptions.
    }
  }

  // Cache worker arrays to avoid repeated map() calls
  private readonly workersByResource: {
    core: ProxyWorker[];
    search: ProxyWorker[];
    code_search: ProxyWorker[];
    graphql: ProxyWorker[];
  } = {
    core: [],
    search: [],
    code_search: [],
    graphql: []
  };

  constructor(tokens: string[], opts?: Partial<ProxyRouterOpts>) {
    super({});

    if (!tokens.length) throw new Error('At least one token is required!');
    tokens.forEach((token) => validateGitHubToken(token));

    this.clients = [];
    this.options = validateProxyRouterOptions(
      Object.assign(
        {
          requestTimeout: 20000,
          minRemaining: 100,
          maxRequestBodyBytes: REQUEST_BODY_DEFAULT,
          maxQueueDepthPerWorker: QUEUE_DEPTH_DEFAULT,
          queueWaitTimeout: QUEUE_WAIT_DEFAULT,
          requestLifetimeTimeout: REQUEST_LIFETIME_DEFAULT
        },
        opts
      )
    );

    if (!this.options.dispatcher) {
      this.agent = new Agent({
        // Worker queues already cap concurrency, so the pool grows to exactly the total worker
        // concurrency (including tokens added later) instead of a fixed per-worker size.
        connections: null,
        pipelining: 1,
        allowH2: false,
        keepAliveTimeout: 60000,
        keepAliveMaxTimeout: 600000,
        headersTimeout: this.options.requestTimeout,
        bodyTimeout: this.options.requestTimeout
      });
    }

    // Initialize per-resource queues
    this.queues = {
      core: new QueueImpl(),
      search: new QueueImpl(),
      code_search: new QueueImpl(),
      graphql: new QueueImpl()
    };

    tokens.forEach((token) => this.addToken(token));
  }

  notifyWorkerAvailability(worker: ProxyWorker): void {
    if (this.destroyed) return;
    this.notifyDispatch(worker.defaults.resource);
  }

  private notifyDispatch(resource: APIResources): void {
    if (this.destroyed) return;
    const state = this.dispatchStates[resource];
    if (state.notificationQueued) return;
    state.notificationQueued = true;
    queueMicrotask(() => {
      state.notificationQueued = false;
      if (!this.destroyed) this.dispatch(resource);
    });
  }

  private clearDispatchTimers(): void {
    for (const state of Object.values(this.dispatchStates)) {
      if (state.resetTimer) clearTimeout(state.resetTimer);
      state.resetTimer = undefined;
      state.notificationQueued = false;
    }
  }

  private dispatch(resource: APIResources): void {
    if (this.destroyed) return;
    const state = this.dispatchStates[resource];
    const queue = this.queues[resource];
    if (!queue.size) {
      if (state.resetTimer) clearTimeout(state.resetTimer);
      state.resetTimer = undefined;
      return;
    }

    while (queue.size) {
      // Live list: removed tokens leave it synchronously, destroyed workers fail canAcceptWork.
      const workers = this.workersByResource[resource];
      if (!workers.length) {
        if (state.resetTimer) clearTimeout(state.resetTimer);
        state.resetTimer = undefined;
        return;
      }

      let work = queue.peek();
      let selected = this.pickWorker(workers, work?.req);
      if (!selected && resource === 'graphql') {
        // A mutation waiting for its slot or a query waiting for quota must not hold back the
        // requests behind it that fit now; those keep their FIFO order.
        for (const item of queue.items) {
          if (item === work) continue;
          selected = this.pickWorker(workers, item.req);
          if (selected) {
            work = item;
            break;
          }
        }
      }

      if (!work || !selected?.reserveWork(work.req)) {
        this.armResetWake(resource, workers, work?.req);
        return;
      }

      queue.remove(work.req, work.res);
      void selected.schedule(work.req as ExtendedRequest, work.res);
      selected.releaseReservation();
    }

    if (state.resetTimer) clearTimeout(state.resetTimer);
    state.resetTimer = undefined;
  }

  /**
   * Power of two choices: of two random workers that can take `req`, the one whose account has
   * fewer requests in flight wins, then the one with more headroom above the reserve. Load spreads
   * over every token with quota instead of running a few accounts at their secondary limits.
   * @param workers - Workers of the request's resource
   * @param req - Request to place
   */
  private pickWorker(workers: ProxyWorker[], req?: Request): ProxyWorker | undefined {
    const eligible = workers.filter((worker) => worker.canAcceptWork(req));
    if (eligible.length < 2) return eligible[0];
    const random = this.options.random ?? Math.random;
    const first = Math.floor(random() * eligible.length);
    let second = Math.floor(random() * (eligible.length - 1));
    if (second >= first) second += 1;
    const [a, b] = [eligible[first], eligible[second]];
    if (a.tokenInFlight !== b.tokenInFlight) return a.tokenInFlight < b.tokenInFlight ? a : b;
    return b.headroom > a.headroom ? b : a;
  }

  private armResetWake(
    resource: APIResources,
    workers: ProxyWorker[],
    head = this.queues[resource].peek()?.req
  ): void {
    const state = this.dispatchStates[resource];
    if (state.resetTimer) clearTimeout(state.resetTimer);
    const now = Date.now();
    const earliest = workers.reduce((minimum, worker) => {
      if (worker.tokenState.disabled) return minimum;
      const probeAt = worker.probeAt;
      const blockedUntil = worker.tokenState.blockedUntil;
      let next = minimum;
      const outOfQuota = worker.remaining - worker.costOf(head) < worker.minRemaining;
      if (outOfQuota && probeAt > now) next = Math.min(next, probeAt);
      if (blockedUntil > now) next = Math.min(next, blockedUntil);
      const budgetAt = worker.budgetWakeAt(head);
      if (budgetAt > now) next = Math.min(next, budgetAt);
      return next;
    }, Number.POSITIVE_INFINITY);
    if (!Number.isFinite(earliest)) {
      state.resetTimer = undefined;
      return;
    }
    state.resetTimer = setTimeout(
      () => {
        state.resetTimer = undefined;
        this.notifyDispatch(resource);
      },
      Math.max(1, earliest - now)
    ).unref();
  }

  private resourceFor(req: Request): APIResources {
    // Classify on the path sent upstream, so /GRAPHQL or /%67raphql get the graphql policy.
    const path = upstreamPolicyPath(req.url) ?? req.path.toLowerCase();
    const isGraphQL = path.startsWith('/graphql') && req.method === 'POST';
    const isCodeSearch = path.startsWith('/search/code');
    const isSearch = path.startsWith('/search');
    return isGraphQL ? 'graphql' : isCodeSearch ? 'code_search' : isSearch ? 'search' : 'core';
  }

  private completeContext(context: RequestContext): void {
    this.requestContexts.delete(context);
    if (context.state === 'settled') return;
    context.worker = undefined;
    cleanupRequestContext(context);
  }

  completeWork(context: RequestContext): void {
    if (context.state === 'settled') return;
    if (context.state === 'queued') {
      const resource = this.resourceFor(context.req);
      this.queues[resource].remove(context.req, context.res);
      this.notifyDispatch(resource);
    }
    this.completeContext(context);
  }

  completeWorkerContexts(worker: ProxyWorker): void {
    for (const context of [...this.requestContexts]) {
      if (context.worker !== worker) continue;
      context.controller.abort();
      if (context.state === 'queued') {
        this.queues[this.resourceFor(context.req)].remove(context.req, context.res);
      }
      disposeUnreadRequest(context.req);
      terminateResponse(context.res);
      this.completeContext(context);
    }
  }

  private disconnectContext(context: RequestContext): void {
    if (context.state === 'queued') {
      const resource = this.resourceFor(context.req);
      this.queues[resource].remove(context.req, context.res);
      disposeUnreadRequest(context.req);
      this.completeContext(context);
      this.notifyDispatch(resource);
    }
  }

  private rejectContext(
    context: RequestContext,
    status: number,
    body: Record<string, string>,
    retryAfter?: string
  ): void {
    if (context.state === 'settled') return;
    const resource = this.resourceFor(context.req);
    if (context.state === 'queued') {
      this.queues[resource].remove(context.req, context.res);
    }
    context.controller.abort();
    rejectRequest(context.req, context.res, status, body, retryAfter);
    this.completeContext(context);
    this.notifyDispatch(resource);
  }

  private expireQueueContext(context: RequestContext): void {
    if (this.destroyed || context.state !== 'queued') return;
    context.timeoutReason = 'queue';
    this.rejectContext(context, StatusCodes.GATEWAY_TIMEOUT, {
      message: 'Request expired in proxy queue'
    });
  }

  private expireLifetime(context: RequestContext): void {
    if (this.destroyed || context.state === 'settled') return;
    context.timeoutReason = 'lifetime';
    if (context.state === 'queued') {
      this.rejectContext(context, StatusCodes.GATEWAY_TIMEOUT, {
        message: 'Request lifetime exceeded'
      });
      return;
    }
    this.rejectContext(context, StatusCodes.GATEWAY_TIMEOUT, {
      message: 'Request lifetime exceeded'
    });
  }

  private trackContext(context: RequestContext): void {
    context.lifetimeDeadline =
      context.acceptedAt + (this.options.requestLifetimeTimeout ?? REQUEST_LIFETIME_DEFAULT);
    this.requestContexts.add(context);
    const lifetimeDelay = Math.max(0, context.lifetimeDeadline - Date.now());
    context.lifetimeTimer = setTimeout(() => this.expireLifetime(context), lifetimeDelay).unref();
  }

  /**
   * Buffer and size-check the request body before it is queued, so slow uploads and oversized
   * bodies never hold a worker slot or consume its time budget.
   * @returns The request context holding the body, or undefined when the request was settled
   */
  private async readBody(req: ExtendedRequest, res: Response): Promise<RequestContext | undefined> {
    if (requestDisconnected(req) || responseUnavailable(res)) {
      disposeUnreadRequest(req);
      return undefined;
    }
    const context = createRequestContext(req, res, (disconnected) =>
      this.disconnectContext(disconnected)
    );
    // The lifetime timer bounds uploads that never finish.
    this.trackContext(context);
    try {
      context.body = await readRequestBody(
        req,
        this.options.maxRequestBodyBytes ?? REQUEST_BODY_DEFAULT,
        context.controller.signal
      );
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        this.rejectContext(context, 413, { message: 'Request body too large' });
      } else if (context.state !== 'settled') {
        this.rejectContext(context, StatusCodes.BAD_REQUEST, { message: 'Invalid request body' });
      }
      return undefined;
    }
    return this.destroyed || context.state === 'settled' ? undefined : context;
  }

  /**
   * Queue an incoming request for the next available worker of its resource.
   * @param req - Incoming request from Express
   * @param res - Outgoing response to Express client
   */
  schedule(req: Request, res: Response): Promise<void> {
    // Reject before queueing so no worker slot, token or quota is spent on a foreign origin.
    const path = upstreamPolicyPath(req.url);
    if (path === undefined) {
      rejectRequest(req as ExtendedRequest, res, StatusCodes.BAD_REQUEST, {
        message: 'Invalid request path'
      });
      return Promise.resolve();
    }
    if (isAuthenticatedUserPath(path) && this.injectsPoolToken(req)) {
      rejectRequest(req as ExtendedRequest, res, StatusCodes.FORBIDDEN, {
        message: AUTHENTICATED_USER_MESSAGE
      });
      return Promise.resolve();
    }
    return this.enqueueRequest(req, res, false);
  }

  /** Retried requests go back to the queue head and are exempt from the capacity limit. */
  private async enqueueRequest(req: Request, res: Response, retry: boolean): Promise<void> {
    if (this.destroyed) {
      terminateResponse(res);
      return;
    }

    const resource = this.resourceFor(req);
    const queue = this.queues[resource];
    const capacity = (): number =>
      this.workersByResource[resource].filter(
        (worker) => !worker.isDestroyed && !worker.tokenState.disabled
      ).length * (this.options.maxQueueDepthPerWorker ?? QUEUE_DEPTH_DEFAULT);

    let context = (req as ExtendedRequest).proxyContext;
    if (!context && req.method !== 'GET' && req.method !== 'HEAD') {
      // Reject before buffering: a full queue must not cost up to maxRequestBodyBytes of memory.
      if (queue.size >= capacity()) {
        rejectRequest(
          req as ExtendedRequest,
          res,
          StatusCodes.SERVICE_UNAVAILABLE,
          { message: 'Proxy queue is full' },
          '1'
        );
        return;
      }
      context = await this.readBody(req as ExtendedRequest, res);
      if (!context) return;
      if (resource === 'graphql') {
        const inspection = inspectGraphQL(context.body);
        context.isMutation = inspection.mutation;
        context.selectsViewer = inspection.viewer;
        context.cost = inspection.cost;
        // Rejected before queueing: no token, points or CPU budget is spent on it.
        if (context.isMutation && !this.options.allowGraphQLMutations) {
          this.rejectContext(context, StatusCodes.METHOD_NOT_ALLOWED, {
            message: 'GraphQL mutations are not supported'
          });
          return;
        }
        if (context.selectsViewer && this.injectsPoolToken(req)) {
          this.rejectContext(context, StatusCodes.FORBIDDEN, {
            message: AUTHENTICATED_USER_MESSAGE
          });
          return;
        }
        // It could never run without crossing the reserve of a pool token.
        const budget = Math.max(
          0,
          ...this.workersByResource.graphql.map(
            (worker) => worker.defaults.limit - worker.minRemaining
          )
        );
        if (context.cost > budget && this.injectsPoolToken(req)) {
          this.rejectContext(context, StatusCodes.UNPROCESSABLE_ENTITY, {
            message: GRAPHQL_COST_MESSAGE
          });
          return;
        }
      }
    }

    if (!retry && queue.size >= capacity()) {
      if (context) {
        this.rejectContext(
          context,
          StatusCodes.SERVICE_UNAVAILABLE,
          {
            message: 'Proxy queue is full'
          },
          '1'
        );
        return;
      }
      rejectRequest(
        req as ExtendedRequest,
        res,
        StatusCodes.SERVICE_UNAVAILABLE,
        {
          message: 'Proxy queue is full'
        },
        '1'
      );
      return;
    }

    const requestContext =
      context ??
      createRequestContext(req as ExtendedRequest, res, (disconnectedContext) =>
        this.disconnectContext(disconnectedContext)
      );
    if (requestContext.state === 'settled') return;
    if (requestContext.lifetimeDeadline === 0) this.trackContext(requestContext);
    if (requestContext.queueDeadline === 0) {
      requestContext.queueDeadline =
        Date.now() + (this.options.queueWaitTimeout ?? QUEUE_WAIT_DEFAULT);
    }
    requestContext.state = 'queued';
    requestContext.worker = undefined;
    requestContext.enqueuedAt = Date.now();
    if (requestContext.queueDeadline <= Date.now()) {
      this.expireQueueContext(requestContext);
      return;
    }
    if (requestContext.queueTimer) clearTimeout(requestContext.queueTimer);
    requestContext.queueTimer = setTimeout(
      () => this.expireQueueContext(requestContext),
      Math.max(0, requestContext.queueDeadline - Date.now())
    ).unref();
    queue.enqueue(req, res, retry);
    this.notifyDispatch(resource);
  }

  /** Whether a pool token replaces (or supplies) the request's Authorization header. */
  private injectsPoolToken(req: Request): boolean {
    return !!this.options.overrideAuthorization || !req.headers?.authorization;
  }

  getQueue(resource: APIResources): RequestQueue {
    return this.queues[resource];
  }

  addToken(token: string): void {
    if (this.destroyed) return;
    validateGitHubToken(token);
    if (this.clients.map((client) => client.token).includes(token)) return;

    const tokenState: TokenState = {
      blockedUntil: 0,
      backoffHits: 0,
      disabled: false,
      unauthorizedHits: 0,
      cpu: createUsageWindow(),
      graphqlCpu: createUsageWindow(),
      restPoints: createUsageWindow(),
      graphqlPoints: createUsageWindow(),
      contentMinute: createUsageWindow(),
      contentHour: createUsageWindow(60 * BUDGET_WINDOW_MS),
      outcomes: {
        ok: createUsageWindow(),
        clientError: createUsageWindow(),
        limited: createUsageWindow(),
        failed: createUsageWindow()
      },
      mutationActive: false,
      mutationReadyAt: 0,
      clockOffset: 0,
      workers: {}
    };
    const workerOptions = { ...this.options, dispatcher: this.options.dispatcher ?? this.agent };
    const core = new ProxyWorker(token, { ...workerOptions, resource: 'core', tokenState });
    const search = new ProxyWorker(token, { ...workerOptions, resource: 'search', tokenState });
    const codeSearch = new ProxyWorker(token, {
      ...workerOptions,
      resource: 'code_search',
      tokenState
    });
    const graphql = new ProxyWorker(token, { ...workerOptions, resource: 'graphql', tokenState });
    tokenState.workers = { core, search, code_search: codeSearch, graphql };

    const workers = [core, search, codeSearch, graphql];

    for (const worker of workers) {
      worker.on('error', (error: unknown) => this.emitError(error));
      worker.on('retry', (req: ExtendedRequest, res: Response) =>
        this.enqueueRequest(req, res, true)
      );
      worker.on('log', (log: WorkerLogger) => this.emit('log', log));
      worker.on('warn', (message: string) => this.emit('warn', message));
      // Workers notify the router when their scheduling state changes.
      worker.setRouter(this);
    }

    const client = {
      token,
      core,
      search,
      code_search: codeSearch,
      graphql,
      refreshTimers: [] as NodeJS.Timeout[],
      accountLookup: {}
    };
    this.clients.push(client);

    // Update worker caches
    this.workersByResource.core.push(core);
    this.workersByResource.search.push(search);
    this.workersByResource.code_search.push(codeSearch);
    this.workersByResource.graphql.push(graphql);

    for (const resource of ['core', 'search', 'code_search', 'graphql'] as APIResources[]) {
      this.notifyDispatch(resource);
    }

    this.startDetachedRefresh(client, true);
    // Auto-refresh rate limits every 15 minutes, once per token.
    client.refreshTimers.push(
      setInterval(() => this.startDetachedRefresh(client, false), 15 * 60 * 1000).unref()
    );
  }

  private startDetachedRefresh(client: (typeof this.clients)[number], emitReady: boolean): void {
    void this.refreshClient(client)
      .then(() => {
        if (emitReady && !this.destroyed && !client.removed) this.emit('ready');
      })
      .catch((error: unknown) => {
        if (!this.destroyed && !client.removed) this.emitError(error);
      });
  }

  private cancelRefresh(slot: RefreshSlot): void {
    slot.refreshController?.abort();
    if (slot.refreshTimeout) clearTimeout(slot.refreshTimeout);
    slot.refreshTimeout = undefined;

    if (slot.retryTimer) clearTimeout(slot.retryTimer);
    slot.retryTimer = undefined;
    const resolveRetry = slot.retryWaitResolve;
    slot.retryWaitResolve = undefined;
    resolveRetry?.();
  }

  private async waitForRefreshRetry(
    client: (typeof this.clients)[number],
    slot: RefreshSlot,
    delay: number
  ): Promise<void> {
    if (this.destroyed || client.removed) return;

    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout;
      const complete = (): void => {
        if (slot.retryTimer === timer) slot.retryTimer = undefined;
        if (slot.retryWaitResolve === complete) slot.retryWaitResolve = undefined;
        resolve();
      };
      timer = setTimeout(complete, delay).unref();
      slot.retryTimer = timer;
      slot.retryWaitResolve = complete;
    });
  }

  private async awaitRefreshAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw new RefreshFailure('refresh aborted');

    let abort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(new RefreshFailure('refresh aborted'));
      signal.addEventListener('abort', abort, { once: true });
    });

    try {
      return await Promise.race([operation, aborted]);
    } finally {
      if (abort) signal.removeEventListener('abort', abort);
    }
  }

  /**
   * GET a GitHub API path with the token, retrying with bounded backoff.
   * @param client - Token whose credentials are used
   * @param slot - Where the in-flight controller and retry timer are kept for cancellation
   * @param path - API path, e.g. `/rate_limit`
   * @param parse - Validates the JSON body, throwing RefreshFailure when malformed
   * @param label - Operation name used in the final error message
   * @param stopOn - HTTP statuses that end retries unless rate limited (remaining 0 or
   * retry-after); the thrown error carries the `status`
   */
  private async fetchGitHub<T>(
    client: (typeof this.clients)[number],
    slot: RefreshSlot,
    path: string,
    parse: (body: unknown) => T,
    label: string,
    stopOn: readonly number[] = []
  ): Promise<T | undefined> {
    let reason = 'network failure';
    let attempts = REFRESH_MAX_ATTEMPTS;
    let stoppedStatus: number | undefined;
    let unauthorized = false;

    for (let attempt = 0; attempt < REFRESH_MAX_ATTEMPTS; attempt += 1) {
      if (this.destroyed || client.removed) return undefined;
      // A request 401 that disabled the token while this probe ran is the same blip: count once.
      const wasDisabled = client.core.tokenState.disabled;

      const controller = new AbortController();
      let timedOut = false;
      slot.refreshController = controller;
      slot.refreshTimeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, this.options.requestTimeout).unref();

      try {
        const response = await this.awaitRefreshAbort(
          fetch(`${GITHUB_API_ORIGIN}${path}`, {
            headers: {
              authorization: `token ${client.token}`,
              'user-agent': 'GitHub API Proxy Server (@hsborges/github-proxy-server)'
            },
            signal: controller.signal
          }),
          controller.signal
        );

        const date = Date.parse(response.headers?.get('date') ?? '');
        if (Number.isFinite(date)) client.core.tokenState.clockOffset = date - Date.now();
        if (response.status === 401) {
          unauthorized = true;
          if (wasDisabled || !client.core.tokenState.disabled) {
            client.core.handleUnauthorized(`${path} responded with HTTP 401`);
          }
        }
        if (
          stopOn.includes(response.status) &&
          response.headers.get('x-ratelimit-remaining') !== '0' &&
          !response.headers.has('retry-after')
        ) {
          stoppedStatus = response.status;
        }
        if (response.status < 200 || response.status >= 300) {
          throw new RefreshFailure(`HTTP response ${response.status}`);
        }

        let body: unknown;
        try {
          body = await this.awaitRefreshAbort(response.json(), controller.signal);
        } catch {
          throw new RefreshFailure('malformed JSON');
        }

        return parse(body);
      } catch (error) {
        if (this.destroyed || client.removed) return undefined;
        reason = timedOut
          ? `attempt timed out after ${this.options.requestTimeout}ms`
          : error instanceof RefreshFailure
            ? error.message
            : 'network failure';
        attempts = attempt + 1;
        if (unauthorized || stoppedStatus !== undefined) break;
        if (attempt + 1 < REFRESH_MAX_ATTEMPTS) {
          const delay = Math.min(REFRESH_BACKOFF_BASE_MS * 2 ** attempt, REFRESH_BACKOFF_MAX_MS);
          await this.waitForRefreshRetry(client, slot, delay);
        }
      } finally {
        if (slot.refreshController === controller) slot.refreshController = undefined;
        if (slot.refreshTimeout) clearTimeout(slot.refreshTimeout);
        if (slot.refreshController === undefined) slot.refreshTimeout = undefined;
      }
    }

    const error = new Error(
      `${label} failed for token ending ${client.token.slice(-4)} after ${attempts} attempts: ${reason}`
    ) as Error & { status?: number };
    error.status = stoppedStatus;
    throw error;
  }

  private refreshClient(client: (typeof this.clients)[number]): Promise<void> {
    if (this.destroyed || client.removed) return Promise.resolve();
    if (client.refreshPromise) return client.refreshPromise;

    const refreshPromise = (async () => {
      try {
        const resources = await this.fetchGitHub(
          client,
          client,
          '/rate_limit',
          (body) => {
            if (!isRecord(body) || !('resources' in body)) {
              throw new RefreshFailure('invalid resource shape');
            }
            return parseRateLimitResources(body.resources);
          },
          'Rate-limit refresh'
        );
        if (!resources || this.destroyed || client.removed) return;

        if (client.core.tokenState.disabled) {
          // Resolve the account again: another token of it may have joined while this was off.
          client.account = undefined;
          client.core.enableToken();
        }
        for (const worker of [client.core, client.search, client.code_search, client.graphql]) {
          worker.applyRateLimit(resources[worker.defaults.resource]);
        }
        this.resolveAccount(client);
      } catch (error) {
        if (!this.destroyed && !client.removed) throw error;
      }
    })();
    client.refreshPromise = refreshPromise;
    void refreshPromise.then(
      () => {
        if (client.refreshPromise === refreshPromise) client.refreshPromise = undefined;
      },
      () => {
        if (client.refreshPromise === refreshPromise) client.refreshPromise = undefined;
      }
    );
    return refreshPromise;
  }

  /**
   * Resolve the GitHub account of a token (detached) and drop the token when another token of
   * the same account is already in the pool. A 401 disables the token; a non-rate-limit 403
   * (e.g. ghs_ installation tokens) marks it as never resolvable, so it is not deduplicated; other
   * failures keep the token and are retried on a later refresh.
   * @param client - Token whose account is resolved
   */
  private resolveAccount(client: (typeof this.clients)[number]): void {
    if (client.account || client.accountUnresolvable || client.accountPromise) return;
    if (this.destroyed || client.removed) return;
    // GET /user spends core quota: wait for a refresh where the token can afford it.
    if (client.core.isUnavailable || client.core.remaining <= client.core.minRemaining) return;

    client.accountPromise = this.fetchGitHub(
      client,
      client.accountLookup,
      '/user',
      parseGitHubAccount,
      'Account lookup',
      [403]
    )
      .then((account) => {
        if (!account || this.destroyed || client.removed) return;
        const owner = this.clients.find(
          (other) => !other.core.tokenState.disabled && other.account?.id === account.id
        );
        if (!owner) {
          client.account = account;
          return;
        }
        this.emit(
          'warn',
          `Token ending ${client.token.slice(-4)} rejected: GitHub account ${account.login} is already used by token ending ${owner.token.slice(-4)}`
        );
        void this.removeToken(client.token).catch((error: unknown) => this.emitError(error));
      })
      .catch((error: Error & { status?: number }) => {
        // Non-rate-limit 403 (e.g. ghs_ installation tokens): never resolvable, never deduplicated.
        // Anything else is transient: keep the token until a later refresh resolves it.
        if (error.status !== undefined) client.accountUnresolvable = true;
      })
      .finally(() => {
        client.accountPromise = undefined;
      });
  }

  private async destroyClient(client: (typeof this.clients)[number]): Promise<void> {
    const workers = [client.core, client.search, client.code_search, client.graphql];
    client.removed = true;
    for (const timer of client.refreshTimers) clearInterval(timer);
    this.cancelRefresh(client);
    this.cancelRefresh(client.accountLookup);

    // Leave the live worker lists synchronously so dispatch never sees a removed token.
    const cacheEntries: Array<[ProxyWorker[], ProxyWorker]> = [
      [this.workersByResource.core, client.core],
      [this.workersByResource.search, client.search],
      [this.workersByResource.code_search, client.code_search],
      [this.workersByResource.graphql, client.graphql]
    ];
    for (const [workersByResource, worker] of cacheEntries) {
      const workerIndex = workersByResource.indexOf(worker);
      if (workerIndex !== -1) workersByResource.splice(workerIndex, 1);
      worker.removeAllListeners();
    }

    const results = await Promise.allSettled([
      client.refreshPromise ?? Promise.resolve(),
      client.accountPromise ?? Promise.resolve(),
      ...workers.map((worker) => worker.destroy())
    ]);
    const errors = results
      .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
      .map((result) => result.reason);

    for (const resource of ['core', 'search', 'code_search', 'graphql'] as APIResources[]) {
      this.notifyDispatch(resource);
    }

    const error = disposalError(errors, 'Proxy token destruction failed');
    if (error) throw error;
  }

  removeToken(token: string): Promise<void> {
    if (this.destroyed) return this.destroyPromise ?? Promise.resolve();

    const index = this.clients.map((c) => c.token).indexOf(token);
    if (index === -1) return Promise.resolve();

    const client = this.clients.splice(index, 1)[0];
    client.removed = true;
    const removal = this.destroyClient(client);
    this.removals.add(removal);
    void removal.then(
      () => this.removals.delete(removal),
      () => this.removals.delete(removal)
    );
    return removal;
  }

  /** Queue sizes and one snapshot per token, for the live view and the summary log. */
  status(): RouterStatus {
    return {
      queues: {
        core: this.queues.core.size,
        search: this.queues.search.size,
        code_search: this.queues.code_search.size,
        graphql: this.queues.graphql.size
      },
      tokens: this.clients
        .filter((client) => !client.removed)
        .map((client) => client.core.status(client.account?.login))
    };
  }

  async refreshRateLimits(): Promise<void> {
    if (this.destroyed) return;

    const clients = [...this.clients];
    try {
      await Promise.all(clients.map((client) => this.refreshClient(client)));
    } catch (error) {
      if (!this.destroyed) this.emitError(error);
      throw error;
    }
    if (!this.destroyed) this.emit('ready');
  }

  get tokens(): string[] {
    return this.clients.map((client) => client.token);
  }

  destroy(): Promise<void> {
    if (this.destroyPromise) return this.destroyPromise;

    this.destroyed = true;
    this.clearDispatchTimers();

    const clients = this.clients.splice(0);
    const removals = [...this.removals];

    this.destroyPromise = (async () => {
      const errors: unknown[] = [];
      for (const queue of Object.values(this.queues)) {
        let work = queue.dequeue();
        while (work) {
          try {
            const context = (work.req as ExtendedRequest).proxyContext;
            context?.controller.abort();
            disposeUnreadRequest(work.req as ExtendedRequest);
            if (context) this.completeContext(context);
            terminateResponse(work.res);
          } catch (error) {
            errors.push(error);
          }
          work = queue.dequeue();
        }
      }

      for (const context of [...this.requestContexts]) {
        try {
          context.controller.abort();
          disposeUnreadRequest(context.req);
          terminateResponse(context.res);
        } catch (error) {
          errors.push(error);
        } finally {
          this.completeContext(context);
        }
      }

      const results = await Promise.allSettled([
        ...clients.map((client) => this.destroyClient(client)),
        ...removals
      ]);
      for (const result of results) {
        if (result.status === 'rejected') errors.push(result.reason);
      }

      try {
        await this.agent?.destroy();
      } catch (error) {
        errors.push(error);
      }

      for (const workers of Object.values(this.workersByResource)) workers.length = 0;
      this.removeAllListeners();

      const error = disposalError(errors, 'Proxy router destruction failed');
      if (error) throw error;
    })();

    return this.destroyPromise;
  }
}