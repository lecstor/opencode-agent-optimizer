#!/usr/bin/env node
/**
 * OpenCode Agent Optimizer
 * Analyzes OpenCode log files to optimize model and agent configurations for cost savings.
 *
 * Primary invocation (after npm install -g):
 *   opencode-agent-optimizer [command] [options]
 *
 * Alternative invocations:
 *   bun run opencode-agent-optimizer.ts [command] [options]
 *   npx tsx opencode-agent-optimizer.ts [command] [options]
 *   node --experimental-strip-types opencode-agent-optimizer.ts [command] [options]  (Node 22.6+)
 *
 * Commands:
 *   summary [file]    Analyze a log file (default: latest)
 *   watch [file]      Live tail a log file (default: latest)
 *   compare [file]    Compare configured vs actual model usage
 *   suggest [file]    Recommend model/agent optimizations
 *   install           Install OpenCode skill and command files for /analyze-usage integration
 *   uninstall         Remove OpenCode skill and command files
 *
 * Options:
 *   --log-dir <dir>    Log directory (default: ~/.local/share/opencode/log)
 *   --config-dir <dir> Config directory (default: ~/.config/opencode/agents)
 *   --all              Process all log files in the log directory
 *   --since <date>     Filter events on or after local date (e.g. 2026-02-27)
 *   --until <date>     Filter events before local date (e.g. 2026-02-27)
 *   --no-config        Ignore agent config files (suggest from scratch)
 *   --help             Show help
 */

import * as fs from "fs";
import * as path from "path";
import * as readline from "readline";
import * as os from "os";
import { fileURLToPath } from "url";
import { execSync } from "child_process";

// ─── ANSI Color Constants ────────────────────────────────────────────────────

const C = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  // Foreground colors
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  magenta: "\x1b[35m",
  cyan: "\x1b[36m",
  white: "\x1b[37m",
  gray: "\x1b[90m",
  brightRed: "\x1b[91m",
  brightGreen: "\x1b[92m",
  brightYellow: "\x1b[93m",
  brightBlue: "\x1b[94m",
  brightMagenta: "\x1b[95m",
  brightCyan: "\x1b[96m",
  brightWhite: "\x1b[97m",
  // Background colors
  bgRed: "\x1b[41m",
  bgGreen: "\x1b[42m",
  bgYellow: "\x1b[43m",
  bgBlue: "\x1b[44m",
} as const;

const color = (c: string, text: string) => `${c}${text}${C.reset}`;
const bold = (text: string) => color(C.bold, text);
const dim = (text: string) => color(C.dim, text);

// ─── Type Definitions ────────────────────────────────────────────────────────

export interface LlmCall {
  timestamp: string;
  providerID: string;
  modelID: string;
  sessionID: string;
  small: boolean;
  agent: string;
  mode: "primary" | "subagent" | string;
  isError: boolean;
  errorMessage?: string;
}

export interface SessionCreation {
  timestamp: string;
  id: string;
  slug: string;
  parentID?: string;
  title: string;
}

export interface ParsedLog {
  llmCalls: LlmCall[];
  sessions: SessionCreation[];
  errorCount: number;
}

export interface AgentConfig {
  name: string;
  description?: string;
  mode?: string;
  model?: string;
  temperature?: number;
}

export interface AgentUsageSummary {
  agent: string;
  mode: string;
  models: Map<string, number>; // modelID -> count
  totalCalls: number;
  errorCount: number;
}

export type CostTier = "expensive" | "moderate" | "cheap";

export interface AgentMetrics {
  agent: string;
  mode: string;
  models: Map<string, number>; // modelID -> call count
  totalCalls: number;
  errorCount: number;
  sessionCount: number;
  callsPerSession: number[]; // array of call counts per session
  taskDescriptions: string[]; // from session titles
  taskNature: TaskNature; // classified from titles
}

export type TaskNature =
  | "read-only"
  | "write"
  | "review"
  | "docs"
  | "browser"
  | "orchestration"
  | "mixed"
  | "unknown";

export interface Recommendation {
  type: "downgrade" | "pin-config" | "new-agent";
  priority: "high" | "medium" | "low";
  agent: string;
  currentModel?: string;
  suggestedModel: string;
  reason: string;
  impact: string; // e.g., "15% of expensive-tier calls"
  callCount: number;
  sessionCount: number;
  // For new-agent suggestions
  suggestedAgentName?: string;
  suggestedAgentConfig?: string;
}

export interface DelegationMetrics {
  agent: string;
  directCalls: number;
  subagentSpawns: number;
  delegationRatio: number; // subagentSpawns / directCalls (higher = delegates more)
  avgCallsBeforeDelegation: number; // avg direct calls between delegation events
  longestNonDelegatedStreak: number; // most consecutive direct calls without delegating
  subagentBreakdown: Map<string, number>; // which subagents spawned, and how many times
  heavySessions: Array<{ sessionID: string; directCalls: number; subagentSpawns: number }>;
}

export interface UserConfig {
  preferredModels: {
    expensive: string;  // e.g. "github-copilot/claude-opus-4.6"
    moderate: string;   // e.g. "github-copilot/claude-sonnet-4.6"
    cheap: string;      // e.g. "github-copilot/claude-haiku-4.5"
  };
  providers: string[];  // e.g. ["github-copilot", "google"]
}

const USER_CONFIG_PATH = path.join(os.homedir(), ".config", "opencode-agent-optimizer", "config.json");

// ─── Installable Assets ───────────────────────────────────────────────────────

const SKILL_CONTENT = `---
name: analyze-usage
description: Interpret OpenCode model and agent usage analysis to recommend cost-saving agent configurations
---

## What I do

I help you understand and act on the output of the OpenCode Log Analyzer (\`opencode-agent-optimizer\`). This tool parses OpenCode's log files to reveal which models and agents are actually being used, flag mismatches from config, and recommend cost-saving configurations.

## Core philosophy

The user deliberately uses **expensive models (opus) for primary/orchestrator agents** (build, plan) and **cheaper models (sonnet/haiku) for subagents** (coder, explore, review, browser, docs-lookup). Recommendations must **never suggest downgrading primary agents**. The goal is to optimize subagent costs while preserving orchestration quality.

## How to run the analyzer

Execute via bash:

\`\`\`bash
# Full analysis with suggestions
opencode-agent-optimizer suggest --all

# Recent usage only (e.g., last 7 days)
opencode-agent-optimizer suggest --all --since 2026-02-20

# Summary overview
opencode-agent-optimizer summary --all

# Compare configured vs actual models
opencode-agent-optimizer compare --all

# Suggest from scratch (ignore existing configs)
opencode-agent-optimizer suggest --all --no-config
\`\`\`

Dates in \`--since\` and \`--until\` are interpreted as **local time** (AEST, UTC+10). Log timestamps are stored in UTC.

## How to interpret the output

### Cost profile section

Shows the current distribution of calls across cost tiers:
- **$$$ expensive** (opus): Should only appear for primary agents (build, plan). If subagents show up here, that's the main optimization opportunity.
- **$$ moderate** (sonnet): Good default for subagents doing complex work (multi-step coding, detailed reviews).
- **$ cheap** (haiku): Ideal for simple, focused tasks (file search, quick lookups, simple docs queries).

### Recommendations

Each recommendation has a confidence tag:
- **[HIGH]**: Strong evidence from many sessions. Act on these.
- **[MEDIUM]**: Reasonable evidence. Worth trying.
- **[LOW]**: Limited data. Monitor before committing.

Key recommendation types:
- **Downgrade suggestions**: A subagent is using a more expensive model than needed for its typical workload. The analyzer considers task nature (read-only vs code-generation) and complexity (median calls per session).
- **Pin config**: An agent is working but has no explicit model in its config. Pinning prevents drift.
- **Config mismatch**: The model in config differs from what's actually being used. Usually means the config was recently changed.
- **New agent ideas**: Suggests splitting an agent's workload by creating a specialized cheaper agent (e.g., a "search" agent on haiku for simple lookups).

### Delegation analysis

Shows how well primary agents delegate to subagents vs doing work directly:
- **Delegation ratio**: Higher is better for primary agents. A low ratio means the orchestrator is doing too much work itself.
- **Longest non-delegated streak**: If a primary agent makes many consecutive direct LLM calls without spawning subagents, it may not be leveraging the multi-agent setup effectively.
- **Heavy sessions**: Sessions where a primary agent made 10+ direct calls. These are opportunities to improve delegation patterns.

### Estimated impact

The before/after comparison shows projected savings. Focus on the **percentage reduction in expensive-tier calls** as the key metric.

## When to use me

- After noticing high API costs or wanting to optimize agent configurations
- When setting up a new project and wanting to establish good agent model assignments
- Periodically (e.g., weekly) to check if usage patterns have shifted
- After adding new agents to verify they're using appropriate models

## Acting on recommendations

The user **cannot copy config snippets** from the analyzer's ANSI terminal output when it runs inside OpenCode. When there are actionable config changes:

1. **Check first** whether the recommendation is already reflected in the current config at \`~/.config/opencode/agents/\`. If a config was recently changed, log data may lag behind — note this and skip.
2. **For new recommendations**, offer to write the config files directly to \`~/.config/opencode/agents/\`. Always show the user what you plan to write and ask before overwriting existing files.
3. **For new agent ideas** (e.g., a "search" agent), show the full proposed config and explain what it does before writing.

You can read existing configs from \`~/.config/opencode/agents/*.md\` and write new/updated ones there directly using your file tools. This is the preferred workflow — do not tell the user to copy snippets from the output.

## What I cannot do

- I do not have access to actual dollar costs — recommendations are based on relative cost tiers
- I cannot predict future usage — recommendations are based on historical log data
`;

const COMMAND_CONTENT = `---
description: Analyze OpenCode model and agent usage patterns from logs
---

Here is the current usage analysis:

!\`opencode-agent-optimizer suggest --all $ARGUMENTS\`

Review this analysis and provide your interpretation. Highlight the most impactful recommendations and explain the reasoning behind each one. If there are delegation efficiency concerns, explain what they mean practically.

IMPORTANT: The user cannot copy config snippets from the analyzer's terminal output above. If there are actionable config recommendations, you MUST offer to:
1. Print the raw markdown config for each recommended file so the user can review it
2. Write the configs directly to ~/.config/opencode/agents/ (ask before overwriting existing files)

If a recommendation is already reflected in the current config (e.g., a recent config change that hasn't fully taken effect in logs yet), note that no action is needed.
`;

// ─── Path Utilities ──────────────────────────────────────────────────────────

export function resolvePath(p: string): string {
  if (p.startsWith("~/")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function getLatestLogFile(logDir: string): string | null {
  const dir = resolvePath(logDir);
  if (!fs.existsSync(dir)) {
    return null;
  }
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".log"))
    .sort(); // ISO timestamps sort lexicographically = chronologically
  if (files.length === 0) return null;
  return path.join(dir, files[files.length - 1]);
}

// ─── Model Discovery & User Config ───────────────────────────────────────────

/**
 * Run `opencode models` and parse the output into a provider → model[] map.
 * Returns an empty Map if opencode is not installed or errors.
 * Each line of output is expected to be in the format: provider/model-name
 */
export function discoverModels(): Map<string, string[]> {
  const result = new Map<string, string[]>();
  try {
    const output = execSync("opencode models", {
      encoding: "utf-8",
      timeout: 10000,
      stdio: ["pipe", "pipe", "pipe"],
    });
    for (const rawLine of output.split("\n")) {
      const line = rawLine.trim();
      if (!line) continue;
      const slashIdx = line.indexOf("/");
      if (slashIdx < 0) continue; // skip lines without a slash
      const provider = line.slice(0, slashIdx);
      if (!provider) continue;
      if (!result.has(provider)) result.set(provider, []);
      result.get(provider)!.push(line);
    }
  } catch {
    // opencode not found or errored — return empty map
  }
  return result;
}

/**
 * Save UserConfig to USER_CONFIG_PATH as pretty-printed JSON.
 * Creates parent directories if needed.
 */
