import EventEmitter from 'node:events';
import { readFileSync } from 'node:fs';
import { stripVTControlCharacters } from 'node:util';

import { file } from 'tmp-promise';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { RouterStatus, TokenStatus } from './router.js';
import { LiveView, renderTokenView, SummaryLog, summaryLines } from './token-view.js';

const NOW = Date.UTC(2030, 0, 1, 12, 0, 0);

function token(overrides: Partial<TokenStatus> = {}): TokenStatus {
  return {
    token: 'risc',
    login: 'user-a',
    state: 'ok',
    inFlight: 7,
    requests: { ok: 180, clientError: 1, limited: 0, failed: 0 },
    core: { remaining: 2271, reset: NOW / 1000 + 31 * 60 },
    graphql: { remaining: 4500, reset: NOW / 1000 + 3600 },
    cpu: { used: 62000, limit: 81000 },
    points: { used: 181, limit: 810 },
    ...overrides
  };
}

function status(tokens: TokenStatus[]): RouterStatus {
  return { queues: { core: 0, search: 0, code_search: 0, graphql: 3 }, tokens };
}

const plain = (lines: string[]): string[] => lines.map((line) => stripVTControlCharacters(line));

describe('renderTokenView', () => {
  const tokens = [
    token(),
    token({ token: 'oM8v', login: 'user-b', state: 'paused', until: NOW + 4 * 60000, inFlight: 0 }),
    token({ token: 'EByQ', login: undefined, state: 'disabled', inFlight: 0 })
  ];

  test('a header with totals, column titles, then one row per token in pool order', () => {
    const lines = plain(
      renderTokenView(status(tokens), {
        now: NOW,
        width: 200,
        height: 40,
        title: 'gps',
        events: []
      })
    );
    expect(lines[0]).toBe(
      'gps · 3 tokens: 1 ok, 1 paused, 1 disabled · 543 req/min · queues core 0 search 0 code_search 0 graphql 3'
    );
    expect(lines[1].split(/\s+/)).toEqual([
      'TOKEN',
      'ACCOUNT',
      'STATE',
      'FLIGHT',
      'REQ/MIN',
      'OK',
      '4XX',
      '403/429',
      'FAIL',
      'CORE',
      'GRAPHQL',
      'CPU',
      'POINTS'
    ]);
    expect(lines[2].split(/\s{2,}/)).toEqual([
      'risc',
      'user-a',
      'ok',
      '7',
      '181',
      '180',
      '1',
      '0',
      '0',
      '2271 (31m)',
      '4500 (60m)',
      '62/81s',
      '181/810'
    ]);
    expect(lines[3]).toContain('paused 4m');
    expect(lines[4]).toMatch(/^EByQ\s+-\s+disabled/);
    expect(lines).toHaveLength(5);
  });

  test('latest events go in a footer, newest last', () => {
    const events = ['12:00:01 first', '12:00:02 second', '12:00:03 third'];
    const lines = plain(
      renderTokenView(status([token()]), { now: NOW, width: 200, height: 7, title: 'gps', events })
    );
    expect(lines.slice(-3)).toEqual(['EVENTS', '12:00:02 second', '12:00:03 third']);
  });

  test('a terminal too short for events shows none', () => {
    const lines = plain(
      renderTokenView(status([token()]), {
        now: NOW,
        width: 200,
        height: 5,
        title: 'gps',
        events: ['12:00:01 first']
      })
    );
    expect(lines).toHaveLength(3);
  });

  test('when the rows do not fit, the most severe tokens come first and the rest is summarised', () => {
    const many = [
      ...Array.from({ length: 5 }, (_, index) => token({ token: `ok0${index}` })),
      token({ token: 'busy', state: 'busy' }),
      token({ token: 'paus', state: 'paused', until: NOW + 60000 }),
      token({ token: 'resv', state: 'reserve', until: NOW + 120000 })
    ];
    const lines = plain(
      renderTokenView(status(many), { now: NOW, width: 200, height: 6, title: 'gps', events: [] })
    );
    expect(lines.slice(2).map((line) => line.split(/\s+/)[0])).toEqual([
      'paus',
      'resv',
      'busy',
      '…'
    ]);
    expect(lines[5]).toBe('… 5 more tokens: 5 ok');
  });

  test('columns that do not fit the width are dropped, rows are never wrapped', () => {
    const lines = plain(
      renderTokenView(status([token()]), {
        now: NOW,
        width: 60,
        height: 10,
        title: 'gps',
        events: []
      })
    );
    for (const line of lines.slice(1)) expect(line.length).toBeLessThanOrEqual(60);
    expect(lines[1]).toContain('REQ/MIN');
    expect(lines[1]).not.toContain('POINTS');
  });
});

