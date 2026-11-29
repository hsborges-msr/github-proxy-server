/* Author: Hudson S. Borges */
import { type IncomingMessage, type ServerResponse, STATUS_CODES } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { brotliDecompressSync, constants, gunzipSync, inflateSync } from 'node:zlib';

import { type Dispatcher, request } from 'undici';

export type ProxyHeaderValue = string | string[];
export type ProxyResponseHeaders = Record<string, ProxyHeaderValue>;

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'proxy-connection'
]);

/** Bytes of a 403/429 body buffered for inspection; anything beyond is streamed unread. */
const ERROR_BODY_CAP = 64 * 1024;

/**
 * Decode a (possibly truncated) response body for inspection only, capped at ERROR_BODY_CAP
 * bytes of output; the bytes sent to the client stay as received.
 * @param body - Raw response bytes
 * @param encoding - Value of the content-encoding header
 * @returns The body as text, or the raw bytes as text when it cannot be decoded
 */
function decodeBody(body: Buffer, encoding: string | undefined): string {
  try {
    switch (encoding?.trim().toLowerCase()) {
      case 'gzip':
      case 'x-gzip':
        return gunzipSync(body, {
          finishFlush: constants.Z_SYNC_FLUSH,
          maxOutputLength: ERROR_BODY_CAP
        }).toString();
      case 'deflate':
        return inflateSync(body, {
          finishFlush: constants.Z_SYNC_FLUSH,
          maxOutputLength: ERROR_BODY_CAP
        }).toString();
      case 'br':
        return brotliDecompressSync(body, {
          finishFlush: constants.BROTLI_OPERATION_FLUSH,
          maxOutputLength: ERROR_BODY_CAP
        }).toString();
      default:
        return body.toString();
    }
  } catch {
    return body.toString();
  }
}

export interface ProxyClientOptions {
  target: string;
  timeout: number;
  maxRequestBodyBytes?: number;
  dispatcher?: Dispatcher;
}

export class PayloadTooLargeError extends Error {
  readonly code = 'PAYLOAD_TOO_LARGE';

  constructor() {
    super('Request body too large');
    this.name = 'PayloadTooLargeError';
  }
}

/**
 * Read the full request body into a buffer, rejecting bodies above the size limit
 * @param req - Incoming request whose body has not been consumed yet
 * @param maxBytes - Maximum accepted body size in bytes
 * @param signal - Aborts the read and removes the listeners
 */
