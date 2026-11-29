/* Author: Hudson S. Borges */
import { createWriteStream, type WriteStream } from 'node:fs';

import chalk from 'chalk';

import type { RouterStatus, TokenCondition, TokenStatus } from './router.js';

/** From least to most severe: the summary lists states in this order, rows sort in reverse. */
const SEVERITY: TokenCondition[] = [
  'idle',
  'ok',
  'busy',
  'points',
  'cpu',
  'reserve',
  'paused',
  'disabled'
];
const MAX_EVENTS = 5;

const STATE_COLORS: Record<TokenCondition, (text: string) => string> = {
  idle: chalk.dim,
  ok: chalk.green,
  busy: chalk.cyan,
  points: chalk.yellow,
  cpu: chalk.yellow,
  reserve: chalk.yellow,
  paused: chalk.red,
  disabled: chalk.red.dim
};

type Column = {
  title: string;
  width: number;
  align: 'left' | 'right';
  cell: (token: TokenStatus, now: number) => string;
  color?: (token: TokenStatus, text: string) => string;
};

/** Time left until `at`, compact: 45s, 31m, 1h05m. */
function formatIn(at: number, now: number): string {
  const ms = at - now;
  if (ms <= 0) return 'now';
  if (ms < 60000) return `${Math.ceil(ms / 1000)}s`;
  if (ms <= 3600000) return `${Math.round(ms / 60000)}m`;
  const minutes = Math.round(ms / 60000);
  return `${Math.floor(minutes / 60)}h${`${minutes % 60}`.padStart(2, '0')}m`;
}

const total = (token: TokenStatus): number =>
  token.requests.ok + token.requests.clientError + token.requests.limited + token.requests.failed;

const COLUMNS: Column[] = [
  { title: 'TOKEN', width: 5, align: 'left', cell: (t) => t.token },
  { title: 'ACCOUNT', width: 16, align: 'left', cell: (t) => (t.login ?? '-').slice(0, 16) },
  {
    title: 'STATE',
    width: 12,
    align: 'left',
    cell: (t, now) => (t.until === undefined ? t.state : `${t.state} ${formatIn(t.until, now)}`),
    color: (t, text) => STATE_COLORS[t.state](text)
  },
  { title: 'FLIGHT', width: 6, align: 'right', cell: (t) => `${t.inFlight}` },
  { title: 'REQ/MIN', width: 7, align: 'right', cell: (t) => `${total(t)}` },
  { title: 'OK', width: 5, align: 'right', cell: (t) => `${t.requests.ok}` },
  { title: '4XX', width: 4, align: 'right', cell: (t) => `${t.requests.clientError}` },
  {
    title: '403/429',
    width: 7,
    align: 'right',
    cell: (t) => `${t.requests.limited}`,
    color: (t, text) => (t.requests.limited ? chalk.yellow(text) : text)
  },
  {
    title: 'FAIL',
    width: 4,
    align: 'right',
    cell: (t) => `${t.requests.failed}`,
    color: (t, text) => (t.requests.failed ? chalk.red(text) : text)
  },
  {
    title: 'CORE',
    width: 12,
    align: 'right',
    cell: (t, now) => `${t.core.remaining} (${formatIn(t.core.reset * 1000, now)})`
  },
  {
    title: 'GRAPHQL',
    width: 12,
    align: 'right',
    cell: (t, now) => `${t.graphql.remaining} (${formatIn(t.graphql.reset * 1000, now)})`
  },
  {
    title: 'CPU',
    width: 7,
    align: 'right',
    cell: (t) => `${Math.round(t.cpu.used / 1000)}/${Math.round(t.cpu.limit / 1000)}s`
  },
  { title: 'POINTS', width: 8, align: 'right', cell: (t) => `${t.points.used}/${t.points.limit}` }
];
const GAP = '  ';

function pad(text: string, column: Column): string {
  const cut = text.slice(0, column.width);
  return column.align === 'left' ? cut.padEnd(column.width) : cut.padStart(column.width);
}