describe('LiveView', () => {
  class FakeStream extends EventEmitter {
    columns = 200;
    rows = 20;
    output: string[] = [];
    write(chunk: string): boolean {
      this.output.push(chunk);
      return true;
    }
  }

  let stream: FakeStream;
  let current: RouterStatus;

  beforeEach(() => {
    vi.useFakeTimers({ now: NOW });
    stream = new FakeStream();
    current = status([token(), token({ token: 'oM8v' })]);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('redraws every second, writing only the rows that changed', () => {
    const view = new LiveView(stream as unknown as NodeJS.WriteStream, () => current, 'gps');
    view.start();
    expect(stream.output[0]).toContain('\x1b[?1049h');
    const first = stream.output.join('');
    expect(stripVTControlCharacters(first)).toContain('oM8v');

    stream.output.length = 0;
    current = status([token(), token({ token: 'oM8v', inFlight: 3 })]);
    vi.advanceTimersByTime(1000);
    const update = stream.output.join('');
    // Only the header (req/min unchanged, so not even that) and the oM8v row (line 4) change.
    expect(update).toContain('\x1b[4;1H');
    expect(update).not.toContain('\x1b[3;1H');

    stream.output.length = 0;
    vi.advanceTimersByTime(1000);
    expect(stream.output.join('')).toBe('');
    view.stop();
  });

  test('a resize (also sent by docker attach) clears and redraws everything', () => {
    const view = new LiveView(stream as unknown as NodeJS.WriteStream, () => current, 'gps');
    view.start();
    stream.output.length = 0;
    stream.emit('resize');
    const redraw = stream.output.join('');
    expect(redraw).toContain('\x1b[2J');
    expect(redraw).toContain('\x1b[1;1H');
    expect(redraw).toContain('\x1b[3;1H');
    view.stop();
  });

  test('events are timestamped, flattened to one line and shown in the footer', () => {
    const view = new LiveView(stream as unknown as NodeJS.WriteStream, () => current, 'gps');
    view.start();
    view.event('Token ending risc hit a rate limit;\npaused for 60s');
    vi.advanceTimersByTime(1000);
    expect(stripVTControlCharacters(stream.output.join(''))).toContain(
      '12:00:00 Token ending risc hit a rate limit; paused for 60s'
    );
    view.stop();
  });

  test('stop restores the cursor and the main screen, and stops redrawing', () => {
    const view = new LiveView(stream as unknown as NodeJS.WriteStream, () => current, 'gps');
    view.start();
    view.stop();
    expect(stream.output.at(-1)).toBe('\x1b[?25h\x1b[?1049l');
    stream.output.length = 0;
    vi.advanceTimersByTime(5000);
    stream.emit('resize');
    expect(stream.output).toEqual([]);
  });
});

describe('summary log', () => {
  test('summaryLines gives one grep-friendly line per token', () => {
    const lines = summaryLines(
      status([
        token(),
        token({ token: 'oM8v', login: undefined, state: 'paused', until: NOW + 60000 })
      ]),
      NOW
    );
    expect(lines).toEqual([
      '2030-01-01T12:00:00.000Z token=risc login=user-a state=ok until=- inflight=7 req=181 ok=180 4xx=1 limited=0 failed=0 core=2271 core_reset=2030-01-01T12:31:00.000Z graphql=4500 cpu=62.0/81.0s points=181/810',
      '2030-01-01T12:00:00.000Z token=oM8v login=- state=paused until=2030-01-01T12:01:00.000Z inflight=7 req=181 ok=180 4xx=1 limited=0 failed=0 core=2271 core_reset=2030-01-01T12:31:00.000Z graphql=4500 cpu=62.0/81.0s points=181/810'
    ]);
  });

  test('SummaryLog reports a file error once instead of crashing, and stops writing', async () => {
    const errors: string[] = [];
    const log = new SummaryLog(
      '/nonexistent-dir/summary.log',
      () => status([token()]),
      (error) => errors.push(error.message)
    );
    log.event('warn', 'first');
    await new Promise((resolve) => setTimeout(resolve, 50));
    log.event('warn', 'second');
    await log.stop();
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('ENOENT');
  });

  test('SummaryLog appends the summary every minute and every event at once', async () => {
    vi.useFakeTimers({ now: NOW });
    const { path, cleanup } = await file();
    try {
      const log = new SummaryLog(path, () => status([token()]));
      log.event('warn', 'Token ending risc hit a rate limit');
      vi.advanceTimersByTime(60000);
      await log.stop();
      const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
      expect(lines[0]).toBe('2030-01-01T12:00:00.000Z WARN Token ending risc hit a rate limit');
      expect(lines[1]).toMatch(/^2030-01-01T12:01:00.000Z token=risc /);
      expect(lines).toHaveLength(2);
    } finally {
      vi.useRealTimers();
      await cleanup();
    }
  });
});