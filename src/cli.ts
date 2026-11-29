#!/usr/bin/env node
/* Author: Hudson S. Borges */
import { isIPv4, isIPv6 } from 'node:net';
import { pathToFileURL } from 'node:url';

import chalk from 'chalk';
import { Command, Option } from 'commander';
import consola from 'consola';
import ip from 'ip';
import isNil from 'lodash/isNil.js';
import isObjectLike from 'lodash/isObjectLike.js';
import omit from 'lodash/omit.js';
import omitBy from 'lodash/omitBy.js';

import packageJson from '../package.json' with { type: 'json' };
import {
  parseExternalBaseUrl,
  parseMaxQueueDepthPerWorker,
  parseMaxRequestBodyBytes,
  parseMinRemaining,
  parsePort,
  parseQueueWaitTimeout,
  parseRequestLifetimeTimeout,
  parseRequestTimeout,
  parseSecondaryLimitFactor,
  parseTimeBudgetMultiplier
} from './router.js';
import { type CliOpts, concatTokens, createProxyServer, readTokensFile } from './server.js';
import { LiveView, SummaryLog } from './token-view.js';

export const PARTIAL_AUTHENTICATION_ERROR =
  'Authentication requires both username and password when configured.';

export function createAuthConfiguration(
  username: string | undefined,
  password: string | undefined
): CliOpts['auth'] {
  const hasUsername = username !== undefined;
  const hasPassword = password !== undefined;

  if (hasUsername !== hasPassword) {
    throw new Error(PARTIAL_AUTHENTICATION_ERROR);
  }

  return hasUsername && hasPassword ? { username, password } : undefined;
}

/**
 * Output of the CLI: the live per-token view, one line per request, or nothing.
 * @param mode - Requested mode; `auto` means the view on a TTY
 * @param silent - `--silent` disables any output
 * @param tty - Whether stdout is a terminal; the view needs one
 */
export function resolveLogMode(
  mode: 'auto' | 'top' | 'requests',
  silent: boolean,
  tty: boolean
): 'top' | 'requests' | 'none' {
  if (silent) return 'none';
  if (mode === 'requests') return 'requests';
  return tty ? 'top' : 'requests';
}

export const UNAUTHENTICATED_PUBLIC_HOST_ERROR =
  'Refusing to listen on a non-loopback address without proxy authentication. ' +
  'Configure --auth-username/--auth-password, bind --host to a loopback address, ' +
  'or pass --allow-unauthenticated.';

/**
 * Check whether a host only accepts connections from the local machine
 * @param host - Host name or IP address the server binds to
 */
export function isLoopbackHost(host: string): boolean {
  const address = host.toLowerCase().replace(/^::ffff:/, '');
  return (
    address === 'localhost' || address === '::1' || (isIPv4(address) && address.startsWith('127.'))
  );
}

export const INVALID_ALLOW_UNAUTHENTICATED_ERROR =
  'Invalid GPS_ALLOW_UNAUTHENTICATED value. Use true, 1, false, 0 or leave it empty.';

/**
 * Strictly parse the GPS_ALLOW_UNAUTHENTICATED environment variable
 * @param value - Raw environment variable value
 */
export function parseAllowUnauthenticatedEnv(value: string | undefined): boolean {
  return parseBooleanEnv('GPS_ALLOW_UNAUTHENTICATED', value);
}

/**
 * Strictly parse a boolean environment variable (true, 1, false, 0 or empty)
 * @param name - Environment variable name, used in the error message
 * @param value - Raw environment variable value
 */
export function parseBooleanEnv(name: string, value: string | undefined): boolean {
  const normalized = (value ?? '').trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0' || normalized === '') return false;
  throw new Error(`Invalid ${name} value. Use true, 1, false, 0 or leave it empty.`);
}

/**
 * Build the URL shown when the server starts, bracketing IPv6 literals
 * @param address - Host name or IP address
 * @param port - Listening port
 */
export function formatServerUrl(address: string, port: number): string {
  return `http://${isIPv6(address) ? `[${address}]` : address}:${port}`;
}

/**
 * Throw when the server would expose the token pool without authentication
 * @param host - Host name or IP address the server binds to
 * @param auth - Proxy authentication configuration, if any
 * @param allowUnauthenticated - Explicit opt-out of the authentication requirement
 */