export function saveUserConfig(config: UserConfig): void {
  const dir = path.dirname(USER_CONFIG_PATH);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(USER_CONFIG_PATH, JSON.stringify(config, null, 2) + "\n", "utf-8");
}

/**
 * Load UserConfig from USER_CONFIG_PATH.
 * Returns null if the file doesn't exist, is invalid JSON, or is missing required fields.
 */
export function loadUserConfig(): UserConfig | null {
  if (!fs.existsSync(USER_CONFIG_PATH)) return null;
  try {
    const raw = fs.readFileSync(USER_CONFIG_PATH, "utf-8");
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const obj = parsed as Record<string, unknown>;
    // Validate required fields
    if (
      typeof obj["preferredModels"] !== "object" ||
      obj["preferredModels"] === null ||
      typeof (obj["preferredModels"] as Record<string, unknown>)["expensive"] !== "string" ||
      typeof (obj["preferredModels"] as Record<string, unknown>)["moderate"] !== "string" ||
      typeof (obj["preferredModels"] as Record<string, unknown>)["cheap"] !== "string" ||
      !Array.isArray(obj["providers"])
    ) {
      return null;
    }
    return parsed as UserConfig;
  } catch {
    return null;
  }
}

// ─── Log Parsing ─────────────────────────────────────────────────────────────

/**
 * Parse key=value pairs from a log line.
 * Handles values that may be quoted or contain special characters.
 * Stops at complex values like JSON objects (e.g., error={...}).
 */
export function parseKeyValues(text: string): Record<string, string> {
  const result: Record<string, string> = {};
  // Match key=value pairs where value is either:
  // - a quoted string
  // - a non-space sequence that doesn't start a new key=value
  const re = /(\w+)=("(?:[^"\\]|\\.)*"|[^\s]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    result[match[1]] = match[2].replace(/^"|"$/g, "");
  }
  return result;
}

/**
 * Extract the time portion (HH:MM:SS) from an ISO timestamp string like
 * "2026-02-26T07:17:28".
 */