export function readRequestBody(
  req: IncomingMessage,
  maxBytes: number,
  signal: AbortSignal
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const contentLength = req.headers['content-length'];
    const declaredLength = Array.isArray(contentLength)
      ? Number(contentLength[0])
      : contentLength === undefined
        ? undefined
        : Number(contentLength);
    const cleanup = (): void => {
      req.removeListener?.('data', onData);
      req.removeListener?.('end', onEnd);
      req.removeListener?.('error', onError);
      signal.removeEventListener('abort', onAbort);
    };
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size > maxBytes) {
        cleanup();
        req.resume?.();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    };

    if (declaredLength !== undefined && declaredLength > maxBytes) {
      reject(new PayloadTooLargeError());
      req.resume?.();
      return;
    }
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onAbort = (): void => {
      cleanup();
      reject(new DOMException('The operation was aborted', 'AbortError'));
    };

    if (signal.aborted) {
      onAbort();
      return;
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class InvalidRequestPathError extends Error {
  readonly code = 'INVALID_REQUEST_PATH';

  constructor() {
    super('Invalid request path');
    this.name = 'InvalidRequestPathError';
  }
}

// Origin-form only; a leading `//`, `/\` or their percent-encoded forms could name another host.
const UNSAFE_PATH_PREFIX = /^\/(?:[/\\]|%2f|%5c)/i;
const CONTROL_CHARACTERS = /[\x00-\x1f\x7f]/;

/**
 * Build the upstream URL from the target origin and the request path and query, so the request
 * can never choose the scheme, host, port or userinfo.
 * @param target - Upstream base URL (only its origin is used)
 * @param requestUrl - Raw request target from the incoming request
 * @returns The upstream URL, or undefined when the request target is not a safe origin-form path
 */
export function buildUpstreamUrl(target: string, requestUrl: string | undefined): URL | undefined {
  const path = requestUrl || '/';
  if (!path.startsWith('/') || UNSAFE_PATH_PREFIX.test(path) || CONTROL_CHARACTERS.test(path)) {
    return undefined;
  }
  const { origin } = new URL(target);
  try {
    const upstream = new URL(`${origin}${path}`);
    return upstream.origin === origin && !upstream.pathname.startsWith('//') ? upstream : undefined;
  } catch {
    return undefined;
  }
}

export class ProxyClient {
  private readonly target: string;
  private readonly timeout: number;
  private readonly maxRequestBodyBytes: number;
  private readonly dispatcher?: Dispatcher;

  constructor(options: ProxyClientOptions) {
    this.target = options.target;
    this.timeout = options.timeout;
    this.maxRequestBodyBytes = options.maxRequestBodyBytes ?? 1024 * 1024;
    this.dispatcher = options.dispatcher;
  }

  /**
   * Proxy an incoming HTTP request to the target server
   * @param req - Incoming request from Express
   * @param res - Outgoing response to Express client
   * @param options - Additional options for request modification
   */
  async proxy(
    req: IncomingMessage,
    res: ServerResponse,
    options?: {
      modifyHeaders?: (headers: Record<string, string>) => Record<string, string>;
      abortController?: AbortController;
      body?: Buffer;
      /** Buffer up to 64 KiB of 403/429 bodies and pass them, decoded, to onResponse */
      inspectErrorBodies?: boolean;
      /** Resolving to 'discard' drops the response: nothing is written to `res` */
      onResponse?: (data: {
        status: number;
        statusText: string;
        headers: ProxyResponseHeaders;
        body?: string;
      }) => void | 'discard' | Promise<void | 'discard'>;
    }
  ): Promise<void> {
    const controller = options?.abortController ?? new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeout);

    try {
      const targetUrl = buildUpstreamUrl(this.target, req.url);
      if (!targetUrl) throw new InvalidRequestPathError();

      // Copy headers from incoming request
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value !== undefined) {
          headers[key] = Array.isArray(value) ? value.join(', ') : value;
        }
      }

      const connectionTokens = this.connectionTokens(headers);
      const forwardedHost = headers.host || '';

      // Remove host header to avoid conflicts
      delete headers.host;

      // Apply header modifications if provided
      const filteredHeaders = this.filterHopByHopHeaders(headers, connectionTokens) as Record<
        string,
        string
      >;
      const modifiedHeaders = options?.modifyHeaders
        ? options.modifyHeaders(filteredHeaders)
        : filteredHeaders;

      // Do not trust inbound forwarded headers. The immediate connection is the only trusted hop
      // until a trusted proxy policy is configured at the application boundary.
      const socket = req.socket as IncomingMessage['socket'] & { encrypted?: boolean };
      const requestHeaders = this.filterHopByHopHeaders(
        modifiedHeaders,
        this.connectionTokens(modifiedHeaders)
      ) as Record<string, string>;
      delete requestHeaders.host;
      requestHeaders['x-forwarded-for'] = req.socket.remoteAddress || '';
      requestHeaders['x-forwarded-proto'] = socket.encrypted ? 'https' : 'http';
      requestHeaders['x-forwarded-host'] = forwardedHost;

      // Prepare request body if present (the router buffers it before queueing)
      let body = options?.body;
      if (body === undefined && req.method !== 'GET' && req.method !== 'HEAD') {
        body = await readRequestBody(req, this.maxRequestBodyBytes, controller.signal);
      }

      // undici.request neither decompresses nor follows redirects
      const response = await request(targetUrl, {
        method: req.method as Dispatcher.HttpMethod,
        headers: requestHeaders,
        body,
        signal: controller.signal,
        dispatcher: this.dispatcher
      });

      clearTimeout(timeoutId);

      try {
        const responseHeaders: ProxyResponseHeaders = {};
        for (const [key, value] of Object.entries(response.headers)) {
          if (value !== undefined) responseHeaders[key] = value;
        }
        const filteredResponseHeaders = this.filterHopByHopHeaders(
          responseHeaders,
          this.connectionTokens(responseHeaders)
        );
        const statusText = STATUS_CODES[response.statusCode] ?? '';

        let prefix: Buffer | undefined;
        let complete = false;
        let inspectedBody: string | undefined;
        if (
          options?.inspectErrorBodies &&
          (response.statusCode === 403 || response.statusCode === 429)
        ) {
          // destroyOnReturn: false lets the unread rest of an oversized body still be forwarded.
          const chunks: Buffer[] = [];
          let size = 0;
          complete = true;
          for await (const chunk of response.body.iterator({ destroyOnReturn: false })) {
            chunks.push(chunk);
            size += chunk.length;
            if (size >= ERROR_BODY_CAP) {
              complete = false;
              break;
            }
          }
          prefix = Buffer.concat(chunks);
          const encoding = filteredResponseHeaders['content-encoding'];
          // A single read may return more than the cap (Node coalesces buffered chunks).
          inspectedBody = decodeBody(
            prefix.subarray(0, ERROR_BODY_CAP),
            Array.isArray(encoding) ? encoding.join(',') : encoding
          );
        }

        // Call onResponse callback if provided (with mutable headers)
        if (options?.onResponse) {
          if (!this.canMutateResponse(res, controller.signal)) return;
          const action = await options.onResponse({
            status: response.statusCode,
            statusText,
            headers: filteredResponseHeaders,
            body: inspectedBody
          });
          if (action === 'discard') return;
        }

        if (!this.canMutateResponse(res, controller.signal)) return;
        res.statusCode = response.statusCode;
        res.statusMessage = statusText;

        // content-encoding/content-length are forwarded as received: the body is passed through
        for (const [key, value] of Object.entries(filteredResponseHeaders)) {
          if (!this.canMutateResponse(res, controller.signal)) return;
          res.setHeader(key, value);
        }

        if (!this.canWriteResponse(res, controller.signal)) return;
        if (prefix === undefined) {
          await pipeline(response.body, res, { signal: controller.signal });
        } else {
          const buffered = prefix;
          const rest = complete ? undefined : response.body;
          await pipeline(
            async function* () {
              if (buffered.length) yield buffered;
              if (rest) yield* rest;
            },
            res,
            { signal: controller.signal }
          );
        }
      } finally {
        if (!response.body.destroyed) response.body.destroy();
      }
    } catch (error) {
      clearTimeout(timeoutId);

      // Convert aborts to ETIMEDOUT; pipeline() reports them on a real ServerResponse as
      // ERR_STREAM_PREMATURE_CLOSE, so the signal is the source of truth.
      if (
        controller.signal.aborted ||
        (error as Error).name === 'AbortError' ||
        (error as Error).name === 'TimeoutError'
      ) {
        const timeoutError = new Error('ETIMEDOUT') as Error & { code: string };
        timeoutError.code = 'ETIMEDOUT';
        throw timeoutError;
      }

      throw error;
    }
  }

  private connectionTokens(headers: Record<string, ProxyHeaderValue>): Set<string> {
    const connection = headers.connection;
    const values =
      connection === undefined ? [] : Array.isArray(connection) ? connection : [connection];
    return new Set(
      values.flatMap((value) => value.split(',')).map((value) => value.trim().toLowerCase())
    );
  }

  private filterHopByHopHeaders(
    headers: Record<string, ProxyHeaderValue>,
    connectionTokens: Set<string>
  ): Record<string, ProxyHeaderValue> {
    return Object.fromEntries(
      Object.entries(headers).filter(([key]) => {
        const normalizedKey = key.toLowerCase();
        return !HOP_BY_HOP_HEADERS.has(normalizedKey) && !connectionTokens.has(normalizedKey);
      })
    );
  }

  private canWriteResponse(res: ServerResponse, signal: AbortSignal): boolean {
    if (signal.aborted) throw new DOMException('The operation was aborted', 'AbortError');
    return !res.destroyed && !res.writableEnded;
  }

  private canMutateResponse(res: ServerResponse, signal: AbortSignal): boolean {
    return this.canWriteResponse(res, signal) && !res.headersSent;
  }
}