# Changelog

All notable changes to this project will be documented in this file. See [standard-version](https://github.com/conventional-changelog/standard-version) for commit guidelines.

### [13.3.1](https://github.com/hsborges-msr/github-proxy-server/compare/v13.3.0...v13.3.1) (2026-12-02)


### Bug Fixes

* **router:** re-enable tokens after a transient 401 ([#66](https://github.com/hsborges-msr/github-proxy-server/issues/66)) ([ca403e2](https://github.com/hsborges-msr/github-proxy-server/commit/ca403e23d3a8b3af5dc5d9809dc9acbe13cc6cd3)), closes [#65](https://github.com/hsborges-msr/github-proxy-server/issues/65)

## [13.3.0](https://github.com/hsborges-msr/github-proxy-server/compare/v13.2.0...v13.3.0) (2026-11-29)


### Features

* **cli:** live per-token view (top) on a TTY and an optional summary log file ([#64](https://github.com/hsborges-msr/github-proxy-server/issues/64)) ([f6b8ac7](https://github.com/hsborges-msr/github-proxy-server/commit/f6b8ac7b7ab224fa63833eb79ec8cb561b74935d)), closes [#63](https://github.com/hsborges-msr/github-proxy-server/issues/63)

## [13.2.0](https://github.com/hsborges-msr/github-proxy-server/compare/v13.1.0...v13.2.0) (2026-11-29)


### Features

* **router:** pick tokens by two random choices instead of earliest reset ([#62](https://github.com/hsborges-msr/github-proxy-server/issues/62)) ([8c160d8](https://github.com/hsborges-msr/github-proxy-server/commit/8c160d8078331171acd67c40aa3ef4d91d6915ae)), closes [#61](https://github.com/hsborges-msr/github-proxy-server/issues/61)

## [13.1.0](https://github.com/hsborges-msr/github-proxy-server/compare/v13.0.6...v13.1.0) (2026-11-29)


### Features

* **router:** cap every secondary rate limit at a configurable factor ([#60](https://github.com/hsborges-msr/github-proxy-server/issues/60)) ([7b70669](https://github.com/hsborges-msr/github-proxy-server/commit/7b70669585571f77d3bd280954d428283669d454)), closes [#59](https://github.com/hsborges-msr/github-proxy-server/issues/59)

### [13.0.6](https://github.com/hsborges-msr/github-proxy-server/compare/v13.0.5...v13.0.6) (2026-11-29)


### Bug Fixes

* **router:** track every live primary rate-limit counter ([#58](https://github.com/hsborges-msr/github-proxy-server/issues/58)) ([8484216](https://github.com/hsborges-msr/github-proxy-server/commit/8484216d435689d7d1c1462e7fbd5d3dd2bc552f)), closes [#57](https://github.com/hsborges-msr/github-proxy-server/issues/57)

### [13.0.5](https://github.com/hsborges-msr/github-proxy-server/compare/v13.0.4...v13.0.5) (2026-11-29)


### Bug Fixes

* **docker:** restore the /metrics dashboard in the bundled image ([75686cf](https://github.com/hsborges-msr/github-proxy-server/commit/75686cfc26dc1fa5c20e4603ac083c228668e16f))

### [13.0.4](https://github.com/hsborges-msr/github-proxy-server/compare/v13.0.3...v13.0.4) (2026-11-29)


### Bug Fixes

* **docker:** ship a single bundled file on plain alpine ([c8dc3b0](https://github.com/hsborges-msr/github-proxy-server/commit/c8dc3b05d2837768986ddbfbdbfdca9791a250be))

### [13.0.3](https://github.com/hsborges-msr/github-proxy-server/compare/v13.0.2...v13.0.3) (2026-11-29)


### Bug Fixes

* **proxy-client:** cap the inspected 403/429 body at exactly 64 KiB ([53def13](https://github.com/hsborges-msr/github-proxy-server/commit/53def13c82ec0f393a757d858bcf89906c477673)), closes [#55](https://github.com/hsborges-msr/github-proxy-server/issues/55)
* **router:** back off on remaining=0 without a future reset of this bucket ([c73c1ba](https://github.com/hsborges-msr/github-proxy-server/commit/c73c1ba90c5a5d39a5d54764ea98c3ad31c66e1a)), closes [#55](https://github.com/hsborges-msr/github-proxy-server/issues/55)
* **router:** retry rate-limit 403/429 on another token ([9668879](https://github.com/hsborges-msr/github-proxy-server/commit/96688792a49b600d4a0d3c6a13599a36b2560500)), closes [#55](https://github.com/hsborges-msr/github-proxy-server/issues/55)

### [13.0.2](https://github.com/hsborges-msr/github-proxy-server/compare/v13.0.1...v13.0.2) (2026-11-29)


### Bug Fixes

* **router:** address review of the minRemaining reserve ([f58680a](https://github.com/hsborges-msr/github-proxy-server/commit/f58680a0d9e37925b3cee21700e9d0ab1b52df9c)), closes [#53](https://github.com/hsborges-msr/github-proxy-server/issues/53)
* **router:** guarantee the minRemaining reserve ([05224de](https://github.com/hsborges-msr/github-proxy-server/commit/05224de3f089744ffe5f5ed4920a6cbc6548295f)), closes [#53](https://github.com/hsborges-msr/github-proxy-server/issues/53)

### [13.0.1](https://github.com/hsborges-msr/github-proxy-server/compare/v13.0.0...v13.0.1) (2026-11-29)


### Bug Fixes

* **router:** forward the public GET /user/{account_id} lookup ([#52](https://github.com/hsborges-msr/github-proxy-server/issues/52)) ([01e3ae7](https://github.com/hsborges-msr/github-proxy-server/commit/01e3ae7fd0ad3053627adb594cffae30c902bb86)), closes [#51](https://github.com/hsborges-msr/github-proxy-server/issues/51)

## [13.0.0](https://github.com/hsborges-msr/github-proxy-server/compare/v12.2.0...v13.0.0) (2026-11-28)


### ⚠ BREAKING CHANGES

* **router:** /user, /user/* and GraphQL viewer requests are rejected
with 403 when the proxy injects a pool token.
* **router:** GraphQL mutations are rejected with 405 unless
--allow-graphql-mutations is passed.
* **cli:** the CLI now exits with an error when it would listen on a
non-loopback address (including the default 0.0.0.0) without proxy
authentication. Configure --auth-username/--auth-password, bind --host to a
loopback address, or pass --allow-unauthenticated to keep the old behavior.

### Features

* **cli:** require authentication when listening outside loopback ([02f874e](https://github.com/hsborges-msr/github-proxy-server/commit/02f874e10de25ccd18b2a7dfb71e8dd1d3c7e8fe)), closes [#27](https://github.com/hsborges-msr/github-proxy-server/issues/27)
* **proxy:** harden routing and packaging ([6633888](https://github.com/hsborges-msr/github-proxy-server/commit/6633888ef75eb66fcebb2556fa7a4af09579567c))
* **router:** block authenticated-user endpoints for pool tokens ([d0dee88](https://github.com/hsborges-msr/github-proxy-server/commit/d0dee888793f91d0680981a500b845a726bc9700)), closes [#45](https://github.com/hsborges-msr/github-proxy-server/issues/45)
* **router:** reject GraphQL mutations by default ([03e0d9e](https://github.com/hsborges-msr/github-proxy-server/commit/03e0d9e822fa598b199a0dbd30743923f2da67d5)), closes [#29](https://github.com/hsborges-msr/github-proxy-server/issues/29)


### Bug Fixes

* **auth:** reject partial credentials ([d1405a2](https://github.com/hsborges-msr/github-proxy-server/commit/d1405a277f4dd8880d96295b10f6ec8a5b619a7f))
* **cli:** parse GPS_ALLOW_UNAUTHENTICATED strictly and bracket IPv6 URLs ([61376f8](https://github.com/hsborges-msr/github-proxy-server/commit/61376f8b92ca3c2b02f6991bc27f647eea6d019e)), closes [#27](https://github.com/hsborges-msr/github-proxy-server/issues/27)
* **config:** validate runtime options ([6d7815f](https://github.com/hsborges-msr/github-proxy-server/commit/6d7815fbd02fbb10f5f000926fdfd04b0dda91b9))
* **lifecycle:** close router resources ([e35ee73](https://github.com/hsborges-msr/github-proxy-server/commit/e35ee7373e616047cdd17eb4264658d9c6ccf0d1))
* **monitoring:** isolate public health endpoint ([7646ea5](https://github.com/hsborges-msr/github-proxy-server/commit/7646ea560bf9f1ccbf9b117f0869d8e17d80e2b8))
* **proxy:** address review of transport changes ([e0a83d1](https://github.com/hsborges-msr/github-proxy-server/commit/e0a83d1f58470f84a8a11e9e937af1075945f378))
* **proxy:** bound request lifetime and queueing ([6882049](https://github.com/hsborges-msr/github-proxy-server/commit/68820499ff873f0420c5876c699c1f66b9e0367b))
* **proxy:** clean redirected drain listeners ([979fc61](https://github.com/hsborges-msr/github-proxy-server/commit/979fc611754f41a96c04fe11b4cca1a35b708988))
* **proxy:** enforce HTTP forwarding semantics ([767cbdf](https://github.com/hsborges-msr/github-proxy-server/commit/767cbdf05c1843fa96d69f0f3582c776815f1cf9))
* **proxy:** make cancellation state-aware ([8cc0623](https://github.com/hsborges-msr/github-proxy-server/commit/8cc06238f696ed45175dd7d9397c90f6a814ec3b))
* **proxy:** pin upstream requests to the GitHub API origin ([0654046](https://github.com/hsborges-msr/github-proxy-server/commit/06540463de1ae2954fd0551f7853d960db337ba7)), closes [#48](https://github.com/hsborges-msr/github-proxy-server/issues/48)
* **proxy:** reject control characters in request targets ([19d4882](https://github.com/hsborges-msr/github-proxy-server/commit/19d4882c12e362520644104ad85de919e0ea4b24)), closes [#48](https://github.com/hsborges-msr/github-proxy-server/issues/48)
* **rate-limit:** harden refresh lifecycle ([b3a3f70](https://github.com/hsborges-msr/github-proxy-server/commit/b3a3f700fd0cb61d462e503fcf3993b6b97a2d52))
* **router:** address review findings on secondary limits and disabled tokens ([0858855](https://github.com/hsborges-msr/github-proxy-server/commit/0858855a6f370a1defead54b8b57b4389e628391)), closes [#24](https://github.com/hsborges-msr/github-proxy-server/issues/24) [#25](https://github.com/hsborges-msr/github-proxy-server/issues/25)
* **router:** address review of account lookup on PR [#43](https://github.com/hsborges-msr/github-proxy-server/issues/43) ([37faeec](https://github.com/hsborges-msr/github-proxy-server/commit/37faeecddedabf9b4afc4d9769bd9c5005354fb8)), closes [#25](https://github.com/hsborges-msr/github-proxy-server/issues/25) [#38](https://github.com/hsborges-msr/github-proxy-server/issues/38)
* **router:** address review of GraphQL and authenticated-user policy ([b818c6b](https://github.com/hsborges-msr/github-proxy-server/commit/b818c6b86ccfc38da1607af75bb4f669abe95a41)), closes [#29](https://github.com/hsborges-msr/github-proxy-server/issues/29) [#45](https://github.com/hsborges-msr/github-proxy-server/issues/45)
* **router:** address review of per-token budget and points ([6dcd55c](https://github.com/hsborges-msr/github-proxy-server/commit/6dcd55c0c4295cbfb7f66aa39698b6c00a788f09)), closes [#30](https://github.com/hsborges-msr/github-proxy-server/issues/30) [#31](https://github.com/hsborges-msr/github-proxy-server/issues/31)
* **router:** comply with GitHub secondary limits, revoked tokens and per-resource buckets ([e5dfe6d](https://github.com/hsborges-msr/github-proxy-server/commit/e5dfe6d2b31fb31a15fe35c32583a2f898081ef4)), closes [#24](https://github.com/hsborges-msr/github-proxy-server/issues/24) [#25](https://github.com/hsborges-msr/github-proxy-server/issues/25) [#26](https://github.com/hsborges-msr/github-proxy-server/issues/26) [#33](https://github.com/hsborges-msr/github-proxy-server/issues/33)
* **router:** enforce per-token CPU budget and secondary-limit points ([3f17442](https://github.com/hsborges-msr/github-proxy-server/commit/3f174427dff095a9d558d3043040e1ef4429a175)), closes [#30](https://github.com/hsborges-msr/github-proxy-server/issues/30) [#31](https://github.com/hsborges-msr/github-proxy-server/issues/31)
* **router:** stop account lookups when /user responds 401/403 ([dfe7792](https://github.com/hsborges-msr/github-proxy-server/commit/dfe7792b7a98aa92bdc7e717d041abc6be74ce79)), closes [#38](https://github.com/hsborges-msr/github-proxy-server/issues/38)
* **security:** redact invalid token errors ([83bf2eb](https://github.com/hsborges-msr/github-proxy-server/commit/83bf2eb1d557d7a7c76e4ed8e69970db88e31fac))

## [10.4.0](https://github.com/hsborges-msr/github-proxy-server/compare/v10.3.2...v10.4.0) (2025-12-19)


### Features

* add basic auth to server ([4a12d66](https://github.com/hsborges-msr/github-proxy-server/commit/4a12d6658e3dc8fbf2021cde04c92f42c70150c4))

## [7.1.0](https://github.com/hsborges-msr/github-proxy-server/compare/v7.0.2...v7.1.0) (2022-05-10)


### Features

* enable logging when DEBUG is set on environment variables ([2795716](https://github.com/hsborges-msr/github-proxy-server/commit/279571646eaa52a330f189b6833d2ca339de5d06))


### Bug Fixes

* do not return a promise object when scheduling requests ([44c21c0](https://github.com/hsborges-msr/github-proxy-server/commit/44c21c0fc830ab4ae7ce33f39600cf5342128d3c))
* replace original url on response header ([3df8b19](https://github.com/hsborges-msr/github-proxy-server/commit/3df8b19748a1b0f7dac94faaa8f95b01bb63edce))