export function extractTime(timestamp: string): string {
  // Format: 2026-02-26T07:17:28
  const m = timestamp.match(/T(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : timestamp;
}

/**
 * Parse a single log line. Returns the parsed event or null if not relevant.
 */
export function parseLine(
  line: string
): LlmCall | SessionCreation | null {
  if (!line.startsWith("INFO") && !line.startsWith("ERROR")) return null;

  const parts = line.split(/\s+/);
  // parts[0] = INFO/ERROR, parts[1] = timestamp, parts[2] = +Nms, rest = key=value pairs
  const level = parts[0];
  const timestamp = parts[1];
  const rest = parts.slice(3).join(" ");
  const kv = parseKeyValues(rest);

  // LLM stream/error line
  // Note: "stream" appears as a bare keyword at line end, not key=value
  if (kv["service"] === "llm") {
    const isError = level === "ERROR";
    const hasStream = /\bstream\b/.test(rest);
    if (hasStream || isError) {
      return {
        timestamp,
        providerID: kv["providerID"] ?? "",
        modelID: kv["modelID"] ?? "",
        sessionID: kv["sessionID"] ?? "",
        small: kv["small"] === "true",
        agent: kv["agent"] ?? "unknown",
        mode: kv["mode"] ?? "unknown",
        isError,
        errorMessage: isError ? extractErrorMessage(rest) : undefined,
      } satisfies LlmCall;
    }
  }

  // Session creation line
  if (kv["service"] === "session" && rest.endsWith("created")) {
    // Extract title which may contain spaces - it's between 'title=' and the next key or end
    const titleMatch = rest.match(/title=([^\s].*?)(?=\s+\w+=|\s*$)/);
    const rawTitle = titleMatch ? titleMatch[1] : kv["title"] ?? "";
    return {
      timestamp,
      id: kv["id"] ?? "",
      slug: kv["slug"] ?? "",
      parentID: kv["parentID"],
      title: rawTitle,
    } satisfies SessionCreation;
  }

  return null;
}

/**
 * Extract a human-readable error message from an error log line's rest text.
 */
function extractErrorMessage(rest: string): string {
  const m = rest.match(/error=(\{.*?\}|[^\s]+)/);
  return m ? m[1] : "unknown error";
}

/**
 * Type guard for LlmCall
 */
export function isLlmCall(event: LlmCall | SessionCreation): event is LlmCall {
  return "modelID" in event;
}

/**
 * Type guard for SessionCreation
 */
export function isSessionCreation(
  event: LlmCall | SessionCreation
): event is SessionCreation {
  return "id" in event && "slug" in event;
}

/**
 * Read and parse an entire log file.
 */
export function parseLogFile(filePath: string): ParsedLog {
  const content = fs.readFileSync(filePath, "utf-8");
  const lines = content.split("\n");
  const llmCalls: LlmCall[] = [];
  const sessions: SessionCreation[] = [];
  let errorCount = 0;

  for (const line of lines) {
    if (!line.trim()) continue;
    const event = parseLine(line);
    if (!event) continue;

    if (isLlmCall(event)) {
      llmCalls.push(event);
      if (event.isError) errorCount++;
    } else if (isSessionCreation(event)) {
      sessions.push(event);
    }
  }

  return { llmCalls, sessions, errorCount };
}

/**
 * Parse all log files in a directory and merge results.
 * Returns merged ParsedLog plus the list of files processed.
 */
export function parseAllLogFiles(logDir: string): { parsed: ParsedLog; files: string[] } {
  const dir = resolvePath(logDir);
  if (!fs.existsSync(dir)) {
    return { parsed: { llmCalls: [], sessions: [], errorCount: 0 }, files: [] };
  }
  const files = fs.readdirSync(dir)
    .filter(f => f.endsWith(".log"))
    .sort()
    .map(f => path.join(dir, f));

  const merged: ParsedLog = { llmCalls: [], sessions: [], errorCount: 0 };

  for (const file of files) {
    const result = parseLogFile(file);
    merged.llmCalls.push(...result.llmCalls);
    merged.sessions.push(...result.sessions);
    merged.errorCount += result.errorCount;
  }

  return { parsed: merged, files };
}

/**
 * Convert a local date/datetime string to a UTC ISO timestamp prefix.
 * Uses the system timezone offset to convert.
 * 
 * Examples (in UTC+10 / AEST):
 *   "2026-02-27"        → "2026-02-26T14:00:00"  (midnight local = 14:00 prev day UTC)
 *   "2026-02-27T09:30"  → "2026-02-26T23:30:00"
 *   
 * If the input already looks like a full UTC timestamp, it's returned as-is.
 */
export function localDateToUtcPrefix(localDate: string): string {
  // Parse the input — support "2026-02-27", "2026-02-27T09", "2026-02-27T09:30"
  // Build a Date object interpreting the input as local time
  let dateStr = localDate.trim();
  
  // If it's just a date (no T), treat as midnight local
  if (/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    dateStr += "T00:00:00";
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(dateStr)) {
    dateStr += ":00:00";
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(dateStr)) {
    dateStr += ":00";
  }
  
  // new Date("2026-02-27T00:00:00") without Z suffix interprets as LOCAL time
  const localDt = new Date(dateStr);
  if (isNaN(localDt.getTime())) {
    // Can't parse — return the original string as a fallback
    return localDate;
  }
  
  // Format as UTC ISO string: "2026-02-26T14:00:00"
  const y = localDt.getUTCFullYear();
  const mo = String(localDt.getUTCMonth() + 1).padStart(2, "0");
  const d = String(localDt.getUTCDate()).padStart(2, "0");
  const h = String(localDt.getUTCHours()).padStart(2, "0");
  const mi = String(localDt.getUTCMinutes()).padStart(2, "0");
  const s = String(localDt.getUTCSeconds()).padStart(2, "0");
  return `${y}-${mo}-${d}T${h}:${mi}:${s}`;
}

/**
 * Parse log files in a directory filtered by a date/time cutoff.
 * The `since` parameter is interpreted as LOCAL time and converted to UTC
 * for comparison against log timestamps (which are in UTC).
 * 
 * @param logDir - The log directory  
 * @param since - A local date/time string like "2026-02-27" or "2026-02-27T09:30"
 */
export function parseLogFilesFiltered(logDir: string, since?: string, until?: string): { parsed: ParsedLog; files: string[] } {
  const dir = resolvePath(logDir);
  if (!fs.existsSync(dir)) {
    return { parsed: { llmCalls: [], sessions: [], errorCount: 0 }, files: [] };
  }

  const utcSince = since ? localDateToUtcPrefix(since) : undefined;
  const utcUntil = until ? localDateToUtcPrefix(until) : undefined;

  const sinceCutoffForFilename = utcSince
    ? utcSince.replace(/:/g, "").replace(/T(\d{6}).*/, "T$1")
    : undefined;
  const untilCutoffForFilename = utcUntil
    ? utcUntil.replace(/:/g, "").replace(/T(\d{6}).*/, "T$1")
    : undefined;

  const allFiles = fs.readdirSync(dir)
    .filter(f => f.endsWith(".log"))
    .sort();

  // Determine file range to include.
  // For --since: include the last file BEFORE the cutoff (it likely spans the boundary) + all files after.
  // For --until: include files up to and including the first file AFTER the cutoff (it started before).
  let startIndex = 0;
  let endIndex = allFiles.length; // exclusive

  if (sinceCutoffForFilename) {
    for (let i = 0; i < allFiles.length; i++) {
      const nameWithoutExt = allFiles[i].replace(".log", "");
      if (nameWithoutExt < sinceCutoffForFilename) {
        startIndex = i; // keep updating — we want the LAST file before cutoff
      }
    }
  }

  if (untilCutoffForFilename) {
    // Include files whose start time is before the until cutoff.
    // A file started before the cutoff may contain events right up to it.
    // Also include the first file AT or after the cutoff since it might have events before it in a boundary edge case.
    endIndex = 0;
    for (let i = 0; i < allFiles.length; i++) {
      const nameWithoutExt = allFiles[i].replace(".log", "");
      if (nameWithoutExt < untilCutoffForFilename) {
        endIndex = i + 1; // include this file
      }
    }
    // If no files are before the cutoff, no files to include
  }

  const selectedFiles = allFiles.slice(startIndex, endIndex).map(f => path.join(dir, f));

  const merged: ParsedLog = { llmCalls: [], sessions: [], errorCount: 0 };

  for (const file of selectedFiles) {
    const result = parseLogFile(file);
    merged.llmCalls.push(...result.llmCalls);
    merged.sessions.push(...result.sessions);
    merged.errorCount += result.errorCount;
  }

  // Now filter events by their actual UTC timestamp
  if (utcSince) {
    merged.llmCalls = merged.llmCalls.filter(c => c.timestamp >= utcSince);
    merged.sessions = merged.sessions.filter(s => s.timestamp >= utcSince);
  }
  if (utcUntil) {
    merged.llmCalls = merged.llmCalls.filter(c => c.timestamp < utcUntil);
    merged.sessions = merged.sessions.filter(s => s.timestamp < utcUntil);
  }
  // Recount errors from filtered calls
  merged.errorCount = merged.llmCalls.filter(c => c.isError).length;

  return { parsed: merged, files: selectedFiles };
}

// ─── Agent Config Parsing ────────────────────────────────────────────────────

/**
 * Parse YAML frontmatter from a markdown agent config file.
 * Only handles simple key: value pairs (no nested objects or arrays beyond simple strings).
 */
export function parseAgentConfig(filePath: string): AgentConfig {
  const content = fs.readFileSync(filePath, "utf-8");
  const name = path.basename(filePath, ".md");

  // Extract YAML frontmatter between --- delimiters
  const fmMatch = content.match(/^---\s*\n([\s\S]*?)\n---/);
  if (!fmMatch) return { name };

  const yaml = fmMatch[1];
  const config: AgentConfig = { name };

  for (const line of yaml.split("\n")) {
    const m = line.match(/^(\w[\w-]*):\s*(.+)$/);
    if (!m) continue;
    const [, key, value] = m;
    const val = value.trim().replace(/^["']|["']$/g, "");
    switch (key) {
      case "description":
        config.description = val;
        break;
      case "mode":
        config.mode = val;
        break;
      case "model":
        config.model = val;
        break;
      case "temperature":
        config.temperature = parseFloat(val);
        break;
    }
  }

  return config;
}

/**
 * Load all agent configs from a directory.
 */
export function loadAgentConfigs(configDir: string): Map<string, AgentConfig> {
  const dir = resolvePath(configDir);
  const configs = new Map<string, AgentConfig>();

  if (!fs.existsSync(dir)) {
    return configs;
  }

  const files = fs.readdirSync(dir).filter((f) => f.endsWith(".md"));
  for (const file of files) {
    const config = parseAgentConfig(path.join(dir, file));
    configs.set(config.name, config);
  }

  return configs;
}

// ─── Summary Analysis ────────────────────────────────────────────────────────

/**
 * Aggregate LLM calls into per-agent summaries.
 */
export function aggregateByAgent(
  llmCalls: LlmCall[]
): Map<string, AgentUsageSummary> {
  const byAgent = new Map<string, AgentUsageSummary>();

  for (const call of llmCalls) {
    if (!byAgent.has(call.agent)) {
      byAgent.set(call.agent, {
        agent: call.agent,
        mode: call.mode,
        models: new Map(),
        totalCalls: 0,
        errorCount: 0,
      });
    }
    const summary = byAgent.get(call.agent)!;
    summary.totalCalls++;
    if (call.isError) summary.errorCount++;
    summary.models.set(
      call.modelID,
      (summary.models.get(call.modelID) ?? 0) + 1
    );
    // Update mode in case it changes (prefer subagent if mixed)
    if (call.mode !== "primary") summary.mode = call.mode;
  }

  return byAgent;
}

/**
 * Aggregate LLM calls by model.
 */
export function aggregateByModel(llmCalls: LlmCall[]): Map<string, number> {
  const byModel = new Map<string, number>();
  for (const call of llmCalls) {
    byModel.set(call.modelID, (byModel.get(call.modelID) ?? 0) + 1);
  }
  return byModel;
}

// ─── Formatting Utilities ────────────────────────────────────────────────────

/**
 * Format a model ID for compact display (strip provider prefix).
 */
export function shortModel(modelID: string): string {
  // "github-copilot/claude-sonnet-4.6" → "claude-sonnet-4.6"
  const slash = modelID.lastIndexOf("/");
  return slash >= 0 ? modelID.slice(slash + 1) : modelID;
}

/**
 * Get the short model ID from a full provider/model string.
 * Works for configured models like "github-copilot/claude-sonnet-4.6".
 */
export function shortConfigModel(model: string | undefined): string {
  if (!model) return dim("(not set)");
  return shortModel(model);
}

/**
 * Return agent emoji based on mode.
 */
function agentEmoji(mode: string): string {
  return mode === "primary" ? "🤖" : "🔧";
}

/**
 * Color a model name for display.
 */
function colorModel(modelID: string): string {
  const m = shortModel(modelID);
  if (m.includes("opus")) return color(C.magenta, m);
  if (m.includes("sonnet")) return color(C.cyan, m);
  if (m.includes("haiku")) return color(C.blue, m);
  if (m.includes("gpt")) return color(C.yellow, m);
  return color(C.white, m);
}

/**
 * Pad a string to a minimum width (for table formatting).
 */
export function pad(s: string, width: number): string {
  // Strip ANSI codes for length calculation
  const visible = s.replace(/\x1b\[[0-9;]*m/g, "");
  const padding = Math.max(0, width - visible.length);
  return s + " ".repeat(padding);
}

/**
 * Format a duration between two ISO timestamps.
 */
export function formatDuration(start: string, end: string): string {
  try {
    const s = new Date(start).getTime();
    const e = new Date(end).getTime();
    if (isNaN(s) || isNaN(e)) return "unknown";
    const ms = e - s;
    if (ms < 0) return "unknown";
    const hours = Math.floor(ms / 3600000);
    const mins = Math.floor((ms % 3600000) / 60000);
    const secs = Math.floor((ms % 60000) / 1000);
    const parts: string[] = [];
    if (hours > 0) parts.push(`${hours}h`);
    if (mins > 0) parts.push(`${mins}m`);
    if (secs > 0 || parts.length === 0) parts.push(`${secs}s`);
    return parts.join(" ");
  } catch {
    return "unknown";
  }
}

// ─── Cost Tier Classification ────────────────────────────────────────────────

export function getModelCostTier(modelID: string): CostTier {
  const m = shortModel(modelID).toLowerCase();
  // Split into tokens for word-boundary-safe matching
  // e.g. "gemini-2.5-pro" → ["gemini", "2", "5", "pro"]
  // e.g. "o1-mini" → ["o1", "mini"]
  const tokens = m.split(/[-_.]/);
  const hasToken = (t: string) => tokens.includes(t);
  const containsSubstr = (s: string) => m.includes(s);

  // Cheap tier: small/fast/lite models — checked FIRST so o1-mini / gpt-5-mini / etc. resolve correctly
  if (
    containsSubstr("haiku") ||
    hasToken("mini") ||
    hasToken("nano") ||
    containsSubstr("flash") ||
    containsSubstr("lite") ||
    hasToken("8b") ||
    containsSubstr("scout")
  )
    return "cheap";

  // Expensive tier: flagship/reasoning models
  if (
    containsSubstr("opus") ||
    hasToken("o1") ||
    hasToken("o3") ||
    containsSubstr("o3-pro") ||
    (containsSubstr("gpt-5") && !hasToken("mini") && !hasToken("nano")) ||
    (containsSubstr("gemini-3") && containsSubstr("pro") && !containsSubstr("flash") && !containsSubstr("lite")) ||
    containsSubstr("-r1") || m.endsWith("r1") ||
    containsSubstr("k2.5")
  )
    return "expensive";

  return "moderate"; // sonnet, gpt-4.x, gemini-2.5-pro, deepseek-v3, llama-405b, etc.
}

function tierLabel(tier: CostTier): string {
  switch (tier) {
    case "expensive":
      return color(C.red, "$$$ expensive");
    case "moderate":
      return color(C.yellow, "$$ moderate");
    case "cheap":
      return color(C.green, "$   cheap");
  }
}

function tierColor(tier: CostTier): string {
  switch (tier) {
    case "expensive":
      return C.red;
    case "moderate":
      return C.yellow;
    case "cheap":
      return C.green;
  }
}

// ─── Task Nature Classification ──────────────────────────────────────────────

export function classifyTaskNature(titles: string[], agentName: string): TaskNature {
  // Agent name gives strong signal
  if (agentName === "browser") return "browser";
  if (agentName === "review") return "review";
  if (agentName === "docs-lookup") return "docs";
  if (agentName === "build" || agentName === "plan") return "orchestration";

  // For other agents, classify by title keywords
  const allText = titles.join(" ").toLowerCase();

  const readKeywords = [
    "explore",
    "find",
    "check",
    "investigate",
    "analyze",
    "search",
    "look",
    "research",
    "inspect",
    "discover",
  ];
  const writeKeywords = [
    "fix",
    "write",
    "create",
    "add",
    "update",
    "implement",
    "rewrite",
    "refactor",
    "rename",
    "remove",
    "delete",
    "change",
    "modify",
    "parallelize",
  ];

  const readScore = readKeywords.filter((k) => allText.includes(k)).length;
  const writeScore = writeKeywords.filter((k) => allText.includes(k)).length;

  if (readScore > 0 && writeScore === 0) return "read-only";
  if (writeScore > 0 && readScore === 0) return "write";
  if (readScore > 0 && writeScore > 0) return "mixed";
  return "unknown";
}

// ─── Agent Metrics Builder ───────────────────────────────────────────────────

export function buildAgentMetrics(
  llmCalls: LlmCall[],
  sessions: SessionCreation[]
): Map<string, AgentMetrics> {
  // Filter out internal agents
  const relevantCalls = llmCalls.filter(
    (c) => c.agent !== "title" && c.agent !== "compaction"
  );

  // Build a map: sessionID -> agent (from actual LLM calls)
  const sessionToAgent = new Map<string, string>();
  const sessionToMode = new Map<string, string>();
  for (const call of relevantCalls) {
    if (!sessionToAgent.has(call.sessionID)) {
      sessionToAgent.set(call.sessionID, call.agent);
      sessionToMode.set(call.sessionID, call.mode);
    }
  }

  // Group LLM calls by agent, then track per-session call counts
  // Map: agent -> sessionID -> call[]
  const agentSessionCalls = new Map<string, Map<string, LlmCall[]>>();

  for (const call of relevantCalls) {
    if (!agentSessionCalls.has(call.agent)) {
      agentSessionCalls.set(call.agent, new Map());
    }
    const sessionMap = agentSessionCalls.get(call.agent)!;
    if (!sessionMap.has(call.sessionID)) {
      sessionMap.set(call.sessionID, []);
    }
    sessionMap.get(call.sessionID)!.push(call);
  }

  // Build a map: sessionID -> cleaned title (from session creation events for subagent sessions)
  const sessionTitles = new Map<string, string>();
  for (const session of sessions) {
    if (session.parentID) {
      // Subagent session — strip the (@agent subagent) suffix
      const cleanTitle = session.title
        .replace(/\s*\(@\w[\w-]*\s+subagent\)/, "")
        .replace(/"/g, "")
        .trim();
      sessionTitles.set(session.id, cleanTitle);
    }
  }

  // Assemble AgentMetrics per agent
  const metrics = new Map<string, AgentMetrics>();

  for (const [agent, sessionMap] of agentSessionCalls.entries()) {
    const allCalls = [...sessionMap.values()].flat();

    // Model call counts
    const models = new Map<string, number>();
    let errorCount = 0;
    let mode = "unknown";
    for (const call of allCalls) {
      models.set(call.modelID, (models.get(call.modelID) ?? 0) + 1);
      if (call.isError) errorCount++;
      if (call.mode !== "primary") mode = call.mode;
      else if (mode === "unknown") mode = call.mode;
    }

    // Calls per session (only sessions that had calls)
    const callsPerSession = [...sessionMap.values()].map((c) => c.length);

    // Collect task descriptions from session titles
    const taskDescriptions: string[] = [];
    for (const sessionID of sessionMap.keys()) {
      const title = sessionTitles.get(sessionID);
      if (title) taskDescriptions.push(title);
    }

    const taskNature = classifyTaskNature(taskDescriptions, agent);

    metrics.set(agent, {
      agent,
      mode,
      models,
      totalCalls: allCalls.length,
      errorCount,
      sessionCount: sessionMap.size,
      callsPerSession,
      taskDescriptions,
      taskNature,
    });
  }

  return metrics;
}

export function buildDelegationMetrics(
  llmCalls: LlmCall[],
  sessions: SessionCreation[]
): Map<string, DelegationMetrics> {
  const result = new Map<string, DelegationMetrics>();

  // Find primary agents
  const primaryAgents = new Set<string>();
  for (const call of llmCalls) {
    if (call.mode === "primary" && call.agent !== "title" && call.agent !== "compaction") {
      primaryAgents.add(call.agent);
    }
  }

  // Build session parentage map: parentSessionID -> child sessions
  // First, map sessionID -> agent (from LLM calls)
  const sessionToAgent = new Map<string, string>();
  for (const call of llmCalls) {
    if (!sessionToAgent.has(call.sessionID)) {
      sessionToAgent.set(call.sessionID, call.agent);
    }
  }

  // Map parentID -> array of child session creations
  const childSessions = new Map<string, SessionCreation[]>();
  for (const session of sessions) {
    if (session.parentID) {
      if (!childSessions.has(session.parentID)) {
        childSessions.set(session.parentID, []);
      }
      childSessions.get(session.parentID)!.push(session);
    }
  }

  for (const agent of primaryAgents) {
    // Get all sessions for this primary agent
    const agentSessionIDs = new Set<string>();
    for (const call of llmCalls) {
      if (call.agent === agent && call.mode === "primary") {
        agentSessionIDs.add(call.sessionID);
      }
    }

    // Count direct calls per session and subagent spawns per session
    let totalDirectCalls = 0;
    let totalSubagentSpawns = 0;
    const subagentBreakdown = new Map<string, number>();
    const heavySessions: Array<{ sessionID: string; directCalls: number; subagentSpawns: number }> = [];

    // Sort all events by timestamp to compute streaks
    const allEvents: Array<{ timestamp: string; type: "call" | "spawn"; sessionID: string }> = [];

    for (const sessionID of agentSessionIDs) {
      // Count direct LLM calls in this session
      const directCalls = llmCalls.filter(
        (c) => c.sessionID === sessionID && c.agent === agent
      ).length;
      totalDirectCalls += directCalls;

      // Count subagent spawns from this session
      const children = childSessions.get(sessionID) ?? [];
      const spawns = children.length;
      totalSubagentSpawns += spawns;

      // Track which subagents were spawned
      for (const child of children) {
        const childAgent = sessionToAgent.get(child.id);
        if (childAgent) {
          subagentBreakdown.set(childAgent, (subagentBreakdown.get(childAgent) ?? 0) + 1);
        }
      }

      // Add events for streak calculation
      for (const call of llmCalls) {
        if (call.sessionID === sessionID && call.agent === agent) {
          allEvents.push({ timestamp: call.timestamp, type: "call", sessionID });
        }
      }
      for (const child of children) {
        allEvents.push({ timestamp: child.timestamp, type: "spawn", sessionID });
      }

      // Track heavy sessions (many direct calls, few delegations)
      if (directCalls >= 10) {
        heavySessions.push({ sessionID, directCalls, subagentSpawns: spawns });
      }
    }

    // Sort events by timestamp to find longest non-delegated streak
    allEvents.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

    let longestStreak = 0;
    let currentStreak = 0;
    const streaksBetweenDelegations: number[] = [];

    for (const event of allEvents) {
      if (event.type === "call") {
        currentStreak++;
        if (currentStreak > longestStreak) longestStreak = currentStreak;
      } else {
        // spawn event resets streak
        if (currentStreak > 0) streaksBetweenDelegations.push(currentStreak);
        currentStreak = 0;
      }
    }
    if (currentStreak > 0) streaksBetweenDelegations.push(currentStreak);

    const avgCallsBetween = streaksBetweenDelegations.length > 0
      ? streaksBetweenDelegations.reduce((a, b) => a + b, 0) / streaksBetweenDelegations.length
      : totalDirectCalls; // if no delegations at all, the average is all calls

    // Sort heavy sessions by directCalls descending
    heavySessions.sort((a, b) => b.directCalls - a.directCalls);

    result.set(agent, {
      agent,
      directCalls: totalDirectCalls,
      subagentSpawns: totalSubagentSpawns,
      delegationRatio: totalDirectCalls > 0 ? totalSubagentSpawns / totalDirectCalls : 0,
      avgCallsBeforeDelegation: Math.round(avgCallsBetween * 10) / 10,
      longestNonDelegatedStreak: longestStreak,
      subagentBreakdown,
      heavySessions: heavySessions.slice(0, 5), // top 5 heaviest
    });
  }

  return result;
}

// ─── Statistics helpers ──────────────────────────────────────────────────────

export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? (sorted[mid - 1] + sorted[mid]) / 2
    : sorted[mid];
}

export function avg(values: number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

// ─── Recommendation Engine ───────────────────────────────────────────────────

export function generateRecommendations(
  metrics: Map<string, AgentMetrics>,
  agentConfigs: Map<string, AgentConfig>,
  totalCalls: number,
  userConfig?: UserConfig | null
): Recommendation[] {
  const recommendations: Recommendation[] = [];

  // Count total expensive calls for impact percentage calculation
  let totalExpensiveCalls = 0;
  for (const m of metrics.values()) {
    for (const [modelID, count] of m.models.entries()) {
      if (getModelCostTier(modelID) === "expensive") totalExpensiveCalls += count;
    }
  }

  const coveredByRule1 = new Set<string>();

  // Helper: get primary (most used) model for an agent
  function primaryModel(m: AgentMetrics): [string, number] {
    let best: [string, number] = ["", 0];
    for (const [modelID, count] of m.models.entries()) {
      if (count > best[1]) best = [modelID, count];
    }
    return best;
  }

  // Helper: resolve the suggested model for a given cost tier.
  // If the user has configured preferred models, use them directly.
  // Otherwise fall back to inferring a provider prefix from the agent's config or log data.
  function getModelForTier(tier: CostTier, agent?: string): string {
    // If user has configured preferences, use them directly
    if (userConfig?.preferredModels) {
      return userConfig.preferredModels[tier];
    }
    // Fallback: try to build from agent's provider prefix (legacy behavior)
    if (agent) {
      const config = agentConfigs.get(agent);
      if (config?.model) {
        const slash = config.model.lastIndexOf("/");
        if (slash >= 0) {
          const provider = config.model.slice(0, slash);
          const fallbackShort = tier === "cheap" ? "claude-haiku-4.5" : "claude-sonnet-4.6";
          return `${provider}/${fallbackShort}`;
        }
      }
      const m = metrics.get(agent);
      if (m) {
        const [logModel] = primaryModel(m);
        if (logModel.includes("/")) {
          const slash = logModel.lastIndexOf("/");
          const fallbackShort = tier === "cheap" ? "claude-haiku-4.5" : "claude-sonnet-4.6";
          return `${logModel.slice(0, slash)}/${fallbackShort}`;
        }
      }
    }
    // Last resort
    return tier === "cheap" ? "claude-haiku-4.5" : "claude-sonnet-4.6";
  }

  // Rule 1: subagent on expensive model doing read-only/docs tasks → downgrade
  // Rule 1a: complex read-only work (median >3 calls/session) → sonnet
  // Rule 1b: trivially simple work (median ≤3 calls/session) → haiku
  for (const [agent, m] of metrics.entries()) {
    if (m.mode !== "subagent") continue;
    const [topModel, topCount] = primaryModel(m);
    if (getModelCostTier(topModel) !== "expensive") continue;
    if (m.taskNature !== "read-only" && m.taskNature !== "docs") continue;

    const pct = totalExpensiveCalls > 0
      ? Math.round((topCount / totalExpensiveCalls) * 100)
      : 0;
    let priority: Recommendation["priority"] = "low";
    if (topCount > 50) priority = "high";
    else if (topCount > 10) priority = "medium";

    // Rule 1b: trivially simple work → haiku (skip the sonnet intermediate)
    const med = median(m.callsPerSession);
    const isTrivial = med <= 3 && m.callsPerSession.length > 0;

    const suggestedModel = isTrivial
      ? getModelForTier("cheap", agent)
      : getModelForTier("moderate", agent);

    const reason = isTrivial
      ? `Trivially simple ${m.taskNature} tasks (median ${med} calls/session) — haiku can handle this`
      : `Subagent doing ${m.taskNature} tasks on expensive model`;

    recommendations.push({
      type: "downgrade",
      priority,
      agent,
      currentModel: topModel,
      suggestedModel,
      reason,
      impact: `${pct}% of expensive-tier calls`,
      callCount: topCount,
      sessionCount: m.sessionCount,
    });

    coveredByRule1.add(agent);
  }

  // Rule 2: subagent on expensive model (any tasks, not already covered by Rule 1)
  for (const [agent, m] of metrics.entries()) {
    if (coveredByRule1.has(agent)) continue;
    if (m.mode !== "subagent") continue;
    const [topModel, topCount] = primaryModel(m);
    if (getModelCostTier(topModel) !== "expensive") continue;

    const pct = totalExpensiveCalls > 0
      ? Math.round((topCount / totalExpensiveCalls) * 100)
      : 0;

    const suggestedModel = getModelForTier("moderate", agent);

    recommendations.push({
      type: "downgrade",
      priority: "medium",
      agent,
      currentModel: topModel,
      suggestedModel,
      reason: `Subagent on expensive model (task nature: ${m.taskNature})`,
      impact: `${pct}% of expensive-tier calls`,
      callCount: topCount,
      sessionCount: m.sessionCount,
    });
  }

  // Rule 3: Config awareness
  // 3a: Agent without explicit config → suggest pinning
  // 3b: Agent with config but using a DIFFERENT model → flag the mismatch
  for (const [agent, m] of metrics.entries()) {
    const config = agentConfigs.get(agent);
    const [topModel] = primaryModel(m);

    if (!config?.model) {
      // No config at all → pin
      recommendations.push({
        type: "pin-config",
        priority: "low",
        agent,
        currentModel: topModel || undefined,
        suggestedModel: topModel,
        reason: "No explicit model configured — pin to prevent drift",
        impact: "Prevents accidental model drift",
        callCount: m.totalCalls,
        sessionCount: m.sessionCount,
      });
    } else {
      // Has config — check if actual usage matches
      const configShort = shortModel(config.model).toLowerCase();
      const actualShort = shortModel(topModel).toLowerCase();
      if (configShort !== actualShort) {
        // Already covered by a downgrade rule? Skip if so
        const alreadyCovered = recommendations.some(
          (r) => r.agent === agent && r.type === "downgrade"
        );
        if (!alreadyCovered) {
          recommendations.push({
            type: "pin-config",
            priority: "low",
            agent,
            currentModel: topModel || undefined,
            suggestedModel: config.model,
            reason: `Configured for ${shortModel(config.model)} but primarily using ${shortModel(topModel)} — align config or usage`,
            impact: `${m.totalCalls} calls not matching configured model`,
            callCount: m.totalCalls,
            sessionCount: m.sessionCount,
          });
        }
      }
    }
  }

  // Rule 4: New agent ideas

  // 4a: Agents with mixed task nature and high call count → suggest splitting
  for (const [agent, m] of metrics.entries()) {
    if (m.taskNature !== "mixed") continue;
    if (m.totalCalls < 20) continue;

    const [topModel] = primaryModel(m);
    const tier = getModelCostTier(topModel);
    if (tier !== "moderate" && tier !== "expensive") continue;

    // Count simple sessions (≤4 calls)
    const simpleSessions = m.callsPerSession.filter((c) => c <= 4).length;
    if (simpleSessions < Math.ceil(m.sessionCount * 0.3)) continue;

    recommendations.push({
      type: "new-agent",
      priority: "low",
      agent,
      suggestedModel: getModelForTier("cheap"),
      reason: `Mixed read+write tasks — ${simpleSessions} of ${m.sessionCount} sessions are simple (≤4 calls)`,
      impact: `Could move ~${simpleSessions * Math.round(avg(m.callsPerSession.filter((c) => c <= 4)))} calls to cheap tier`,
      callCount: m.totalCalls,
      sessionCount: m.sessionCount,
      suggestedAgentName: "search",
      suggestedAgentConfig: [
        "---",
        "description: Fast file and code search using glob and grep patterns.",
        "mode: subagent",
        "model: " + getModelForTier("cheap"),
        "---",
        "You are a file search specialist. Use glob, grep, and read tools to quickly locate",
        "files, code patterns, and configuration. Return concise, structured findings.",
      ].join("\n"),
    });
  }

  // 4b: Explore-like agent where many sessions are simple lookups → suggest search agent on haiku
  for (const [agent, m] of metrics.entries()) {
    if (m.taskNature !== "read-only") continue;
    if (m.sessionCount < 5) continue;

    const simpleSessions = m.callsPerSession.filter((c) => c <= 5).length;
    const simpleRatio = simpleSessions / m.sessionCount;
    if (simpleRatio < 0.5) continue;

    const [topModel] = primaryModel(m);
    const tier = getModelCostTier(topModel);
    // Only suggest if not already on cheap
    if (tier === "cheap") continue;

    const estimatedMovableCalls = simpleSessions * Math.round(avg(m.callsPerSession.filter((c) => c <= 5)));

    // Check we haven't already suggested a search agent split from rule 4a
    const alreadySuggested = recommendations.some(
      (r) => r.type === "new-agent" && r.suggestedAgentName === "search"
    );

    if (!alreadySuggested) {
      recommendations.push({
        type: "new-agent",
        priority: "low",
        agent,
        suggestedModel: getModelForTier("cheap"),
        reason: `${simpleSessions} of ${m.sessionCount} ${agent} sessions are simple lookups (≤5 calls)`,
        impact: `Potential savings: Move ~${estimatedMovableCalls} calls from ${tier} to cheap tier`,
        callCount: m.totalCalls,
        sessionCount: m.sessionCount,
        suggestedAgentName: "search",
        suggestedAgentConfig: [
          "---",
          "description: Fast file and code search using glob and grep patterns.",
          "mode: subagent",
          "model: " + getModelForTier("cheap"),
          "---",
          "You are a file search specialist. Use glob, grep, and read tools to quickly locate",
          "files, code patterns, and configuration. Return concise, structured findings.",
        ].join("\n"),
      });
    }
  }

  // 4c: Agent on moderate tier with very simple tasks (median ≤3 calls/session) → suggest cheap tier
  // Skip agents with specialized task natures that warrant higher quality
  for (const [agent, m] of metrics.entries()) {
    if (m.sessionCount < 2) continue;
    if (m.taskNature === "review" || m.taskNature === "browser" || m.taskNature === "orchestration") continue;
    const [topModel] = primaryModel(m);
    if (getModelCostTier(topModel) !== "moderate") continue;
    const med = median(m.callsPerSession);
    if (med > 3) continue;

    // Don't double-suggest if we already have a downgrade or new-agent for this agent
    const alreadySuggested = recommendations.some(
      (r) => r.agent === agent && (r.type === "downgrade" || r.type === "new-agent")
    );
    if (alreadySuggested) continue;

    const cheapModel = getModelForTier("cheap", agent);

    recommendations.push({
      type: "downgrade",
      priority: "low",
      agent,
      currentModel: topModel,
      suggestedModel: cheapModel,
      reason: `Simple tasks with median ${med} calls/session — cheap tier may suffice`,
      impact: `Could shift ${m.totalCalls} calls from moderate to cheap tier`,
      callCount: m.totalCalls,
      sessionCount: m.sessionCount,
    });
  }

  // Sort: high priority first, then by call count descending
  const priorityOrder = { high: 0, medium: 1, low: 2 };
  recommendations.sort((a, b) => {
    const pd = priorityOrder[a.priority] - priorityOrder[b.priority];
    if (pd !== 0) return pd;
    return b.callCount - a.callCount;
  });

  return recommendations;
}

// ─── Suggest Mode ─────────────────────────────────────────────────────────────

export function buildSuggestedConfig(
  agent: string,
  agentConfigs: Map<string, AgentConfig>,
  suggestedModel: string
): string {
  const existing = agentConfigs.get(agent);
  const lines: string[] = ["---"];
  if (existing?.name && existing.name !== agent) lines.push(`name: ${existing.name}`);
  if (existing?.description) lines.push(`description: ${existing.description}`);
  if (existing?.mode) lines.push(`mode: ${existing.mode}`);
  lines.push(`model: ${suggestedModel}`);
  if (existing?.temperature !== undefined)
    lines.push(`temperature: ${existing.temperature}`);
  lines.push("---");
  return lines.join("\n");
}

function printBar(count: number, total: number, width: number = 20): string {
  const filled = total > 0 ? Math.round((count / total) * width) : 0;
  return "█".repeat(filled);
}

export function runSuggest(parsed: ParsedLog, sourceLabel: string, configDir: string, writeConfigsDir?: string, noConfig?: boolean): void {
  console.log(
    `\n${bold("OpenCode Agent Suggestions")} ${dim("─".repeat(40))}\n`
  );

  const { llmCalls, sessions } = parsed;
  const agentConfigs = noConfig ? new Map<string, AgentConfig>() : loadAgentConfigs(configDir);

  const relevantCalls = llmCalls.filter(
    (c) => c.agent !== "title" && c.agent !== "compaction"
  );
  const totalCalls = relevantCalls.length;

  if (totalCalls === 0) {
    console.log(color(C.yellow, "No LLM calls found in this log."));
    return;
  }

  const metrics = buildAgentMetrics(llmCalls, sessions);

  // Show note about config context
  const configuredAgents = [...agentConfigs.keys()].filter(a => agentConfigs.get(a)?.model);
  const activeAgents = [...metrics.keys()];
  const unconfiguredActive = activeAgents.filter(a => !agentConfigs.has(a) || !agentConfigs.get(a)?.model);
  if (unconfiguredActive.length > 0) {
    console.log(`${bold("📝 NOTE")}`);
    console.log(`  ${unconfiguredActive.length} active agent${unconfiguredActive.length !== 1 ? "s have" : " has"} no model config: ${color(C.yellow, unconfiguredActive.join(", "))}`);
    console.log(`  ${dim("Configs loaded from current disk state — may not reflect historical config")}`);
    console.log();
  }

  // ── Cost Profile ─────────────────────────────────────────────────────────
  const tierCounts = new Map<CostTier, number>([
    ["expensive", 0],
    ["moderate", 0],
    ["cheap", 0],
  ]);
  for (const call of relevantCalls) {
    const tier = getModelCostTier(call.modelID);
    tierCounts.set(tier, (tierCounts.get(tier) ?? 0) + 1);
  }

  console.log(`${bold("📊 CURRENT COST PROFILE")}\n`);
  const tierOrder: CostTier[] = ["expensive", "moderate", "cheap"];
  const maxLabelW = 14;
  const maxCountW = 6;

  console.log(
    `  ${pad(dim("Model Tier"), maxLabelW)}  ${pad(dim("Calls"), maxCountW)}  ${dim("% of Total")}`
  );
  for (const tier of tierOrder) {
    const count = tierCounts.get(tier) ?? 0;
    const pct = Math.round((count / totalCalls) * 100);
    const bar = printBar(count, totalCalls, 20);
    const label = tierLabel(tier);
    console.log(
      `  ${pad(label, maxLabelW + 14)}  ${pad(String(count), maxCountW)}  ${pad(String(pct) + "%", 5)}  ${color(tierColor(tier), bar)}`
    );
  }
  console.log();

  // ── Recommendations ───────────────────────────────────────────────────────
  const userConfig = loadUserConfig();
  const recommendations = generateRecommendations(metrics, agentConfigs, totalCalls, userConfig);

  console.log(`${bold("💡 RECOMMENDATIONS")}\n`);

  const downgradeRecs = recommendations.filter((r) => r.type === "downgrade" || r.type === "pin-config");
  const newAgentRecs = recommendations.filter((r) => r.type === "new-agent");

  if (downgradeRecs.length === 0 && newAgentRecs.length === 0) {
    console.log(`  ${color(C.green, "✓ No significant optimization opportunities found.")}`);
  }

  let recIndex = 1;

  for (const rec of downgradeRecs) {
    const m = metrics.get(rec.agent)!;
    const priorityStr = rec.priority === "high"
      ? color(C.red, "[HIGH]")
      : rec.priority === "medium"
      ? color(C.yellow, "[MEDIUM]")
      : color(C.green, "[LOW]");

    const icon = rec.type === "downgrade" ? "⬇" : "📌";
    const currentShort = rec.currentModel ? shortModel(rec.currentModel) : "";
    const suggestedShort = shortModel(rec.suggestedModel);

    const titleLine = rec.type === "downgrade"
      ? `${icon} Downgrade ${bold(rec.agent)}: ${color(C.red, currentShort)} → ${color(C.cyan, suggestedShort)}`
      : `${icon} Pin ${bold(rec.agent)} config: ${color(C.cyan, suggestedShort)}`;

    console.log(`  ${pad(String(recIndex) + ". " + titleLine, 60)} ${priorityStr}`);

    // Stats line
    const avgCalls = m.callsPerSession.length > 0 ? avg(m.callsPerSession).toFixed(1) : "?";
    const medCalls = m.callsPerSession.length > 0 ? median(m.callsPerSession).toFixed(0) : "?";
    console.log(
      `     ${rec.callCount} calls across ${rec.sessionCount} session${rec.sessionCount !== 1 ? "s" : ""} ` +
      `(avg ${avgCalls}/session, median ${medCalls})`
    );

    // Nature / reason
    if (rec.type === "downgrade") {
      const nature = m.taskNature;
      const keywords = m.taskDescriptions
        .join(" ")
        .toLowerCase()
        .split(/\s+/)
        .filter((w) =>
          [
            "explore", "find", "check", "investigate", "analyze",
            "search", "fix", "write", "create", "update", "implement",
            "review", "research", "rewrite", "refactor",
          ].includes(w)
        );
      const uniqueKeywords = [...new Set(keywords)].slice(0, 6);
      if (uniqueKeywords.length > 0) {
        console.log(
          `     Task nature: ${color(C.cyan, nature)} — ` +
          uniqueKeywords.join(", ")
        );
      } else {
        console.log(`     Task nature: ${color(C.cyan, nature)}`);
      }
    } else {
      // pin-config
      const tier = rec.currentModel ? tierLabel(getModelCostTier(rec.currentModel)) : "";
      console.log(`     Currently using ${tier} — make explicit to prevent drift`);
    }

    // Impact
    console.log(`     ${dim("Impact:")} ${rec.impact}`);

    // Sample tasks (downgrade only, up to 3)
    if (rec.type === "downgrade" && m.taskDescriptions.length > 0) {
      console.log(`     ${dim("Sample tasks:")}`);
      for (const t of m.taskDescriptions.slice(0, 3)) {
        console.log(`       ${dim("•")} ${t}`);
      }
    }

    console.log();
    recIndex++;
  }

  if (newAgentRecs.length > 0) {
    console.log(`  ${bold("🆕 NEW AGENT IDEAS")}\n`);
    for (const rec of newAgentRecs) {
      const suggestedShort = shortModel(rec.suggestedModel);
      console.log(
        `  ${recIndex}. Consider: ${color(C.cyan, `"${rec.suggestedAgentName ?? "new-agent"}"`)} agent with ${color(C.green, suggestedShort)}`
      );
      console.log(`     ${rec.reason}`);
      console.log(`     ${rec.impact}`);
      console.log();
      recIndex++;
    }
  }

  // ── Suggested Configs ─────────────────────────────────────────────────────
  console.log(`${bold("📋 SUGGESTED CONFIGS")}\n`);
  console.log(`  Copy these to ${dim("~/.config/opencode/agents/")}\n`);

  const configSuggestions: Array<{ filename: string; label: string; content: string }> = [];

  for (const rec of recommendations) {
    if (rec.type === "new-agent" && rec.suggestedAgentConfig) {
      const filename = `${rec.suggestedAgentName ?? "new-agent"}.md`;
      if (!configSuggestions.some((c) => c.filename === filename)) {
        configSuggestions.push({
          filename,
          label: `${filename} (NEW)`,
          content: rec.suggestedAgentConfig,
        });
      }
      continue;
    }

    if (rec.type === "downgrade" || rec.type === "pin-config") {
      const filename = `${rec.agent}.md`;
      const existing = agentConfigs.get(rec.agent);
      const label = existing?.model
        ? `${filename} (update model line)`
        : `${filename} (add model line)`;
      const content = buildSuggestedConfig(rec.agent, agentConfigs, rec.suggestedModel);
      if (!configSuggestions.some((c) => c.filename === filename)) {
        configSuggestions.push({ filename, label, content });
      }
    }
  }

  for (const { label, content } of configSuggestions) {
    const divider = "─".repeat(Math.max(0, 50 - label.length - 4));
    console.log(`  ${dim("─── ")}${bold(label)} ${dim(divider)}`);
    for (const line of content.split("\n")) {
      console.log(`  ${color(C.gray, line)}`);
    }
    console.log();
  }

  // ── Estimated Impact ──────────────────────────────────────────────────────
  console.log(`${bold("💰 ESTIMATED IMPACT")}\n`);

  // Calculate "after" tier counts by applying downgrade recommendations
  const afterCounts = new Map<CostTier, number>([
    ["expensive", tierCounts.get("expensive") ?? 0],
    ["moderate", tierCounts.get("moderate") ?? 0],
    ["cheap", tierCounts.get("cheap") ?? 0],
  ]);

  for (const rec of recommendations) {
    if (rec.type !== "downgrade") continue;
    if (!rec.currentModel) continue;
    const fromTier = getModelCostTier(rec.currentModel);
    const toTier = getModelCostTier(rec.suggestedModel);
    if (fromTier === toTier) continue;

    afterCounts.set(fromTier, (afterCounts.get(fromTier) ?? 0) - rec.callCount);
    afterCounts.set(toTier, (afterCounts.get(toTier) ?? 0) + rec.callCount);
  }

  const beforeExp = tierCounts.get("expensive") ?? 0;
  const beforeMod = tierCounts.get("moderate") ?? 0;
  const beforeCheap = tierCounts.get("cheap") ?? 0;

  const afterExp = afterCounts.get("expensive") ?? 0;
  const afterMod = afterCounts.get("moderate") ?? 0;
  const afterCheap = afterCounts.get("cheap") ?? 0;

  const beforePcts = [beforeExp, beforeMod, beforeCheap].map((n) =>
    Math.round((n / totalCalls) * 100) + "%"
  );
  const afterPcts = [afterExp, afterMod, afterCheap].map((n) =>
    Math.round((n / totalCalls) * 100) + "%"
  );

  console.log(
    `  Before:  ${color(C.red, String(beforeExp))} expensive / ${color(C.yellow, String(beforeMod))} moderate / ${color(C.green, String(beforeCheap))} cheap` +
    `  ${dim(`(${beforePcts.join("/")})`)} `
  );
  console.log(
    `  After:   ${color(C.red, String(afterExp))} expensive / ${color(C.yellow, String(afterMod))} moderate / ${color(C.green, String(afterCheap))} cheap` +
    `  ${dim(`(${afterPcts.join("/")})`)} `
  );
  console.log();

  if (beforeExp > 0 && afterExp < beforeExp) {
    const reduction = Math.round(((beforeExp - afterExp) / beforeExp) * 100);
    console.log(
      `  ${color(C.green, `Expensive-tier calls reduced by ~${reduction}%`)}`
    );
  } else {
    console.log(`  ${color(C.green, "No expensive-tier changes estimated.")}`);
  }

  console.log();

  // ── Delegation Analysis ─────────────────────────────────────────────────
  const delegation = buildDelegationMetrics(llmCalls, sessions);
  if (delegation.size > 0) {
    console.log(`${bold("🔄 DELEGATION ANALYSIS")}\n`);

    for (const [agent, dm] of delegation.entries()) {
      const ratio = dm.delegationRatio.toFixed(2);
      const efficiency = dm.delegationRatio >= 0.3
        ? color(C.green, "good")
        : dm.delegationRatio >= 0.1
        ? color(C.yellow, "moderate")
        : color(C.red, "low");

      console.log(`  ${bold(agent)} (primary agent)`);
      console.log(`     Direct LLM calls: ${color(C.brightWhite, String(dm.directCalls))}   Subagent spawns: ${color(C.brightWhite, String(dm.subagentSpawns))}   Ratio: ${ratio} (${efficiency})`);
      console.log(`     Avg calls between delegations: ${dm.avgCallsBeforeDelegation}   Longest streak: ${dm.longestNonDelegatedStreak}`);

      if (dm.subagentBreakdown.size > 0) {
        const breakdown = [...dm.subagentBreakdown.entries()]
          .sort((a, b) => b[1] - a[1])
          .map(([a, n]) => `${a}×${n}`)
          .join("  ");
        console.log(`     Delegates to: ${breakdown}`);
      }

      if (dm.heavySessions.length > 0) {
        console.log(`     ${dim("Heavy sessions (≥10 direct calls):")}`);
        for (const hs of dm.heavySessions.slice(0, 3)) {
          const delegatedStr = hs.subagentSpawns > 0
            ? `${hs.subagentSpawns} delegations`
            : color(C.red, "0 delegations");
          console.log(
            `       ${dim("•")} ${dim(hs.sessionID.slice(0, 12) + "…")} ` +
            `${hs.directCalls} direct calls, ${delegatedStr}`
          );
        }
      }

      console.log();
    }
  }

  if (writeConfigsDir) {
    // Write each suggested config file to the specified directory
    try {
      fs.mkdirSync(writeConfigsDir, { recursive: true });
    } catch (err: unknown) {
      const e = err as Error;
      console.log(`  ❌ Failed to create directory ${writeConfigsDir}: ${e.message}`);
      console.log();
      return;
    }

    let writtenCount = 0;
    for (const { filename, content } of configSuggestions) {
      const destPath = path.join(writeConfigsDir, filename);
      try {
        fs.writeFileSync(destPath, content, "utf-8");
        console.log(`  ✅ Wrote ${filename} to ${writeConfigsDir}/`);
        writtenCount++;
      } catch (err: unknown) {
        const e = err as Error;
        console.log(`  ❌ Failed to write ${filename}: ${e.message}`);
      }
    }

    if (writtenCount > 0) {
      console.log(`  Wrote ${writtenCount} config file${writtenCount !== 1 ? "s" : ""} to ${writeConfigsDir}/`);
    }
    console.log();
  } else {
    console.log(
      `  ${dim("Use --write-configs <dir> to write these files")}`
    );
    console.log();
  }
}

// ─── Summary Mode ─────────────────────────────────────────────────────────────

function runSummary(parsed: ParsedLog, sourceLabel: string, configDir: string, noConfig?: boolean): void {
  console.log(
    `\n${bold("OpenCode Log Analyzer")} ${dim("─".repeat(50))}`
  );
  console.log(`${dim("Source:")} ${sourceLabel}\n`);

  // Use the passed-in parsed log
  const { llmCalls, sessions, errorCount } = parsed;

  if (llmCalls.length === 0 && sessions.length === 0) {
    console.log(color(C.yellow, "No LLM calls or sessions found in this log."));
    return;
  }

  // ── Timeline ─────────────────────────────────────────────────────────────
  const allTimestamps = llmCalls.map((c) => c.timestamp);
  const firstTs = allTimestamps[0];
  const lastTs = allTimestamps[allTimestamps.length - 1];

  if (firstTs && lastTs) {
    const duration = formatDuration(firstTs, lastTs);
    console.log(
      `${bold("📅 Timeline")}  ${color(C.cyan, extractTime(firstTs))} → ` +
        `${color(C.cyan, extractTime(lastTs))} ${dim(`(${duration})`)}`
    );
    console.log();
  }

  // ── Totals ────────────────────────────────────────────────────────────────
  const nonTitleCalls = llmCalls.filter((c) => c.agent !== "title" && c.agent !== "compaction");
  const nonTitleErrors = nonTitleCalls.filter((c) => c.isError).length;

  console.log(
    `${bold("📊 Totals")}  ` +
      `${color(C.brightWhite, String(nonTitleCalls.length))} LLM calls  ` +
      `${color(C.brightWhite, String(sessions.length))} sessions  ` +
      (nonTitleErrors > 0
        ? `${color(C.red, `${nonTitleErrors} errors`)}`
        : `${color(C.green, "0 errors")}`)
  );

  const titleCalls = llmCalls.filter((c) => c.agent === "title" || c.agent === "compaction");
  if (titleCalls.length > 0) {
    console.log(
      `         ${dim(`(+${titleCalls.length} internal calls: title/compaction)`)}`
    );
  }
  console.log();

  // ── Calls by Model ────────────────────────────────────────────────────────
  console.log(`${bold("🧠 LLM Calls by Model")}`);
  const byModel = aggregateByModel(nonTitleCalls);
  const modelEntries = [...byModel.entries()].sort((a, b) => b[1] - a[1]);
  for (const [model, count] of modelEntries) {
    const bar = "█".repeat(Math.min(30, Math.ceil((count / nonTitleCalls.length) * 30)));
    console.log(
      `  ${pad(colorModel(model), 30)}  ${pad(String(count), 4)} ${dim(bar)}`
    );
  }
  console.log();

  // ── Calls by Agent ────────────────────────────────────────────────────────
  console.log(`${bold("🤖 LLM Calls by Agent")}`);
  const byAgent = aggregateByAgent(nonTitleCalls);
  const agentEntries = [...byAgent.entries()].sort(
    (a, b) => b[1].totalCalls - a[1].totalCalls
  );

  for (const [, summary] of agentEntries) {
    const emoji = agentEmoji(summary.mode);
    const modeLabel = dim(`(${summary.mode})`);
    const modelBreakdown = [...summary.models.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([m, n]) => `${colorModel(m)} ×${n}`)
      .join(dim(", "));
    const errStr =
      summary.errorCount > 0
        ? ` ${color(C.red, `⚠ ${summary.errorCount} err`)}`
        : "";
    console.log(
      `  ${emoji} ${pad(bold(summary.agent), 20)} ${modeLabel}  ` +
        `${pad(String(summary.totalCalls), 4)} calls  ${modelBreakdown}${errStr}`
    );
  }
  console.log();

  // ── Sessions ──────────────────────────────────────────────────────────────
  const parentSessions = sessions.filter((s) => !s.parentID);
  const subagentSessions = sessions.filter((s) => !!s.parentID);
  console.log(`${bold("📋 Sessions")}`);
  console.log(
    `  ${color(C.brightWhite, String(parentSessions.length))} parent sessions  ` +
      `${color(C.brightWhite, String(subagentSessions.length))} subagent sessions`
  );
  if (subagentSessions.length > 0) {
    console.log();
    // Group subagent sessions by their title pattern to extract agent names
    for (const s of subagentSessions.slice(0, 10)) {
      const agentMatch = s.title.match(/@(\w+)\s+subagent\)?/);
      const agentName = agentMatch ? agentMatch[1] : "?";
      const cleanTitle = s.title
        .replace(/\s*\(@\w+\s+subagent\)/, "")
        .replace(/"/g, "");
      console.log(
        `  ${dim(extractTime(s.timestamp))}  ${color(C.cyan, `@${agentName}`)}  ${cleanTitle}`
      );
    }
    if (subagentSessions.length > 10) {
      console.log(
        `  ${dim(`... and ${subagentSessions.length - 10} more`)}`
      );
    }
  }
  console.log();

  // ── Config Comparison ─────────────────────────────────────────────────────
  const agentConfigs = noConfig ? new Map<string, AgentConfig>() : loadAgentConfigs(configDir);
  if (agentConfigs.size > 0) {
    runCompareTable(byAgent, agentConfigs, false);
  }
}

// ─── Compare Mode ─────────────────────────────────────────────────────────────

function runCompare(parsed: ParsedLog, sourceLabel: string, configDir: string, noConfig?: boolean): void {
  console.log(
    `\n${bold("OpenCode Config vs Actual Usage")} ${dim("─".repeat(40))}`
  );
  console.log(`${dim("Source:")} ${sourceLabel}`);
  console.log(`${dim("Config:")} ${noConfig ? "(ignored — --no-config)" : resolvePath(configDir)}\n`);

  const { llmCalls } = parsed;
  const nonTitleCalls = llmCalls.filter(
    (c) => c.agent !== "title" && c.agent !== "compaction"
  );
  const byAgent = aggregateByAgent(nonTitleCalls);
  const agentConfigs = noConfig ? new Map<string, AgentConfig>() : loadAgentConfigs(configDir);

  runCompareTable(byAgent, agentConfigs, true);
}

/**
 * Print the configured vs actual model comparison table.
 * @param standalone - if true, print header and extra context
 */
function runCompareTable(
  byAgent: Map<string, AgentUsageSummary>,
  agentConfigs: Map<string, AgentConfig>,
  standalone: boolean
): void {
  if (standalone) {
    console.log(`${bold("📊 Configured vs Actual Model Usage")}\n`);
  } else {
    console.log(`${bold("🔍 Config vs Actual")}`);
  }

  // Collect all agent names from both configs and actual usage
  const allAgents = new Set([...agentConfigs.keys(), ...byAgent.keys()]);
  // Filter out internal agents
  const filteredAgents = [...allAgents].filter(
    (a) => a !== "title" && a !== "compaction"
  );

  const colW = { agent: 16, configured: 28, actual: 28, status: 10 };
  const header =
    `  ${pad(bold("Agent"), colW.agent)} ` +
    `${pad(bold("Configured Model"), colW.configured)} ` +
    `${pad(bold("Actual Model(s)"), colW.actual)} ` +
    bold("Status");

  console.log(header);
  console.log(
    `  ${dim("─".repeat(colW.agent + colW.configured + colW.actual + colW.status + 6))}`
  );

  for (const agentName of filteredAgents.sort()) {
    const config = agentConfigs.get(agentName);
    const usage = byAgent.get(agentName);

    const configuredModel = config?.model;
    const configuredShort = shortConfigModel(configuredModel);

    let actualModels = "(not used)";
    let status = dim("—");

    if (usage) {
      const modelList = [...usage.models.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([m]) => shortModel(m));
      actualModels = modelList.join(", ");

      if (!configuredModel) {
        status = dim("no config");
      } else {
        // Extract just the model part (after /) for comparison
        const configModelShort = shortModel(configuredModel);
        const allMatch = modelList.every((m) => m === configModelShort);

        if (allMatch) {
          status = color(C.green, "✓ match");
        } else {
          status = color(C.red, "✗ mismatch");
        }
      }
    }

    const agentLabel =
      `${agentEmoji(config?.mode ?? usage?.mode ?? "?")} ` +
      pad(bold(agentName), colW.agent - 2);

    console.log(
      `  ${agentLabel} ` +
        `${pad(colorModel(configuredModel ?? ""), colW.configured)} ` +
        `${pad(colorModel(actualModels === "(not used)" ? "" : actualModels), colW.actual)} ` +
        (actualModels === "(not used)" ? dim("(not used)") : status)
    );

    // If mismatch, show detail
    if (
      usage &&
      configuredModel &&
      status.includes("✗") &&
      !standalone
    ) {
      const configModelShort = shortModel(configuredModel);
      for (const [m, count] of usage.models.entries()) {
        const ms = shortModel(m);
        if (ms !== configModelShort) {
          console.log(
            `    ${color(C.yellow, "⚠")} ${dim("used")} ${colorModel(m)} ×${count} ` +
              `${dim("instead of")} ${color(C.cyan, configModelShort)}`
          );
        }
      }
    }
  }

  if (standalone) {
    console.log();
    // Summary of mismatches
    let mismatches = 0;
    for (const agentName of filteredAgents) {
      const config = agentConfigs.get(agentName);
      const usage = byAgent.get(agentName);
      if (config?.model && usage) {
        const configModelShort = shortModel(config.model);
        const allMatch = [...usage.models.keys()].every(
          (m) => shortModel(m) === configModelShort
        );
        if (!allMatch) mismatches++;
      }
    }
    if (mismatches === 0) {
      console.log(
        color(C.green, "✓ All active agents used their configured models.")
      );
    } else {
      console.log(
        color(
          C.red,
          `✗ ${mismatches} agent(s) used models different from their configuration.`
        )
      );
    }
    console.log();
  }
}

// ─── Watch Mode ───────────────────────────────────────────────────────────────

function runWatch(filePath: string, configDir: string, noConfig?: boolean): void {
  const agentConfigs = noConfig ? new Map<string, AgentConfig>() : loadAgentConfigs(configDir);

  console.log(
    `\n${bold("OpenCode Live Log Watcher")} ${dim("─".repeat(40))}`
  );
  console.log(`${dim("Watching:")} ${filePath}`);
  console.log(`${dim("Press Ctrl+C to stop")}\n`);

  // Track file position to only read new bytes
  let filePosition = fs.statSync(filePath).size;
  let lineBuffer = "";

  function processNewData() {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(filePath);
    } catch {
      return;
    }

    if (stat.size <= filePosition) return;

    // Read only the new bytes
    const fd = fs.openSync(filePath, "r");
    const bytesToRead = stat.size - filePosition;
    const buffer = Buffer.alloc(bytesToRead);
    fs.readSync(fd, buffer, 0, bytesToRead, filePosition);
    fs.closeSync(fd);
    filePosition = stat.size;

    lineBuffer += buffer.toString("utf-8");
    const lines = lineBuffer.split("\n");
    // Keep the last partial line in the buffer
    lineBuffer = lines.pop() ?? "";

    for (const line of lines) {
      if (!line.trim()) continue;
      const event = parseLine(line);
      if (!event) continue;

      if (isLlmCall(event)) {
        printWatchLlmCall(event, agentConfigs);
      } else if (isSessionCreation(event)) {
        printWatchSession(event);
      }
    }
  }

  // Use fs.watch for efficient file watching
  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(filePath, { persistent: true }, (eventType) => {
      if (eventType === "change") {
        processNewData();
      }
    });
  } catch {
    // Fall back to polling with fs.watchFile
    console.log(dim("(using polling fallback)"));
    fs.watchFile(filePath, { interval: 500 }, processNewData);
  }

  // Handle Ctrl+C gracefully
  process.on("SIGINT", () => {
    console.log(`\n${dim("Stopping watcher...")}`);
    if (watcher) watcher.close();
    fs.unwatchFile(filePath);
    process.exit(0);
  });
}

function printWatchLlmCall(
  call: LlmCall,
  agentConfigs: Map<string, AgentConfig>
): void {
  if (call.agent === "title" || call.agent === "compaction") return;

  const time = color(C.gray, `[${extractTime(call.timestamp)}]`);
  const emoji = agentEmoji(call.mode);
  const agentLabel = `${bold(call.agent)} ${dim(`(${call.mode})`)}`;
  const arrow = dim("→");
  const model = colorModel(call.modelID);

  // Check against config
  let statusSuffix = "";
  const config = agentConfigs.get(call.agent);
  if (config?.model) {
    const configShort = shortModel(config.model);
    const actualShort = shortModel(call.modelID);
    if (actualShort === configShort) {
      statusSuffix = ` ${color(C.green, "✓")}`;
    } else {
      statusSuffix = ` ${color(C.yellow, `⚠ expected: ${configShort}`)}`;
    }
  }

  if (call.isError) {
    console.log(
      `${time} ${color(C.red, "✗")} ${emoji} ${agentLabel} ${arrow} ${model} ${color(C.red, "ERROR")}${statusSuffix}`
    );
  } else {
    console.log(
      `${time} ${emoji} ${agentLabel} ${arrow} ${model}${statusSuffix}`
    );
  }
}

function printWatchSession(session: SessionCreation): void {
  const time = color(C.gray, `[${extractTime(session.timestamp)}]`);
  const isSubagent = !!session.parentID;

  if (!isSubagent) {
    // Parent session - less common, show briefly
    const cleanTitle = session.title
      .replace(/^New session - .*/, "New session")
      .replace(/"/g, "");
    console.log(`${time} ${color(C.blue, "🆕")} ${dim("New session:")} ${cleanTitle}`);
    return;
  }

  // Extract agent name from title pattern "@agentName subagent"
  const agentMatch = session.title.match(/@(\w[\w-]*)(?:\s+subagent)?/);
  const agentName = agentMatch ? agentMatch[1] : "?";
  const cleanTitle = session.title
    .replace(/\s*\(@\w+\s+subagent\)/, "")
    .replace(/"/g, "")
    .trim();

  console.log(
    `${time} ${color(C.brightBlue, "📋")} Session: ${color(C.white, `"${cleanTitle}"`)} ` +
      `${color(C.cyan, `(@${agentName})`)}`
  );
}

// ─── Install / Uninstall ──────────────────────────────────────────────────────

export async function runInstall(skipConfig = false): Promise<void> {
  const skillDir = resolvePath("~/.config/opencode/skills/analyze-usage");
  const skillFile = path.join(skillDir, "SKILL.md");
  const commandDir = resolvePath("~/.config/opencode/commands");
  const commandFile = path.join(commandDir, "analyze-usage.md");

  console.log(`\n${bold("OpenCode Agent Analyzer — Install")} ${dim("─".repeat(30))}\n`);

  // ── Interactive model selection (unless --skip-config) ─────────────────────
  if (!skipConfig) {
    console.log(`  Fetching available models from OpenCode...`);
    const modelsByProvider = discoverModels();

    if (modelsByProvider.size === 0) {
      console.log(
        `\n  ${color(C.yellow, "⚠")} Could not detect available models (is OpenCode installed?)`
      );
      console.log(
        `    Run ${color(C.cyan, "'opencode-agent-optimizer install'")} again after setting up OpenCode,`
      );
      const configDisplayPath = USER_CONFIG_PATH.replace(os.homedir(), "~");
      console.log(
        `    or manually edit ${color(C.cyan, configDisplayPath)}\n`
      );
    } else {
      const totalModels = [...modelsByProvider.values()].reduce((sum, ms) => sum + ms.length, 0);
      const providerList = [...modelsByProvider.keys()].sort();
      console.log(
        `  Found ${color(C.brightWhite, String(totalModels))} models across ` +
        `${color(C.brightWhite, String(providerList.length))} provider${providerList.length !== 1 ? "s" : ""}.\n`
      );

      // Helper: ask a numbered-list question and return the selected value
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      const ask = (question: string): Promise<string> =>
        new Promise((resolve) => rl.question(question, resolve));

      try {
        // ── Step 1: Choose providers ──────────────────────────────────────────
        console.log(`  Which providers do you use? (enter comma-separated numbers)`);
        providerList.forEach((p, idx) => {
          const count = modelsByProvider.get(p)?.length ?? 0;
          console.log(`    ${color(C.cyan, String(idx + 1))}. ${p} ${dim(`(${count} models)`)}`);
        });

        let selectedProviders: string[] = providerList; // default = all
        const providerAnswer = (await ask(`  > `)).trim();
        if (providerAnswer) {
          const indices = providerAnswer
            .split(",")
            .map((s) => parseInt(s.trim(), 10) - 1)
            .filter((n) => n >= 0 && n < providerList.length);
          if (indices.length > 0) {
            selectedProviders = indices.map((n) => providerList[n]);
          }
        }

        // Gather all models from selected providers
        const filteredModels: string[] = [];
        for (const p of selectedProviders) {
          filteredModels.push(...(modelsByProvider.get(p) ?? []));
        }
        filteredModels.sort();

        console.log(
          `\n  Filtering to ${color(C.brightWhite, String(filteredModels.length))} models from ` +
          `${selectedProviders.join(", ")}.\n`
        );

        // Helper: ask user to pick one model from a numbered list
        const pickModel = async (tierLabel: string, tierDescription: string): Promise<string> => {
          console.log(`  Select your ${bold(tierLabel)} model (${tierDescription}):`);
          filteredModels.forEach((m, idx) => {
            console.log(`    ${color(C.cyan, String(idx + 1))}. ${m}`);
          });
          const answer = (await ask(`  > `)).trim();
          const idx = parseInt(answer, 10) - 1;
          if (idx >= 0 && idx < filteredModels.length) {
            return filteredModels[idx];
          }
          // Default to first model in list
          return filteredModels[0];
        };

        const expensiveModel = await pickModel(
          "EXPENSIVE tier",
          "for primary/orchestrator agents"
        );
        console.log(`    → ${color(C.magenta, expensiveModel)}\n`);

        const moderateModel = await pickModel(
          "MODERATE tier",
          "for subagents doing complex work"
        );
        console.log(`    → ${color(C.yellow, moderateModel)}\n`);

        const cheapModel = await pickModel(
          "CHEAP tier",
          "for subagents doing simple lookups"
        );
        console.log(`    → ${color(C.green, cheapModel)}\n`);

        const config: UserConfig = {
          preferredModels: {
            expensive: expensiveModel,
            moderate: moderateModel,
            cheap: cheapModel,
          },
          providers: selectedProviders,
        };

        try {
          saveUserConfig(config);
          const configDisplayPath = USER_CONFIG_PATH.replace(os.homedir(), "~");
          console.log(
            `  ${color(C.green, "✓")} Saved preferences to ${color(C.cyan, configDisplayPath)}`
          );
        } catch (err: unknown) {
          const e = err as Error;
          console.log(`  ${color(C.red, "✗")} Failed to save config: ${e.message}`);
        }
        console.log();
      } finally {
        rl.close();
      }
    }
  }

  // ── Write skill file ────────────────────────────────────────────────────────
  try {
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(skillFile, SKILL_CONTENT, "utf-8");
    console.log(`  ${color(C.green, "✓")} Installed skill ${color(C.cyan, skillFile)}`);
  } catch (err: unknown) {
    const e = err as Error;
    console.log(`  ${color(C.red, "✗")} Failed to write ${skillFile}: ${e.message}`);
  }

  // ── Write command file ──────────────────────────────────────────────────────
  try {
    fs.mkdirSync(commandDir, { recursive: true });
    fs.writeFileSync(commandFile, COMMAND_CONTENT, "utf-8");
    console.log(`  ${color(C.green, "✓")} Installed command ${color(C.cyan, commandFile)}`);
  } catch (err: unknown) {
    const e = err as Error;
    console.log(`  ${color(C.red, "✗")} Failed to write ${commandFile}: ${e.message}`);
  }

  console.log();
  console.log(`  ${dim("Use")} ${color(C.yellow, "/analyze-usage")} ${dim("in OpenCode to invoke the skill.")}`);
  console.log();
}

export function runUninstall(): void {
  const skillDir = resolvePath("~/.config/opencode/skills/analyze-usage");
  const skillFile = path.join(skillDir, "SKILL.md");
  const commandFile = resolvePath("~/.config/opencode/commands/analyze-usage.md");

  console.log(`\n${bold("OpenCode Agent Analyzer — Uninstall")} ${dim("─".repeat(28))}\n`);

  // Remove command file
  if (fs.existsSync(commandFile)) {
    try {
      fs.unlinkSync(commandFile);
      console.log(`  ${color(C.green, "✓")} Removed ${color(C.cyan, commandFile)}`);
    } catch (err: unknown) {
      const e = err as Error;
      console.log(`  ${color(C.red, "✗")} Failed to remove ${commandFile}: ${e.message}`);
    }
  } else {
    console.log(`  ${dim("–")} ${color(C.gray, commandFile)} ${dim("(not found, skipping)")}`);
  }

  // Remove skill file
  if (fs.existsSync(skillFile)) {
    try {
      fs.unlinkSync(skillFile);
      console.log(`  ${color(C.green, "✓")} Removed ${color(C.cyan, skillFile)}`);
    } catch (err: unknown) {
      const e = err as Error;
      console.log(`  ${color(C.red, "✗")} Failed to remove ${skillFile}: ${e.message}`);
    }
  } else {
    console.log(`  ${dim("–")} ${color(C.gray, skillFile)} ${dim("(not found, skipping)")}`);
  }

  // Remove skill directory only if now empty
  if (fs.existsSync(skillDir)) {
    try {
      const remaining = fs.readdirSync(skillDir);
      if (remaining.length === 0) {
        fs.rmdirSync(skillDir);
        console.log(`  ${color(C.green, "✓")} Removed directory ${color(C.cyan, skillDir)}`);
      } else {
        console.log(`  ${dim("–")} ${color(C.gray, skillDir)} ${dim("(not empty, leaving in place)")}`);
      }
    } catch (err: unknown) {
      const e = err as Error;
      console.log(`  ${color(C.red, "✗")} Failed to remove ${skillDir}: ${e.message}`);
    }
  }

  console.log();
}

// ─── CLI Argument Parsing ─────────────────────────────────────────────────────

export interface CliArgs {
  command: "summary" | "watch" | "compare" | "suggest" | "help" | "install" | "uninstall";
  file?: string;
  logDir: string;
  configDir: string;
  writeConfigsDir?: string;
  allLogs: boolean;
  since?: string;
  until?: string;
  noConfig: boolean;
  skipConfig: boolean;
}

export function parseArgs(args: string[]): CliArgs {
  const result: CliArgs = {
    command: "summary",
    logDir: "~/.local/share/opencode/log",
    configDir: "~/.config/opencode/agents",
    allLogs: false,
    noConfig: false,
    skipConfig: false,
  };

  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      result.command = "help";
    } else if (arg === "--all") {
      result.allLogs = true;
    } else if (arg === "--log-dir" && i + 1 < args.length) {
      result.logDir = args[++i];
    } else if (arg === "--config-dir" && i + 1 < args.length) {
      result.configDir = args[++i];
    } else if (arg === "--write-configs" && i + 1 < args.length) {
      result.writeConfigsDir = args[++i];
    } else if (arg === "--since" && i + 1 < args.length) {
      result.since = args[++i];
    } else if (arg === "--until" && i + 1 < args.length) {
      result.until = args[++i];
    } else if (arg === "--no-config") {
      result.noConfig = true;
    } else if (arg === "--skip-config") {
      result.skipConfig = true;
    } else if (arg === "summary" || arg === "watch" || arg === "compare" || arg === "suggest" || arg === "install" || arg === "uninstall") {
      result.command = arg;
    } else if (!arg.startsWith("-")) {
      // Positional argument = file path
      result.file = arg;
    }
    i++;
  }

  return result;
}

function printHelp(): void {
  console.log(`
${bold("OpenCode Agent Analyzer")}

${bold("Running:")}
  opencode-agent-optimizer [command] [options]                       ${dim("# npm install -g (recommended)")}
  bun run opencode-agent-optimizer.ts [command] [options]              ${dim("# Bun")}
  npx tsx opencode-agent-optimizer.ts [command] [options]              ${dim("# Node 18+")}
  node --experimental-strip-types opencode-agent-optimizer.ts [cmd]   ${dim("# Node 22.6+")}

${bold("Commands:")}
  ${color(C.cyan, "summary")} [file]    Analyze a log file (default: latest)
  ${color(C.cyan, "watch")}   [file]    Live tail a log file (default: latest)
  ${color(C.cyan, "compare")} [file]    Compare configured vs actual model usage
  ${color(C.cyan, "suggest")} [file]    Recommend model/agent optimizations
  ${color(C.cyan, "install")}           Install OpenCode skill and command files for /analyze-usage
  ${color(C.cyan, "uninstall")}         Remove OpenCode skill and command files

${bold("Options:")}
  ${color(C.yellow, "--all")}                  Process all log files in the log directory
  ${color(C.yellow, "--since <date>")}         Filter events on or after local date (e.g. 2026-02-27)
  ${color(C.yellow, "--until <date>")}         Filter events before local date (exclusive upper bound)
  ${color(C.yellow, "--log-dir <dir>")}       Log directory (default: ~/.local/share/opencode/log)
  ${color(C.yellow, "--config-dir <dir>")}    Config directory (default: ~/.config/opencode/agents)
  ${color(C.yellow, "--write-configs <dir>")} Write suggested config files to directory (suggest only)
  ${color(C.yellow, "--no-config")}           Ignore agent config files (suggest from scratch)
  ${color(C.yellow, "--help")}                Show this help

${bold("Examples:")}
  opencode-agent-optimizer install
  opencode-agent-optimizer suggest --all
  opencode-agent-optimizer summary
  opencode-agent-optimizer watch
  opencode-agent-optimizer compare
  opencode-agent-optimizer suggest
  opencode-agent-optimizer suggest /path/to/file.log
  opencode-agent-optimizer summary /path/to/file.log
  opencode-agent-optimizer --log-dir /custom/log/dir summary
  opencode-agent-optimizer summary --all
  opencode-agent-optimizer compare --all
  opencode-agent-optimizer summary --since 2026-02-27
  opencode-agent-optimizer suggest --since 2026-02-20
  opencode-agent-optimizer summary --since 2026-02-01 --until 2026-02-27
  opencode-agent-optimizer suggest --until 2026-02-27
  opencode-agent-optimizer suggest --all --no-config
  opencode-agent-optimizer uninstall
`);
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // Skip the first two args (bun/node path and script path)
  const args = process.argv.slice(2);
  const cli = parseArgs(args);

  if (cli.command === "help") {
    printHelp();
    process.exit(0);
  }

  if (cli.command === "install") {
    await runInstall(cli.skipConfig);
    process.exit(0);
  }

  if (cli.command === "uninstall") {
    runUninstall();
    process.exit(0);
  }

  // ── Multi-file modes (--all, --since, or --until) ──────────────────────────
  if (cli.allLogs || cli.since || cli.until) {
    if (cli.command === "watch") {
      console.log(
        color(C.yellow, "⚠ Watch mode only works on a single file. Using latest log.")
      );
      // Fall through to single-file behavior below
    } else {
      const { parsed, files } = (cli.since || cli.until)
        ? parseLogFilesFiltered(cli.logDir, cli.since, cli.until)
        : parseAllLogFiles(cli.logDir);

      if (files.length === 0) {
        const parts: string[] = [];
        if (cli.since) parts.push(`--since ${cli.since}`);
        if (cli.until) parts.push(`--until ${cli.until}`);
        const filterMsg = parts.length ? ` matching ${parts.join(" ")}` : "";
        console.error(
          color(C.red, `No log files found in ${resolvePath(cli.logDir)}${filterMsg}`)
        );
        process.exit(1);
      }

      // Build date range from sorted filenames (e.g. "2026-02-26T071725.log")
      const fileNames = files.map(f => path.basename(f));
      const dateFromName = (name: string): string => {
        const m = name.match(/^(\d{4}-\d{2}-\d{2})/);
        return m ? m[1] : name.replace(".log", "");
      };
      const firstDate = dateFromName(fileNames[0]);
      const lastDate = dateFromName(fileNames[fileNames.length - 1]);
      const dateRange = firstDate === lastDate ? firstDate : `${firstDate} → ${lastDate}`;

      // Shorten the logDir for display (replace home with ~)
      const displayDir = resolvePath(cli.logDir).replace(os.homedir(), "~");
      const sourceLabel =
        `${files.length} log file${files.length !== 1 ? "s" : ""} in ${displayDir} (${dateRange})`;

      switch (cli.command) {
        case "summary":
          runSummary(parsed, sourceLabel, cli.configDir, cli.noConfig);
          break;
        case "compare":
          runCompare(parsed, sourceLabel, cli.configDir, cli.noConfig);
          break;
        case "suggest":
          runSuggest(parsed, sourceLabel, cli.configDir, cli.writeConfigsDir, cli.noConfig);
          break;
      }
      return;
    }
  }

  // ── Single-file mode (existing behavior) ──────────────────────────────────
  let filePath: string;
  if (cli.file) {
    filePath = resolvePath(cli.file);
  } else {
    const latest = getLatestLogFile(cli.logDir);
    if (!latest) {
      console.error(
        color(
          C.red,
          `No log files found in ${resolvePath(cli.logDir)}`
        )
      );
      process.exit(1);
    }
    filePath = latest;
  }

  if (!fs.existsSync(filePath)) {
    console.error(color(C.red, `File not found: ${filePath}`));
    process.exit(1);
  }

  const sourceLabel = filePath;

  switch (cli.command) {
    case "summary":
      runSummary(parseLogFile(filePath), sourceLabel, cli.configDir, cli.noConfig);
      break;
    case "watch":
      runWatch(filePath, cli.configDir, cli.noConfig);
      break;
    case "compare":
      runCompare(parseLogFile(filePath), sourceLabel, cli.configDir, cli.noConfig);
      break;
    case "suggest":
      runSuggest(parseLogFile(filePath), sourceLabel, cli.configDir, cli.writeConfigsDir, cli.noConfig);
      break;
  }
}

// Only run main() when executed directly, not when imported for testing
// Uses fileURLToPath(import.meta.url) which works in both Bun and Node ESM
// fs.realpathSync resolves npm symlinks so the comparison works for global installs
const __filename = fileURLToPath(import.meta.url);
const isMainModule = fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);

if (isMainModule) {
  main().catch((err) => {
    console.error(color(C.red, `Fatal error: ${err instanceof Error ? err.message : String(err)}`));
    process.exit(1);
  });
}
