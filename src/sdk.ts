import { encode } from "gpt-tokenizer";
import { ContextCompactor, type SemanticReceipt } from "./compactor.js";
import { type ContextBudgetConfig, ContextBudgetManager } from "./context-budget.js";
import { JitHarness, type MetaToolDefinition } from "./harness.js";
import { SkillIndex } from "./index-store.js";
import {
  type PromptSanitizationResult,
  sanitizeMcpSchemaText,
  sanitizeToolDefinition,
} from "./prompt-guard.js";
import type { SkillDefinition } from "./types.js";

export interface CompactOutputOptions {
  /** Byte size threshold before payloads compact into semantic receipts (default: 512). */
  maxByteThreshold?: number;
  /** Receipt retention TTL in milliseconds (default: 600000). */
  ttlMs?: number;
  /** Tool status marker (default: "success"). */
  status?: "success" | "error";
  /** Optional directory for disk-backed receipt storage. */
  storageDir?: string;
}

export interface CompactOutputResult {
  isCompacted: boolean;
  output: unknown;
  receipt?: SemanticReceipt;
  expand: (queryPath?: string) => { success: boolean; data?: unknown; error?: string };
}

export interface CreateSkillRuntimeOptions {
  /** Host model name used by ContextBudgetManager (e.g. "claude-3-5-sonnet", "gemini-2.0-flash"). */
  model?: string;
  /** Optional initial skill definitions to register immediately. */
  skills?: SkillDefinition[];
  /** Override compactor byte threshold instead of the inferred model budget default. */
  maxByteThreshold?: number;
  /** Override max active JIT tool schemas per turn. */
  maxActiveSkills?: number;
  /** Active tool TTL in conversation turns (default: 3). */
  defaultTtlTurns?: number;
}

export interface SkillRuntime {
  index: SkillIndex;
  harness: JitHarness;
  compactor: ContextCompactor;
  budget: ContextBudgetManager;
  config: ContextBudgetConfig;
}

/**
 * Estimates BPE tokens for a string using gpt-tokenizer (`cl100k_base`).
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return encode(text).length;
}

/**
 * Sanitizes untrusted prompt or MCP schema text against indirect prompt-injection & unicode smuggling.
 */
export function sanitizePromptText(input: string): PromptSanitizationResult {
  return sanitizeMcpSchemaText(input);
}

/**
 * Sanitizes an array of MetaToolDefinition schemas and aggregates any detected injection patterns.
 */
export function sanitizeToolDefinitions(tools: MetaToolDefinition[]): {
  tools: MetaToolDefinition[];
  detections: string[];
} {
  const allDetections = new Set<string>();
  const sanitizedTools = tools.map((tool) => {
    const res = sanitizeToolDefinition(tool);
    for (const d of res.detections) allDetections.add(d);
    return res.tool;
  });
  return {
    tools: sanitizedTools,
    detections: [...allDetections],
  };
}

/**
 * Compacts a large tool payload into a compact semantic receipt with an on-demand `expand(queryPath?)` handle.
 */
export function compactOutput(
  toolName: string,
  rawData: unknown,
  options: CompactOutputOptions = {},
): CompactOutputResult {
  const compactor = new ContextCompactor(
    options.maxByteThreshold ?? 512,
    options.ttlMs ?? 600_000,
    50,
    options.storageDir,
  );
  const res = compactor.compact(toolName, rawData, options.ttlMs, options.status ?? "success");
  return {
    isCompacted: res.isCompacted,
    output: res.output,
    receipt: res.receipt,
    expand: (queryPath?: string) => {
      if (!res.receipt) {
        return { success: true, data: rawData };
      }
      return compactor.inspectReceipt(res.receipt.ref, queryPath);
    },
  };
}

/**
 * Creates a pre-tuned JIT skill runtime (`SkillIndex`, `JitHarness`, `ContextCompactor`, and `ContextBudgetManager`).
 */
export function createSkillRuntime(options: CreateSkillRuntimeOptions = {}): SkillRuntime {
  const index = new SkillIndex();
  if (options.skills?.length) {
    for (const skill of options.skills) {
      index.register(skill);
    }
  }

  const budget = new ContextBudgetManager(options.model);
  const config = budget.getConfig();
  const compactor = new ContextCompactor(options.maxByteThreshold ?? config.compactorByteThreshold);
  const harness = new JitHarness(
    index,
    options.defaultTtlTurns ?? 3,
    1000 * 60 * 10,
    options.maxActiveSkills ?? config.maxActiveTools,
  );

  if (options.maxByteThreshold === undefined) {
    budget.tuneCompactor(compactor);
  }
  if (options.maxActiveSkills === undefined) {
    budget.tuneHarness(harness);
  }

  return {
    index,
    harness,
    compactor,
    budget,
    config,
  };
}
