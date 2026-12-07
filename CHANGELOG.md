# Changelog

All notable changes to **SkillPrism** (`@ritualdev-lab/skillprism`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [1.2.5] - 2026-12-07

### Added
- Prompt caching stack, in-process ONNX semantic compactor, local disk-backed LRU Sentinel failover, FinOps OpenTelemetry metrics, and upstream taint/cache/federation integration.

### Security
- Sanitized ephemeral MCP tool schemas against indirect prompt injection and remediated CORS credential misconfiguration.

## [1.2.4] - 2026-11-24

### Added
- Progressive JIT tool disclosure MCP stdio & HTTP/SSE gateway, hybrid BM25 + semantic index persisted in SQLite, reproducible BPE token & trajectory benchmarks, and DevShelf directory sync.