/** Columns that fit `width`, in order; at least the first one. */
function fittingColumns(width: number): Column[] {
  const fitting: Column[] = [];
  let used = 0;
  for (const column of COLUMNS) {
    used += (fitting.length ? GAP.length : 0) + column.width;
    if (used > width && fitting.length) break;
    fitting.push(column);
  }
  return fitting;
}

/** "1 ok, 2 paused" in severity order, skipping empty states. */
function countStates(tokens: TokenStatus[]): string {
  return SEVERITY.map((state) => [state, tokens.filter((t) => t.state === state).length] as const)
    .filter(([, count]) => count > 0)
    .map(([state, count]) => `${count} ${state}`)
    .join(', ');
}

export type ViewOptions = {
  now: number;
  width: number;
  height: number;
  title: string;
  /** Formatted events, oldest first */
  events: string[];
};

/**
 * Render the live view: a header, one row per token and the latest events. Rows keep the pool
 * order; when they do not fit `height`, the most severe come first and the rest is summarised.
 * @param status - Router snapshot
 * @param options - Clock, terminal size, title and events
 * @returns The lines to draw, each at most `width` visible characters
 */
export function renderTokenView(status: RouterStatus, options: ViewOptions): string[] {
  const { now, width, height, title, events } = options;
  const { tokens, queues } = status;
  const columns = fittingColumns(width);
  const fit = (line: string): string => line.slice(0, width);

  const requests = tokens.reduce((sum, token) => sum + total(token), 0);
  const queueText = Object.entries(queues)
    .map(([resource, size]) => `${resource} ${size}`)
    .join(' ');
  const header = [
    chalk.bold(
      fit(
        `${title} · ${tokens.length} token${tokens.length === 1 ? '' : 's'}: ${countStates(tokens)} · ${requests} req/min · queues ${queueText}`
      )
    ),
    chalk.bold(columns.map((column) => pad(column.title, column)).join(GAP))
  ];

  const eventCount = Math.min(MAX_EVENTS, Math.max(0, height - 5));
  const footerEvents = eventCount ? events.slice(-eventCount) : [];
  const footer = footerEvents.length
    ? ['', chalk.bold('EVENTS'), ...footerEvents.map((event) => fit(event))]
    : [];

  const room = Math.max(1, height - header.length - footer.length);
  let shown = tokens;
  let rest: TokenStatus[] = [];
  if (tokens.length > room) {
    const sorted = [...tokens].sort(
      (a, b) => SEVERITY.indexOf(b.state) - SEVERITY.indexOf(a.state)
    );
    shown = sorted.slice(0, room - 1);
    rest = sorted.slice(room - 1);
  }

  const rows = shown.map((token) =>
    columns
      .map((column) => {
        const text = pad(column.cell(token, now), column);
        return column.color ? column.color(token, text) : text;
      })
      .join(GAP)
      .trimEnd()
  );
  if (rest.length) rows.push(fit(`… ${rest.length} more tokens: ${countStates(rest)}`));

  return [...header, ...rows, ...footer];
}

/** One line per token for the summary log: ISO time and key=value pairs. */
export function summaryLines(status: RouterStatus, now: number): string[] {
  const iso = (ms: number): string => new Date(ms).toISOString();
  return status.tokens.map((t) =>
    [
      iso(now),
      `token=${t.token}`,
      `login=${t.login ?? '-'}`,
      `state=${t.state}`,
      `until=${t.until === undefined ? '-' : iso(t.until)}`,
      `inflight=${t.inFlight}`,
      `req=${total(t)}`,
      `ok=${t.requests.ok}`,
      `4xx=${t.requests.clientError}`,
      `limited=${t.requests.limited}`,
      `failed=${t.requests.failed}`,
      `core=${t.core.remaining}`,
      `core_reset=${iso(t.core.reset * 1000)}`,
      `graphql=${t.graphql.remaining}`,
      `cpu=${(t.cpu.used / 1000).toFixed(1)}/${(t.cpu.limit / 1000).toFixed(1)}s`,
      `points=${t.points.used}/${t.points.limit}`
    ].join(' ')
  );
}

