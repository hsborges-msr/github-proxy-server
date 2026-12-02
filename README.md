# 🖥️ GitHub Proxy Server

[![CI](https://github.com/hsborges-msr/github-proxy-server/actions/workflows/ci.yml/badge.svg?branch=master)](https://github.com/hsborges-msr/github-proxy-server/actions/workflows/ci.yml)
[![Coverage Status](https://coveralls.io/repos/github/hsborges-msr/github-proxy-server/badge.svg)](https://coveralls.io/github/hsborges-msr/github-proxy-server)
[![GitHub version](https://badge.fury.io/gh/hsborges-msr%2Fgithub-proxy-server.svg)](https://badge.fury.io/gh/hsborges-msr%2Fgithub-proxy-server)
![GitHub](https://img.shields.io/github/license/hsborges-msr/github-proxy-server)

<br/>

> GitHub Proxy Server is a tool to support developers and researchers collecting massive amounts of data from the GitHub API (REST or GraphQL) by automatically managing access tokens and client requests to avoid triggering GitHub API abuse-detection mechanisms.

<br/>

**Why should I use it?** The GitHub API has a limited number of requests per client and implements several mechanisms to detect abuse. Thus, users must handle these restrictions in their applications. GitHub Proxy Server is a tool that abstracts these problems by means of a proxy server.

**When should I use it?** This tool is intended to be used by developers and researchers who need to perform massive data collection from public repositories using both REST and GraphQL APIs.

**When should I <ins>not</ins> use it?** If you need to deal with private information of users and repositories this tool is not for you (see [limitations section](#limitations)).

**Can I use it with other libs?** Yes, as long as they allow users to set up the proxy server as a base URL (see [samples](samples)).

**How it works?**

<p align="center">
  <img src="architecture.png" alt="GitHub Proxy Server" width="350px"/>
</p>
<p align="center">Proxy Server Architecture</p>

## Features

- Support for multiple access tokens

- Load balancing

- Rate limiter

- Proxy authentication (HTTP Basic Auth)

- Live per-token view (`top`) on a terminal, with an optional summary log file

- Customizable parameters

## Getting Started

First, you need to clone the repository:

```bash
git clone https://github.com/hsborges-msr/github-proxy-server.git
```

Node.js >=24 and Yarn 1.22.22 are required. Then, install dependencies, build files, and run the server:

```bash
yarn install --frozen-lockfile
yarn build
yarn start --help
```

You can also build and run the Docker image directly:

```bash
docker build -t github-proxy-server https://github.com/hsborges-msr/github-proxy-server.git#master
docker run --rm -it github-proxy-server --help
docker run --rm -p 3000:3000 -e GPS_AUTH_USERNAME=myuser -e GPS_AUTH_PASSWORD=mypass \
  github-proxy-server -t <access_token>
```

The container listens on `0.0.0.0`, so it refuses to start without proxy authentication. Pass
`--allow-unauthenticated` (or `GPS_ALLOW_UNAUTHENTICATED=true`) only when the port is reachable
exclusively by trusted clients.

## Usage

To use this tool you need to provide at least one GitHub access token:

```bash
github-proxy-server --host 127.0.0.1 -p 3000 -t <access_token>
```

Or provide a file with several access tokens (one per line):

```bash
github-proxy-server --host 127.0.0.1 -p 3000 --tokens <tokens.txt>
```

To accept remote clients, listen on all interfaces and enable proxy authentication (see below):

```bash
github-proxy-server -p 3000 --tokens <tokens.txt> --auth-username myuser --auth-password mypass
```

After that, just make the requests to <http://localhost:3000> instead of <https://api.github.com>. For example:

```bash
curl -s http://localhost:3000/users/hsborges-msr 2>&1
```

### Proxy Authentication

The server binds to `0.0.0.0` by default (`--host` or `GPS_HOST`). When it listens on a
non-loopback address, proxy authentication is **required**: the server exits with an error unless
credentials are configured or `--allow-unauthenticated` is passed. `GPS_ALLOW_UNAUTHENTICATED`
accepts only `true`/`1` (enable) or `false`/`0`/empty (disable), case-insensitive; any other value
aborts startup.
Loopback addresses (`127.0.0.0/8`, `::1`, `localhost`) do not require authentication:

```bash
github-proxy-server --host 127.0.0.1 -p 3000 -t <access_token>
```

Protect your proxy server with HTTP Basic Authentication:

```bash
github-proxy-server -p 3000 -t <access_token> --auth-username myuser --auth-password mypass
```

Or using environment variables:

```bash
GPS_AUTH_USERNAME=myuser GPS_AUTH_PASSWORD=mypass github-proxy-server -p 3000 -t <access_token>
```

Then make authenticated requests:

```bash
curl -s -u myuser:mypass http://localhost:3000/users/hsborges-msr 2>&1
```

**Note:** `/status` and `/status/` are small public health endpoints and return `{"status":"ok"}`.
Unknown `/status/*` paths return `404` and never fall through to the proxy. Detailed swagger-stats
monitoring, when enabled, is isolated under `/metrics` (`/metrics/stats` and `/metrics/metrics`)
and is protected by Basic Authentication whenever proxy authentication is configured. Monitoring
paths return `404` when disabled; similarly prefixed routes such as `/status-other` still require
authentication.

When the proxy is deployed behind a trusted public URL, set `--external-base-url` or
`GPS_EXTERNAL_BASE_URL` to an absolute `http://` or `https://` URL. Redirect and `Link` headers are
rewritten to that base; if it is omitted, upstream links are preserved unchanged and the untrusted
inbound `Host` header is never used for external URLs.

**PyGithub limitation:** The proxy preserves response bodies unchanged. PyGithub clients configured
with a custom `base_url` may therefore fail when paginating because GitHub API URLs embedded in
JSON responses still point to `api.github.com` ([Issue #18](https://github.com/hsborges-msr/github-proxy-server/issues/18)).
This behavior is intentional for transparent proxying; see the [PyGithub sample](samples/pygithub/README.md)
for a smoke test.

Request bodies are limited to 1 MiB by default and can be configured with
`--max-request-body-bytes` or `GPS_MAX_REQUEST_BODY_BYTES` (1–16 MiB). Each live worker contributes
50 queue slots by default; configure this with `--max-queue-depth` or `GPS_MAX_QUEUE_DEPTH`.
Queued requests expire after 30 seconds by default (`--queue-wait-timeout` or
`GPS_QUEUE_WAIT_TIMEOUT`), and the total request lifetime is limited to 120 seconds by default
(`--request-lifetime-timeout` or `GPS_REQUEST_LIFETIME_TIMEOUT`). Body overflow returns `413`, a
full queue returns `503` with `Retry-After: 1`, and queue/lifetime expiry returns `504`.

### Deployment and TLS

The server listens for plain HTTP and binds to all interfaces by default when started by the CLI. Do not expose
that listener directly to an untrusted network: Basic Authentication credentials and proxied traffic
are not encrypted by this process. Put the server behind a trusted HTTPS/TLS termination boundary
when credentials or traffic cross an untrusted network. A local or private-network Docker health
check may continue to use `http://localhost:3000/status`; external health checks should use the
trusted HTTPS endpoint.

### Live per-token view

When stdout is a terminal (`--log-mode auto`, the default), the proxy shows a live view instead of
one line per request. It is redrawn every second in the terminal's alternate screen:

```
github-proxy-server 13.3.0 · http://10.0.0.5:3000 · 34 tokens: 30 ok, 2 busy, 1 paused, 1 disabled · 4140 req/min · queues core 0 search 0 code_search 0 graphql 3
TOKEN  ACCOUNT           STATE         FLIGHT  REQ/MIN     OK   4XX  403/429  FAIL          CORE       GRAPHQL      CPU    POINTS
risc   user-a            ok                 7      181    180     1        0     0    2271 (31m)    4500 (60m)   62/81s   181/810
oM8v   user-b            paused 4m          0        0      0     0       12     0       0 (12m)    4980 (60m)    0/81s     0/810

EVENTS
12:00:03 Token ending oM8v hit a rate limit; paused for 300s
```

- **STATE** says why a token is (not) working, most severe first: `disabled` (revoked), `paused`
  (rate-limit error, with the time left), `reserve` (at `--min-remaining` until the reset), `cpu` or
  `points` (secondary-limit budget used up), `busy` (all its slots in flight), `ok` or `idle` (no
  requests in the last minute). It covers the core (REST) bucket and the token-wide limits; the GraphQL
  quota shows in its own column.
- A token that answers HTTP 401 is `disabled` at once. The 15-minute `/rate_limit` refresh keeps
  probing it and re-enables it when the probe succeeds, since GitHub sometimes answers 401 for valid
  tokens. After 4 consecutive 401s (requests or probes, about 1 hour) the token is removed from the
  pool; a successful proxied request resets the count.
- **FLIGHT** counts the token's requests in flight across all resources. **REQ/MIN**, **OK** (2xx/3xx),
  **4XX**, **403/429** and **FAIL** (5xx, timeouts, connection errors) cover the last 60 seconds.
- **CORE** and **GRAPHQL** show the remaining quota with the time to its reset. **CPU** and
  **POINTS** show the last minute against the secondary-limit budgets.
- Warnings and errors go to the **EVENTS** footer (UTC time). Rows keep the pool order; if they do
  not fit the terminal, the most severe come first and the rest is summarised in one line.

`--log-mode top` forces the view and `--log-mode requests` the per-request lines. Without a
terminal (e.g. a container without a TTY, or output piped to a file), `auto` keeps the per-request
lines. To see the view in Docker, enable a TTY (`docker run -t`, or `tty: true` in Compose) and
attach with `docker attach --no-stdin <container>`. Ctrl+C then closes only your view, and the
proxy keeps running. With a TTY, `docker logs` stores the redraw frames rather than readable lines;
`--log-file <path>` (`GPS_LOG_FILE`, disabled by default) keeps a readable history: one
`key=value` line per token every minute, plus every warning and error, appended to the file.

For more information, use the option `--help`.

```bash
Usage: cli [options]

Options:
  -p, --port [port]                      Port to start the proxy server (default: 3000, env: PORT)
  --host <host>                          Host address to bind the proxy server (default: "0.0.0.0", env: GPS_HOST)
  -t, --token [token]                    GitHub token to be used (default: [])
  --tokens [file]                        File containing a list of tokens (env: GPS_TOKENS_FILE)
  --request-timeout [timeout]            Request timeout (ms) (default: 30000, env: GPS_REQUEST_TIMEOUT)
  --min-remaining <number>               Stop using token on a minimum of (default: 100, env: GPS_MIN_REMAINING)
  --max-request-body-bytes [bytes]       Maximum request body size (bytes) (default: 1048576, env: GPS_MAX_REQUEST_BODY_BYTES)
  --max-queue-depth [depth]              Maximum queued requests per worker (default: 50, env: GPS_MAX_QUEUE_DEPTH)
  --queue-wait-timeout [timeout]         Maximum queue wait (ms) (default: 30000, env: GPS_QUEUE_WAIT_TIMEOUT)
  --request-lifetime-timeout [timeout]   Maximum request lifetime (ms) (default: 120000, env: GPS_REQUEST_LIFETIME_TIMEOUT)
  --time-budget-multiplier [multiplier]  Time budget multiplier (>= 1.0) (default: 1, env: GPS_TIME_BUDGET_MULTIPLIER)
  --secondary-limit-factor [factor]      Fraction of each GitHub secondary rate limit to use (0.1-1) (default: 0.9, env: GPS_SECONDARY_LIMIT_FACTOR)
  --external-base-url <url>              Trusted external HTTP(S) base URL (env: GPS_EXTERNAL_BASE_URL)
  --silent                               Don't show request output (env: GPS_SILENT)
  --log-mode <mode>                      Output: live per-token view (top), one line per request, or top on a TTY only (choices: "auto", "top", "requests", default: "auto", env: GPS_LOG_MODE)
  --log-file <path>                      Append a per-token summary every minute, and every warning and error, to a file (env: GPS_LOG_FILE)
  --no-override-authorization            By default, the authorization header is overridden with a configured token
  --auth-username [username]             Proxy authentication username (env: GPS_AUTH_USERNAME)
  --auth-password [password]             Proxy authentication password (env: GPS_AUTH_PASSWORD)
  --allow-unauthenticated                Allow listening on non-loopback addresses without proxy authentication (env: GPS_ALLOW_UNAUTHENTICATED)
  --allow-graphql-mutations              Forward GraphQL mutations (one per token per second) instead of rejecting them (env: GPS_ALLOW_GRAPHQL_MUTATIONS)
  --no-status-monitor                    Disable requests monitoring on /metrics
  -v, --version                          output the current version
  -h, --help                             display help for command
```

## Limitations

GitHub Proxy Server was primarily intended to support massive data collection from public repositories and users. For this purpose, we use a pool of access tokens to proxy requests to GitHub servers. Requests are routed to a per-resource FIFO queue, then an event-driven dispatcher assigns each one to a token that can take it now (concurrency, CPU and points budgets, rate-limit reserve). Among those, it samples two at random and picks the one whose account has fewer requests in flight, then the one with more quota left above the reserve. Load spreads over every token with quota instead of running a few accounts at their limits.

`--min-remaining` is a reserve of each token's primary rate limit that the proxy never spends on
its own. Each request holds its cost while in flight: 1 for REST, or for GraphQL an upper bound
from GitHub's formula (one request per connection page, divided by 100, minimum 1). A request is
sent only if the estimated remaining, minus everything in flight and its own cost, stays at or
above the reserve. Under load GitHub reports more than one counter for the same account, each
with its own reset (and `/rate_limit` reports the reset 1s later than regular responses), so the
proxy keeps the lowest remaining of each reset that has not passed and follows the lowest of
them. A counter's estimate can only go down, so late or out-of-order responses cannot raise it.
Reset times are compared against GitHub's clock (from the `Date` header). Once a window has passed with the token at its reserve, one probe request at a time
learns the new window, backing off from 1s up to 60s while probes still see the old window.
GraphQL queries costing more than the limit minus the reserve are rejected with `422`, and
cheaper queries are not held behind a query that waits for quota. Other apps that use the same account are outside the proxy's control,
and the reserve has to absorb them. Size it at least at the worker concurrency (10 for
core/GraphQL) plus the external usage you expect between two responses. Search buckets cap the
reserve at 10% of their limit.

GitHub's rate-limit headers do not always match what it enforces, so the proxy also reacts to
the errors themselves. A `429`, or a `403` with `Retry-After`, `x-ratelimit-remaining: 0` or a
"rate limit" message, pauses the pool token (for `Retry-After`, otherwise with a backoff from 60s
up to 15 minutes; `remaining: 0` waits for the reset) and the request is retried on another
token, up to 3 attempts in total. After that, the last response is forwarded unchanged. Each
`403`/`429` logs a warning with the token's last 4 characters, the rate-limit headers,
`x-github-request-id` and the first 500 characters of the body. Requests that carry their own
`Authorization` are never retried.

The proxy also keeps each token under GitHub's
[secondary rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api#about-secondary-rate-limits),
scaled by `--secondary-limit-factor` (`GPS_SECONDARY_LIMIT_FACTOR`, default `0.9`, from `0.1` to
`1`). The factor is applied once to every limit; with the default:

| Limit (per token, i.e. per account) | GitHub | Proxy (default) |
|---|---|---|
| Requests in flight, all resources | 100 | 90 (the workers allow at most 22 anyway) |
| REST points per minute (`GET` 1, other methods 5) | 900 | 810 |
| GraphQL points per minute (query 1, mutation 5) | 2,000 | 1,800 |
| CPU time per 60 s, measured as upstream response time | 90 s | 81 s |
| ...of which GraphQL | 60 s | 54 s |
| Content-creating requests per minute / per hour | 80 / 500 | 72 / 450 |

GitHub does not say which requests create content, so every write counts: GraphQL mutations
(REST writes are rejected below). `--time-budget-multiplier` only scales the CPU budgets, to
account for response time that is not GitHub CPU time: the CPU budget is
`90 s × factor × multiplier`. Points, concurrency and content limits ignore the multiplier.
These windows belong to the token: a token added at runtime (programmatic API) to replace a
disabled token of the same account starts with empty windows.

Write requests are rejected with `405`: REST `POST`/`PATCH`/`PUT`/`DELETE` and, by default,
`POST /graphql` documents whose selected operation is a mutation (`{ "message": "GraphQL mutations
are not supported" }`). Batched GraphQL arrays and documents with several operations but no
matching `operationName` are treated as mutations. Pass `--allow-graphql-mutations` (or
`GPS_ALLOW_GRAPHQL_MUTATIONS=true`) to forward mutations; they then run one at a time per token,
at least one second apart, as GitHub recommends. Queries are not delayed.

When a pool token would be injected, authenticated-user endpoints are rejected with `403`
(`{ "message": "Authenticated-user endpoints are not available through the proxy" }`): REST
`/user` and `/user/...` (public `/users/...` and `/user/{account_id}` are unaffected) and `POST /graphql` documents whose
selected operation selects `viewer` at any depth, including through fragments and aliases. They
would otherwise expose the identity and private data of whichever token owner was selected.
Requests carrying the client's own `Authorization` header with `--no-override-authorization` are
not affected.

Besides that, **we do not perform any other verification on clients' requests, which may imply security issues for users who provided their tokens**.

To mitigate this problem, you can:

- Keep proxy authentication enabled (`--auth-username` and `--auth-password`, required on non-loopback hosts) to restrict access to authorized clients only
- Ensure that your access tokens are generated using only the necessary scopes (e.g., _public_repo_, _read:user_, etc.)
- Restrict network access to the proxy server only to users that you trust

## Integrations

As mentioned, this tool can be used with several other libraries. You can find several examples in the [samples](samples) folder.

## Contributing

Pull requests are welcome. For major changes, please open an issue first to discuss what you would like to change.

### Development checks

Use Yarn 1.22.22 with Node.js >=24:

```bash
yarn install --frozen-lockfile
yarn test
yarn lint
npx tsc --noEmit
yarn build
```

The `.husky/pre-commit` hook runs `yarn lint` and `yarn build` automatically. Biome intentionally
enables only the current limited `noConsole` and `noExplicitAny` checks; other recommended rules
are not enabled by this project.

## Citation

If you use GitHub Proxy Server in your research, please cite our paper published at SBES 2022 ([DOI: 10.1145/3555228.3555276](https://doi.org/10.1145/3555228.3555276)):

> Hudson Silva Borges and Marco Tulio Valente. 2022. GitHub Proxy Server: A tool for supporting massive data collection on GitHub. In _Proceedings of the XXXVI Brazilian Symposium on Software Engineering (SBES '22)_. ACM, New York, NY, USA, 370–375. https://doi.org/10.1145/3555228.3555276

```bibtex
@inproceedings{borges2022githubproxyserver,
  author    = {Borges, Hudson Silva and Valente, Marco Tulio},
  title     = {GitHub Proxy Server: A tool for supporting massive data collection on GitHub},
  booktitle = {Proceedings of the XXXVI Brazilian Symposium on Software Engineering},
  series    = {SBES '22},
  year      = {2022},
  pages     = {370--375},
  publisher = {Association for Computing Machinery},
  address   = {New York, NY, USA},
  doi       = {10.1145/3555228.3555276},
  url       = {https://doi.org/10.1145/3555228.3555276}
}
```

Citation metadata is also available in [`CITATION.cff`](CITATION.cff). GitHub uses it to show a "Cite this repository" button.

## License

[MIT](https://choosealicense.com/licenses/mit/)