export function assertListenAuthentication(
  host: string,
  auth: CliOpts['auth'],
  allowUnauthenticated: boolean
): void {
  if (!auth && !allowUnauthenticated && !isLoopbackHost(host)) {
    throw new Error(UNAUTHENTICATED_PUBLIC_HOST_ERROR);
  }
}

export function createCli(): Command {
  const program = new Command();

  return program
    .addOption(
      new Option('-p, --port [port]', 'Port to start the proxy server')
        .argParser(parsePort)
        .default(3000)
        .env('PORT')
    )
    .addOption(
      new Option('--host <host>', 'Host address to bind the proxy server')
        .default('0.0.0.0')
        .env('GPS_HOST')
    )
    .addOption(
      new Option('-t, --token [token]', 'GitHub token to be used')
        .argParser(concatTokens)
        .default([])
    )
    .addOption(
      new Option('--tokens [file]', 'File containing a list of tokens')
        .argParser(readTokensFile)
        .env('GPS_TOKENS_FILE')
    )
    .addOption(
      new Option('--request-timeout [timeout]', 'Request timeout (ms)')
        .argParser(parseRequestTimeout)
        .default(30000)
        .env('GPS_REQUEST_TIMEOUT')
    )
    .addOption(
      new Option('--min-remaining <number>', 'Stop using token on a minimum of')
        .argParser(parseMinRemaining)
        .default(100)
        .env('GPS_MIN_REMAINING')
    )
    .addOption(
      new Option('--max-request-body-bytes [bytes]', 'Maximum request body size (bytes)')
        .argParser(parseMaxRequestBodyBytes)
        .default(1024 * 1024)
        .env('GPS_MAX_REQUEST_BODY_BYTES')
    )
    .addOption(
      new Option('--max-queue-depth [depth]', 'Maximum queued requests per worker')
        .argParser(parseMaxQueueDepthPerWorker)
        .default(50)
        .env('GPS_MAX_QUEUE_DEPTH')
    )
    .addOption(
      new Option('--queue-wait-timeout [timeout]', 'Maximum queue wait (ms)')
        .argParser(parseQueueWaitTimeout)
        .default(30000)
        .env('GPS_QUEUE_WAIT_TIMEOUT')
    )
    .addOption(
      new Option('--request-lifetime-timeout [timeout]', 'Maximum request lifetime (ms)')
        .argParser(parseRequestLifetimeTimeout)
        .default(120000)
        .env('GPS_REQUEST_LIFETIME_TIMEOUT')
    )
    .addOption(
      new Option('--time-budget-multiplier [multiplier]', 'Time budget multiplier (>= 1.0)')
        .argParser(parseTimeBudgetMultiplier)
        .default(1)
        .env('GPS_TIME_BUDGET_MULTIPLIER')
    )
    .addOption(
      new Option(
        '--secondary-limit-factor [factor]',
        'Fraction of each GitHub secondary rate limit to use (0.1-1)'
      )
        .argParser(parseSecondaryLimitFactor)
        .default(0.9)
        .env('GPS_SECONDARY_LIMIT_FACTOR')
    )
    .addOption(
      new Option('--external-base-url <url>', 'Trusted external HTTP(S) base URL')
        .argParser(parseExternalBaseUrl)
        .env('GPS_EXTERNAL_BASE_URL')
    )
    .addOption(new Option('--silent', "Don't show request output").env('GPS_SILENT'))
    .addOption(
      new Option(
        '--log-mode <mode>',
        'Output: live per-token view (top), one line per request, or top on a TTY only'
      )
        .choices(['auto', 'top', 'requests'])
        .default('auto')
        .env('GPS_LOG_MODE')
    )
    .addOption(
      new Option(
        '--log-file <path>',
        'Append a per-token summary every minute, and every warning and error, to a file'
      ).env('GPS_LOG_FILE')
    )
    .addOption(
      new Option(
        '--no-override-authorization',
        'By default, the authorization header is overridden with a configured token'
      )
    )
    .addOption(
      new Option('--auth-username [username]', 'Proxy authentication username').env(
        'GPS_AUTH_USERNAME'
      )
    )
    .addOption(
      new Option('--auth-password [password]', 'Proxy authentication password').env(
        'GPS_AUTH_PASSWORD'
      )
    )
    .addOption(
      new Option(
        '--allow-unauthenticated',
        'Allow listening on non-loopback addresses without proxy authentication'
      ).env('GPS_ALLOW_UNAUTHENTICATED')
    )
    .addOption(
      new Option(
        '--allow-graphql-mutations',
        'Forward GraphQL mutations (one per token per second) instead of rejecting them'
      ).env('GPS_ALLOW_GRAPHQL_MUTATIONS')
    )
    .addOption(new Option('--no-status-monitor', 'Disable requests monitoring on /metrics'))
    .version(packageJson.version || '?', '-v, --version', 'output the current version')
    .action(async (options) => {
      let auth: CliOpts['auth'];
      try {
        auth = createAuthConfiguration(options.authUsername, options.authPassword);
      } catch (error) {
        consola.error(error instanceof Error ? error.message : PARTIAL_AUTHENTICATION_ERROR);
        process.exit(1);
      }

      try {
        // Commander enables boolean flags for any env value, so parse the env var strictly.
        const allowUnauthenticated =
          program.getOptionValueSource('allowUnauthenticated') === 'env'
            ? parseAllowUnauthenticatedEnv(process.env.GPS_ALLOW_UNAUTHENTICATED)
            : options.allowUnauthenticated === true;
        assertListenAuthentication(options.host, auth, allowUnauthenticated);
      } catch (error) {
        consola.error(error instanceof Error ? error.message : UNAUTHENTICATED_PUBLIC_HOST_ERROR);
        process.exit(1);
      }

      let allowGraphQLMutations: boolean;
      try {
        allowGraphQLMutations =
          program.getOptionValueSource('allowGraphqlMutations') === 'env'
            ? parseBooleanEnv(
                'GPS_ALLOW_GRAPHQL_MUTATIONS',
                process.env.GPS_ALLOW_GRAPHQL_MUTATIONS
              )
            : options.allowGraphqlMutations === true;
      } catch (error) {
        consola.error((error as Error).message);
        process.exit(1);
      }

      if (!options.token.length && !options.tokens?.length) {
        consola.info(`${program.helpInformation()}`);
        consola.error(`Arguments missing ("--token" or "--tokens" is mandatory).\n\n`);
        process.exit(1);
      }

      const tokens = [...options.token, ...(options.tokens || [])].reduce(
        (memo: string[], token: string) => concatTokens(token, memo),
        []
      );
      const port = parsePort(options.port);
      const requestTimeout = parseRequestTimeout(options.requestTimeout);
      const minRemaining = parseMinRemaining(options.minRemaining);
      const maxRequestBodyBytes = parseMaxRequestBodyBytes(options.maxRequestBodyBytes);
      const maxQueueDepthPerWorker = parseMaxQueueDepthPerWorker(options.maxQueueDepth);
      const queueWaitTimeout = parseQueueWaitTimeout(options.queueWaitTimeout);
      const requestLifetimeTimeout = parseRequestLifetimeTimeout(options.requestLifetimeTimeout);
      const timeBudgetMultiplier = parseTimeBudgetMultiplier(options.timeBudgetMultiplier);
      const secondaryLimitFactor = parseSecondaryLimitFactor(options.secondaryLimitFactor);
      const externalBaseUrl = parseExternalBaseUrl(options.externalBaseUrl);

      const logMode = resolveLogMode(options.logMode, !!options.silent, !!process.stdout.isTTY);
      if (options.logMode === 'top' && logMode === 'requests') {
        consola.warn('--log-mode top needs a terminal (TTY); showing one line per request instead');
      }

      const appOptions: CliOpts = {
        requestTimeout,
        // Request lines are only formatted for the requests mode.
        silent: logMode !== 'requests',
        overrideAuthorization: options.overrideAuthorization,
        tokens: tokens,
        minRemaining,
        maxRequestBodyBytes,
        maxQueueDepthPerWorker,
        queueWaitTimeout,
        requestLifetimeTimeout,
        timeBudgetMultiplier,
        secondaryLimitFactor,
        externalBaseUrl,
        allowGraphQLMutations,
        statusMonitor: options.statusMonitor,
        auth
      };

      const app = createProxyServer(appOptions);

      let liveView: LiveView | undefined;
      /** Leave the view (back to the main screen) so console messages stay visible. */
      const stopView = (): void => {
        liveView?.stop();
        liveView = undefined;
      };
      // Any exit, including a crash, must give the terminal back; TTY writes are synchronous.
      process.once('exit', stopView);

      const summaryLog = options.logFile
        ? new SummaryLog(
            options.logFile,
            () => app.status(),
            (error) => {
              const message = `Log file disabled: ${error.message}`;
              if (liveView) liveView.event(`ERROR ${message}`);
              else consola.error(message);
            }
          )
        : undefined;

      app
        .on('log', (data) => process.stdout.write(data.toString()))
        .on('warn', (message) => {
          summaryLog?.event('warn', message);
          if (liveView) liveView.event(message);
          else consola.warn(message);
        })
        .on('error', (error) => {
          const message = error instanceof Error ? error.message : String(error);
          summaryLog?.event('error', message);
          if (liveView) liveView.event(`ERROR ${message}`);
          else consola.error(error);
        });

      let startupReady = false;
      const server = app.listen({ host: options.host, port }, () => {
        if (!server.listening) return;
        startupReady = true;
        const address = ['0.0.0.0', '::'].includes(options.host) ? ip.address() : options.host;
        const host = formatServerUrl(address, port);
        consola.success(
          `Proxy server running on ${host} (tokens: ${chalk.greenBright(tokens.length)})`
        );

        function formatObject(object: Record<string, unknown>): string {
          return Object.entries(omitBy(object, (value) => isNil(value)))
            .sort((a: [string, unknown], b: [string, unknown]) => (a[0] > b[0] ? 1 : -1))
            .map(
              ([k, v]) =>
                `${k}: ${
                  isObjectLike(v)
                    ? `{ ${formatObject(v as Record<string, unknown>)} }`
                    : chalk.greenBright(v)
                }`
            )
            .join(', ');
        }

        consola.success(
          `${chalk.bold('Options')}: %s`,
          formatObject(omit(appOptions, ['token', 'tokens']))
        );

        if (logMode === 'top') {
          liveView = new LiveView(
            process.stdout,
            () => app.status(),
            `github-proxy-server ${packageJson.version} · ${host}`
          );
          liveView.start();
        }
      });

      const closeServer = (): Promise<void> => {
        return new Promise<void>((resolve, reject) => {
          server.close((error?: Error) => {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (error && code !== 'ERR_SERVER_NOT_RUNNING') {
              reject(error);
            } else {
              resolve();
            }
          });
        });
      };

      let shutdownPromise: Promise<void> | undefined;
      let handleSigterm: () => void;
      let handleSigint: () => void;

      const removeSignalHandlers = (): void => {
        process.off('SIGTERM', handleSigterm);
        process.off('SIGINT', handleSigint);
      };

      const dispose = async (exitCode: number, announce: boolean): Promise<void> => {
        stopView();
        // Start both operations before awaiting either so active requests can drain or abort.
        const serverClose = closeServer();
        const routerDestroy = app.destroy();
        const results = await Promise.allSettled([serverClose, routerDestroy, summaryLog?.stop()]);
        const errors = results
          .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
          .map((result) => result.reason);

        removeSignalHandlers();
        if (errors.length) {
          consola.error(new AggregateError(errors, 'Proxy server shutdown failed'));
          process.exit(1);
          return;
        }

        if (announce) consola.success('Server closed');
        process.exit(exitCode);
      };

      const shutdown = (): Promise<void> => {
        if (shutdownPromise) return shutdownPromise;

        shutdownPromise = dispose(0, true);

        return shutdownPromise;
      };

      const cleanupStartupFailure = async (startupError: Error): Promise<void> => {
        consola.error(startupError);
        if (!shutdownPromise) shutdownPromise = dispose(1, false);
        await shutdownPromise;
      };

      handleSigterm = (): void => {
        stopView();
        consola.info('SIGTERM signal received: closing HTTP server');
        void shutdown();
      };

      handleSigint = (): void => {
        stopView();
        consola.info('SIGINT signal received: closing HTTP server');
        void shutdown();
      };

      const handleServerError = (error: Error): void => {
        if (startupReady && server.listening) {
          if (liveView) liveView.event(`ERROR ${error.message}`);
          else consola.error(error);
          return;
        }
        void cleanupStartupFailure(error);
      };

      server.on('error', handleServerError);
      process.once('SIGTERM', handleSigterm);
      process.once('SIGINT', handleSigint);
    });
}

// parse arguments from command line
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  createCli().parse(process.argv);
}