const flatten = (message: string): string => message.replace(/\s*\n\s*/g, ' ').trim();

/**
 * Live per-token view drawn in the terminal's alternate screen. It redraws every second, writing
 * only the lines that changed, and everything on resize (docker attach always sends one).
 */
export class LiveView {
  private readonly events: string[] = [];
  private previous: string[] = [];
  private timer?: NodeJS.Timeout;
  private readonly onResize = (): void => this.render(true);

  /**
   * @param stream - TTY to draw on
   * @param source - Snapshot of the router
   * @param title - First words of the header, e.g. the version and URL
   */
  constructor(
    private readonly stream: NodeJS.WriteStream,
    private readonly source: () => RouterStatus,
    private readonly title: string
  ) {}

  start(): void {
    this.stream.write('\x1b[?1049h\x1b[?25l');
    this.stream.on('resize', this.onResize);
    this.render(true);
    this.timer = setInterval(() => this.render(), 1000);
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
    this.stream.off('resize', this.onResize);
    this.stream.write('\x1b[?25h\x1b[?1049l');
  }

  /**
   * Show a warning or error in the footer, with its UTC time.
   * @param message - Event text; newlines are flattened
   */
  event(message: string): void {
    this.events.push(`${new Date().toISOString().slice(11, 19)} ${flatten(message)}`);
    if (this.events.length > MAX_EVENTS) this.events.shift();
  }

  private render(full = false): void {
    const lines = renderTokenView(this.source(), {
      now: Date.now(),
      // One column short: a full-width line leaves xterm in pending wrap, where \x1b[K eats a char.
      width: (this.stream.columns || 120) - 1,
      height: this.stream.rows || 40,
      title: this.title,
      events: this.events
    });
    let output = full ? '\x1b[2J' : '';
    lines.forEach((line, index) => {
      if (full || line !== this.previous[index]) output += `\x1b[${index + 1};1H${line}\x1b[K`;
    });
    if (!full && lines.length < this.previous.length) output += `\x1b[${lines.length + 1};1H\x1b[J`;
    this.previous = lines;
    if (output) this.stream.write(output);
  }
}

/**
 * Appends a per-token summary every minute, and every warning or error at once, to a file. A file
 * error (missing directory, full disk) is reported once and stops the log; the proxy keeps running.
 */
export class SummaryLog {
  private readonly file: WriteStream;
  private readonly timer: NodeJS.Timeout;
  private failed = false;

  /**
   * @param path - File to append to
   * @param source - Snapshot of the router
   * @param onError - Called once with the first file error
   */
  constructor(path: string, source: () => RouterStatus, onError?: (error: Error) => void) {
    this.file = createWriteStream(path, { flags: 'a' });
    this.file.on('error', (error) => {
      if (this.failed) return;
      this.failed = true;
      clearInterval(this.timer);
      onError?.(error);
    });
    this.timer = setInterval(() => {
      const lines = summaryLines(source(), Date.now());
      if (lines.length) this.write(`${lines.join('\n')}\n`);
    }, 60000);
  }

  private write(text: string): void {
    if (!this.failed) this.file.write(text);
  }

  /**
   * Append a warning or error.
   * @param level - Event level
   * @param message - Event text; newlines are flattened
   */
  event(level: 'warn' | 'error', message: string): void {
    this.write(`${new Date().toISOString()} ${level.toUpperCase()} ${flatten(message)}\n`);
  }

  /** Stop the summaries and flush the file. */
  stop(): Promise<void> {
    clearInterval(this.timer);
    if (this.failed || this.file.destroyed) return Promise.resolve();
    return new Promise((resolve) => this.file.end(resolve));
  }
}