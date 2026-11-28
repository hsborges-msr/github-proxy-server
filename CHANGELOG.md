# Changelog

All notable changes to this project will be documented in this file. See [standard-version](https://github.com/conventional-changelog/standard-version) for commit guidelines.

### [12.2.1](https://github.com/gittrends-app/github-proxy-server/compare/v12.2.0...v12.2.1) (2026-11-28)


### Bug Fixes

* **proxy:** pin upstream requests to the GitHub API origin ([3eac791](https://github.com/gittrends-app/github-proxy-server/commit/3eac791893a19a61b052d7db798bbc641e3e9ece))
* **proxy:** reject control characters and double-slash upstream paths ([cce8513](https://github.com/gittrends-app/github-proxy-server/commit/cce8513fb06c581d08728b494db491833d86974b))

## [10.4.0](https://github.com/gittrends-app/github-proxy-server/compare/v10.3.2...v10.4.0) (2025-12-19)


### Features

* add basic auth to server ([4a12d66](https://github.com/gittrends-app/github-proxy-server/commit/4a12d6658e3dc8fbf2021cde04c92f42c70150c4))

## [7.1.0](https://github.com/gittrends-app/github-proxy-server/compare/v7.0.2...v7.1.0) (2022-05-10)


### Features

* enable logging when DEBUG is set on environment variables ([2795716](https://github.com/gittrends-app/github-proxy-server/commit/279571646eaa52a330f189b6833d2ca339de5d06))


### Bug Fixes

* do not return a promise object when scheduling requests ([44c21c0](https://github.com/gittrends-app/github-proxy-server/commit/44c21c0fc830ab4ae7ce33f39600cf5342128d3c))
* replace original url on response header ([3df8b19](https://github.com/gittrends-app/github-proxy-server/commit/3df8b19748a1b0f7dac94faaa8f95b01bb63edce))
