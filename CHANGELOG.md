# Changelog

All notable changes to **SkillPrism** (`@ritualdev-lab/skillprism`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [1.2.9] - 2026-12-24

### Added
- **1-Command MCP Wrapping (`skillprism wrap` / `unwrap` & `init --wrap`)**: Wrap any stdio MCP server inline (`skillprism wrap npx -y ...`) or automatically extract and wrap existing IDE/project MCP configs (`.mcp.json`, Cursor, Claude Code/Desktop, Windsurf, Antigravity) behind SkillPrism's JIT gateway with reversible `.pre-wrap.bak` backups.
- **Live Cumulative `$` Savings Telemetry (`skillprism stats` & HTTP `/stats`)**: Persists delta-merged tokens saved, schema bloat prevented on `tools/list`, payload receipt savings, cache hits, and per-server/per-tool USD savings across sessions to `~/.skillprism/telemetry.json`, with `--json`, `--markdown`, `--reset`, and multi-model pricing (`--model`, `--cost-per-million`).
- Programmatic subpath exports `@ritualdev-lab/skillprism/wrap` and `@ritualdev-lab/skillprism/finops`.

## [1.2.5] - 2026-12-07

### Added
- Prompt caching stack, in-process ONNX semantic compactor, local disk-backed LRU Sentinel failover, FinOps OpenTelemetry metrics, and upstream taint/cache/federation integration.

### Security
- Sanitized ephemeral MCP tool schemas against indirect prompt injection and remediated CORS credential misconfiguration.

## [1.2.4] - 2026-11-24

### Added
- Progressive JIT tool disclosure MCP stdio & HTTP/SSE gateway, hybrid BM25 + semantic index persisted in SQLite, reproducible BPE token & trajectory benchmarks, and DevShelf directory sync.
