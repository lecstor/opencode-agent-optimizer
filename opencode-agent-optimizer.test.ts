import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

import {
  parseKeyValues,
  parseLine,
  parseLogFile,
  parseAllLogFiles,
  parseLogFilesFiltered,
  parseAgentConfig,
  loadAgentConfigs,
  aggregateByAgent,
  aggregateByModel,
  shortModel,
  shortConfigModel,
  getModelCostTier,
  classifyTaskNature,
  buildAgentMetrics,
  generateRecommendations,
  parseArgs,
  resolvePath,
  getLatestLogFile,
  formatDuration,
  extractTime,
  median,
  avg,
  pad,
  isLlmCall,
  isSessionCreation,
  runSuggest,
  buildSuggestedConfig,
  localDateToUtcPrefix,
  buildDelegationMetrics,
} from "./opencode-agent-optimizer";

import type {
  LlmCall,
  SessionCreation,
  ParsedLog,
  AgentConfig,
  AgentMetrics,
  DelegationMetrics,
  UserConfig,
} from "./opencode-agent-optimizer";

// ─── Helper factories ────────────────────────────────────────────────────────

function makeLlmCall(overrides: Partial<LlmCall> = {}): LlmCall {
  return {
    timestamp: "2026-02-26T07:17:28",
    providerID: "github-copilot",
    modelID: "github-copilot/claude-opus-4.6",
    sessionID: "sess1",
    small: false,
    agent: "build",
    mode: "primary",
    isError: false,
    ...overrides,
  };
}

function makeSessionCreation(overrides: Partial<SessionCreation> = {}): SessionCreation {
  return {
    timestamp: "2026-02-26T07:17:28",
    id: "sess1",
    slug: "my-session",
    title: "Do something",
    ...overrides,
  };
}

// ─── Temp directory helpers ──────────────────────────────────────────────────

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oca-test-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// ─── 1. parseKeyValues ───────────────────────────────────────────────────────

describe("parseKeyValues", () => {
  it("parses basic key=value pairs", () => {
    const result = parseKeyValues(
      "service=llm providerID=github-copilot modelID=claude-opus-4.6"
    );
    expect(result["service"]).toBe("llm");
    expect(result["providerID"]).toBe("github-copilot");
    expect(result["modelID"]).toBe("claude-opus-4.6");
  });

  it("parses quoted values", () => {
    const result = parseKeyValues('title="Fix something important" id=abc');
    expect(result["title"]).toBe("Fix something important");
    expect(result["id"]).toBe("abc");
  });

  it("returns empty object for empty input", () => {
    expect(parseKeyValues("")).toEqual({});
  });

  it("parses values with slashes", () => {
    const result = parseKeyValues(
      "modelID=github-copilot/claude-sonnet-4.6"
    );
    expect(result["modelID"]).toBe("github-copilot/claude-sonnet-4.6");
  });
});

// ─── 2. parseLine ────────────────────────────────────────────────────────────

describe("parseLine", () => {
  it("parses an LLM call line (stream)", () => {
    const line =
      "INFO 2026-02-26T07:17:28 +123ms service=llm providerID=github-copilot modelID=github-copilot/claude-opus-4.6 sessionID=abc123 agent=build mode=primary stream";
    const result = parseLine(line);
    expect(result).not.toBeNull();
    expect(isLlmCall(result!)).toBe(true);
    const call = result as LlmCall;
    expect(call.timestamp).toBe("2026-02-26T07:17:28");
    expect(call.providerID).toBe("github-copilot");
    expect(call.modelID).toBe("github-copilot/claude-opus-4.6");
    expect(call.sessionID).toBe("abc123");
    expect(call.agent).toBe("build");
    expect(call.mode).toBe("primary");
    expect(call.isError).toBe(false);
  });

  it("parses an ERROR LLM call line", () => {
    const line =
      "ERROR 2026-02-26T07:17:28 +123ms service=llm providerID=github-copilot modelID=github-copilot/claude-opus-4.6 sessionID=abc123 agent=coder mode=subagent error={something}";
    const result = parseLine(line);
    expect(result).not.toBeNull();
    expect(isLlmCall(result!)).toBe(true);
    const call = result as LlmCall;
    expect(call.isError).toBe(true);
    expect(call.agent).toBe("coder");
    expect(call.mode).toBe("subagent");
  });

  it("parses a session creation line", () => {
    const line =
      'INFO 2026-02-26T07:17:28 +123ms service=session id=sess1 slug=my-session parentID=parent1 title="Fix the bug (@coder subagent)" created';
    const result = parseLine(line);
    expect(result).not.toBeNull();
    expect(isSessionCreation(result!)).toBe(true);
    const session = result as SessionCreation;
    expect(session.id).toBe("sess1");
    expect(session.slug).toBe("my-session");
    expect(session.parentID).toBe("parent1");
    expect(session.timestamp).toBe("2026-02-26T07:17:28");
  });

  it("returns null for non-matching lines", () => {
    expect(parseLine("DEBUG something random")).toBeNull();
  });

  it("returns null for lines without service=llm", () => {
    expect(
      parseLine("INFO 2026-02-26T07:17:28 +123ms service=auth user=foo")
    ).toBeNull();
  });
});

// ─── 3. isLlmCall / isSessionCreation ────────────────────────────────────────

describe("isLlmCall / isSessionCreation", () => {
  it("isLlmCall returns true for LlmCall", () => {
    const call = makeLlmCall();
    expect(isLlmCall(call)).toBe(true);
  });

  it("isLlmCall returns false for SessionCreation", () => {
    const session = makeSessionCreation();
    expect(isLlmCall(session)).toBe(false);
  });

  it("isSessionCreation returns true for SessionCreation", () => {
    const session = makeSessionCreation();
    expect(isSessionCreation(session)).toBe(true);
  });

  it("isSessionCreation returns false for LlmCall", () => {
    const call = makeLlmCall();
    // LlmCall does have some overlapping fields but not slug
    // so isSessionCreation checks for both "id" and "slug"
    // Actually LlmCall does NOT have "id" or "slug", so this should return false
    expect(isSessionCreation(call)).toBe(false);
  });
});

// ─── 4. shortModel ───────────────────────────────────────────────────────────

describe("shortModel", () => {
  it("strips provider prefix", () => {
    expect(shortModel("github-copilot/claude-opus-4.6")).toBe("claude-opus-4.6");
  });

  it("returns as-is when no slash", () => {
    expect(shortModel("claude-sonnet-4.6")).toBe("claude-sonnet-4.6");
  });

  it("strips openai provider prefix", () => {
    expect(shortModel("openai/gpt-5")).toBe("gpt-5");
  });
});

// ─── 5. getModelCostTier ─────────────────────────────────────────────────────

describe("getModelCostTier", () => {
  it("opus is expensive", () => {
    expect(getModelCostTier("github-copilot/claude-opus-4.6")).toBe("expensive");
  });

  it("sonnet is moderate", () => {
    expect(getModelCostTier("github-copilot/claude-sonnet-4.6")).toBe("moderate");
  });

  it("haiku is cheap", () => {
    expect(getModelCostTier("github-copilot/claude-haiku-4.5")).toBe("cheap");
  });

  it("gpt-5 is expensive", () => {
    expect(getModelCostTier("openai/gpt-5")).toBe("expensive");
  });

  it("gpt-5-mini is cheap", () => {
    expect(getModelCostTier("openai/gpt-5-mini")).toBe("cheap");
  });

  it("flash is cheap", () => {
    expect(getModelCostTier("google/gemini-flash")).toBe("cheap");
  });
});

// ─── 6. classifyTaskNature ───────────────────────────────────────────────────

describe("classifyTaskNature", () => {
  it("agent named 'browser' returns 'browser' regardless of titles", () => {
    expect(classifyTaskNature(["fix the bug", "write tests"], "browser")).toBe("browser");
  });

  it("agent named 'review' returns 'review'", () => {
    expect(classifyTaskNature(["fix the bug"], "review")).toBe("review");
  });

  it("agent named 'build' returns 'orchestration'", () => {
    expect(classifyTaskNature(["do stuff"], "build")).toBe("orchestration");
  });

  it("titles with only read keywords returns 'read-only'", () => {
    expect(
      classifyTaskNature(["explore the codebase", "find the file", "investigate issue"], "coder")
    ).toBe("read-only");
  });

  it("titles with only write keywords returns 'write'", () => {
    expect(
      classifyTaskNature(["fix the bug", "implement the feature", "refactor the module"], "coder")
    ).toBe("write");
  });

  it("titles with both read and write keywords returns 'mixed'", () => {
    expect(
      classifyTaskNature(["explore and fix the bug", "investigate and implement"], "coder")
    ).toBe("mixed");
  });

  it("no matching keywords returns 'unknown'", () => {
    expect(classifyTaskNature(["run the thing", "do the stuff"], "coder")).toBe("unknown");
  });
});

// ─── 7. median / avg ─────────────────────────────────────────────────────────

describe("median", () => {
  it("median of [1,2,3] is 2", () => {
    expect(median([1, 2, 3])).toBe(2);
  });

  it("median of [1,2,3,4] is 2.5", () => {
    expect(median([1, 2, 3, 4])).toBe(2.5);
  });

  it("median of [] is 0", () => {
    expect(median([])).toBe(0);
  });
});

describe("avg", () => {
  it("avg of [1,2,3] is 2", () => {
    expect(avg([1, 2, 3])).toBe(2);
  });

  it("avg of [] is 0", () => {
    expect(avg([])).toBe(0);
  });
});

// ─── 8. parseArgs ────────────────────────────────────────────────────────────

describe("parseArgs", () => {
  it("['summary'] → command=summary", () => {
    const result = parseArgs(["summary"]);
    expect(result.command).toBe("summary");
  });

  it("['watch', '--all'] → command=watch, allLogs=true", () => {
    const result = parseArgs(["watch", "--all"]);
    expect(result.command).toBe("watch");
    expect(result.allLogs).toBe(true);
  });

  it("['suggest', '--write-configs', '/tmp/configs'] → command=suggest, writeConfigsDir='/tmp/configs'", () => {
    const result = parseArgs(["suggest", "--write-configs", "/tmp/configs"]);
    expect(result.command).toBe("suggest");
    expect(result.writeConfigsDir).toBe("/tmp/configs");
  });

  it("['--log-dir', '/custom', 'compare'] → command=compare, logDir='/custom'", () => {
    const result = parseArgs(["--log-dir", "/custom", "compare"]);
    expect(result.command).toBe("compare");
    expect(result.logDir).toBe("/custom");
  });

  it("['--help'] → command=help", () => {
    const result = parseArgs(["--help"]);
    expect(result.command).toBe("help");
  });

  it("[] → command=summary (default)", () => {
    const result = parseArgs([]);
    expect(result.command).toBe("summary");
  });

  it("['summary', '/path/to/file.log'] → command=summary, file='/path/to/file.log'", () => {
    const result = parseArgs(["summary", "/path/to/file.log"]);
    expect(result.command).toBe("summary");
    expect(result.file).toBe("/path/to/file.log");
  });

  it("['suggest', '--no-config'] → noConfig=true", () => {
    const result = parseArgs(["suggest", "--no-config"]);
    expect(result.command).toBe("suggest");
    expect(result.noConfig).toBe(true);
  });

  it("defaults noConfig to false", () => {
    const result = parseArgs(["suggest"]);
    expect(result.noConfig).toBe(false);
  });

  it("['suggest', '--all', '--no-config'] → allLogs=true, noConfig=true", () => {
    const result = parseArgs(["suggest", "--all", "--no-config"]);
    expect(result.command).toBe("suggest");
    expect(result.allLogs).toBe(true);
    expect(result.noConfig).toBe(true);
  });
});

// ─── 9. resolvePath ──────────────────────────────────────────────────────────

describe("resolvePath", () => {
  it("~/foo resolves to home directory", () => {
    const result = resolvePath("~/foo");
    expect(result.startsWith(os.homedir())).toBe(true);
    expect(result).toContain("foo");
  });

  it("absolute path is returned as-is", () => {
    expect(resolvePath("/absolute/path")).toBe("/absolute/path");
  });
});

// ─── 10. formatDuration ──────────────────────────────────────────────────────

describe("formatDuration", () => {
  it("two timestamps 1 hour apart returns '1h'", () => {
    const start = "2026-02-26T07:00:00";
    const end = "2026-02-26T08:00:00";
    expect(formatDuration(start, end)).toBe("1h");
  });

  it("two timestamps 90 seconds apart returns '1m 30s'", () => {
    const start = "2026-02-26T07:00:00";
    const end = "2026-02-26T07:01:30";
    expect(formatDuration(start, end)).toBe("1m 30s");
  });

  it("same timestamp returns '0s'", () => {
    const ts = "2026-02-26T07:00:00";
    expect(formatDuration(ts, ts)).toBe("0s");
  });

  it("invalid input returns 'unknown'", () => {
    expect(formatDuration("not-a-date", "also-not-a-date")).toBe("unknown");
  });
});

// ─── 11. extractTime ─────────────────────────────────────────────────────────

describe("extractTime", () => {
  it("extracts time from ISO timestamp", () => {
    expect(extractTime("2026-02-26T07:17:28")).toBe("07:17:28");
  });

  it("returns original string when no T separator", () => {
    expect(extractTime("no-separator")).toBe("no-separator");
  });
});

// ─── 12. pad ─────────────────────────────────────────────────────────────────

describe("pad", () => {
  it("pads string to minimum width with trailing spaces", () => {
    const result = pad("abc", 6);
    expect(result).toBe("abc   ");
    expect(result.length).toBe(6);
  });

  it("does not truncate strings longer than width", () => {
    const result = pad("abc", 2);
    expect(result).toBe("abc");
  });

  it("handles ANSI codes correctly (doesn't count them as visible width)", () => {
    // ANSI bold code: \x1b[1m...\x1b[0m
    const ansiStr = "\x1b[1mabc\x1b[0m";
    const result = pad(ansiStr, 6);
    // Visible width is 3 (just "abc"), so should add 3 spaces
    const visible = result.replace(/\x1b\[[0-9;]*m/g, "");
    expect(visible).toBe("abc   ");
  });
});

// ─── 13. aggregateByAgent ────────────────────────────────────────────────────

describe("aggregateByAgent", () => {
  it("groups calls by agent with correct totals", () => {
    const calls = [
      makeLlmCall({ agent: "build", mode: "primary", modelID: "github-copilot/claude-opus-4.6" }),
      makeLlmCall({ agent: "build", mode: "primary", modelID: "github-copilot/claude-opus-4.6" }),
      makeLlmCall({ agent: "coder", mode: "subagent", modelID: "github-copilot/claude-sonnet-4.6" }),
    ];
    const result = aggregateByAgent(calls);
    expect(result.size).toBe(2);
    expect(result.get("build")!.totalCalls).toBe(2);
    expect(result.get("coder")!.totalCalls).toBe(1);
  });

  it("counts errors per agent", () => {
    const calls = [
      makeLlmCall({ agent: "build", isError: false }),
      makeLlmCall({ agent: "build", isError: true }),
      makeLlmCall({ agent: "build", isError: true }),
    ];
    const result = aggregateByAgent(calls);
    expect(result.get("build")!.errorCount).toBe(2);
  });

  it("tracks model breakdown per agent", () => {
    const calls = [
      makeLlmCall({ agent: "build", modelID: "github-copilot/claude-opus-4.6" }),
      makeLlmCall({ agent: "build", modelID: "github-copilot/claude-sonnet-4.6" }),
      makeLlmCall({ agent: "build", modelID: "github-copilot/claude-opus-4.6" }),
    ];
    const result = aggregateByAgent(calls);
    const models = result.get("build")!.models;
    expect(models.get("github-copilot/claude-opus-4.6")).toBe(2);
    expect(models.get("github-copilot/claude-sonnet-4.6")).toBe(1);
  });
});

// ─── 14. aggregateByModel ────────────────────────────────────────────────────

describe("aggregateByModel", () => {
  it("aggregates calls by model ID", () => {
    const calls = [
      makeLlmCall({ modelID: "github-copilot/claude-opus-4.6" }),
      makeLlmCall({ modelID: "github-copilot/claude-opus-4.6" }),
      makeLlmCall({ modelID: "github-copilot/claude-sonnet-4.6" }),
    ];
    const result = aggregateByModel(calls);
    expect(result.get("github-copilot/claude-opus-4.6")).toBe(2);
    expect(result.get("github-copilot/claude-sonnet-4.6")).toBe(1);
  });

  it("returns empty map for empty input", () => {
    expect(aggregateByModel([])).toEqual(new Map());
  });
});

// ─── 15. buildAgentMetrics ───────────────────────────────────────────────────

describe("buildAgentMetrics", () => {
  it("filters out title and compaction agents", () => {
    const calls = [
      makeLlmCall({ agent: "build", sessionID: "s1" }),
      makeLlmCall({ agent: "title", sessionID: "s2" }),
      makeLlmCall({ agent: "compaction", sessionID: "s3" }),
    ];
    const result = buildAgentMetrics(calls, []);
    expect(result.has("build")).toBe(true);
    expect(result.has("title")).toBe(false);
    expect(result.has("compaction")).toBe(false);
  });

  it("correctly builds callsPerSession arrays", () => {
    const calls = [
      makeLlmCall({ agent: "coder", sessionID: "s1" }),
      makeLlmCall({ agent: "coder", sessionID: "s1" }),
      makeLlmCall({ agent: "coder", sessionID: "s1" }),
      makeLlmCall({ agent: "coder", sessionID: "s2" }),
      makeLlmCall({ agent: "coder", sessionID: "s2" }),
    ];
    const result = buildAgentMetrics(calls, []);
    const metrics = result.get("coder")!;
    expect(metrics.sessionCount).toBe(2);
    const sorted = [...metrics.callsPerSession].sort((a, b) => a - b);
    expect(sorted).toEqual([2, 3]);
  });

  it("classifies task nature from session titles and agent name", () => {
    const calls = [
      makeLlmCall({ agent: "browser", sessionID: "s1", mode: "subagent" }),
    ];
    const sessions: SessionCreation[] = [
      makeSessionCreation({
        id: "s1",
        parentID: "parent1",
        title: "Some task (@browser subagent)",
      }),
    ];
    const result = buildAgentMetrics(calls, sessions);
    expect(result.get("browser")!.taskNature).toBe("browser");
  });
});

// ─── 16. generateRecommendations ─────────────────────────────────────────────

describe("generateRecommendations", () => {
  function makeMetrics(overrides: Partial<AgentMetrics> = {}): AgentMetrics {
    return {
      agent: "coder",
      mode: "subagent",
      models: new Map([["github-copilot/claude-opus-4.6", 20]]),
      totalCalls: 20,
      errorCount: 0,
      sessionCount: 5,
      callsPerSession: [4, 4, 4, 4, 4],
      taskDescriptions: [],
      taskNature: "read-only",
      ...overrides,
    };
  }

  it("subagent on expensive model with read-only tasks → downgrade recommendation", () => {
    const metrics = new Map<string, AgentMetrics>([
      ["coder", makeMetrics({ taskNature: "read-only" })],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 20);
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "coder");
    expect(downgrade).toBeDefined();
    expect(downgrade!.reason).toContain("read-only");
  });

  it("subagent on expensive model with write tasks → downgrade recommendation", () => {
    const metrics = new Map<string, AgentMetrics>([
      ["coder", makeMetrics({ taskNature: "write" })],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 20);
    // Write tasks fall under Rule 2 (subagent on expensive model, any tasks)
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "coder");
    expect(downgrade).toBeDefined();
  });

  it("agent without config model → pin-config recommendation", () => {
    const metrics = new Map<string, AgentMetrics>([
      [
        "coder",
        makeMetrics({
          mode: "subagent",
          models: new Map([["github-copilot/claude-sonnet-4.6", 10]]),
          taskNature: "unknown",
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>(); // no config for "coder"
    const recs = generateRecommendations(metrics, configs, 10);
    const pinConfig = recs.find((r) => r.type === "pin-config" && r.agent === "coder");
    expect(pinConfig).toBeDefined();
  });

  it("primary agent on expensive model → NO downgrade recommendation", () => {
    // Primary agents are intentionally on expensive models for orchestration quality
    const metrics = new Map<string, AgentMetrics>([
      [
        "build",
        makeMetrics({
          agent: "build",
          mode: "primary",
          taskNature: "read-only",
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 20);
    const downgrade = recs.find(
      (r) => r.type === "downgrade" && r.agent === "build"
    );
    expect(downgrade).toBeUndefined();
  });

  it("primary agent on expensive model with subagents → still NO downgrade", () => {
    // Even when subagents are doing the work, primary orchestrators should stay on expensive models
    const metrics = new Map<string, AgentMetrics>([
      [
        "build",
        makeMetrics({
          agent: "build",
          mode: "primary",
          models: new Map([["github-copilot/claude-opus-4.6", 200]]),
          totalCalls: 200,
          sessionCount: 10,
          callsPerSession: [20, 20, 20, 20, 20, 20, 20, 20, 20, 20],
          taskNature: "orchestration",
        }),
      ],
      [
        "coder",
        makeMetrics({
          agent: "coder",
          mode: "subagent",
          models: new Map([["github-copilot/claude-sonnet-4.6", 50]]),
          totalCalls: 50,
          taskNature: "write",
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 250);
    const downgrade = recs.find(
      (r) => r.type === "downgrade" && r.agent === "build"
    );
    expect(downgrade).toBeUndefined();
  });

  it("agent with config model mismatch → pin-config with mismatch reason (Rule 3b)", () => {
    const metrics = new Map<string, AgentMetrics>([
      [
        "explore",
        makeMetrics({
          agent: "explore",
          mode: "subagent",
          models: new Map([["github-copilot/claude-opus-4.6", 100]]),
          totalCalls: 100,
          taskNature: "read-only",
        }),
      ],
    ]);
    // Config says sonnet but agent is actually using opus
    const configs = new Map<string, AgentConfig>([
      ["explore", { name: "explore", mode: "subagent", model: "github-copilot/claude-sonnet-4.6" }],
    ]);
    const recs = generateRecommendations(metrics, configs, 100);
    // Rule 1 fires a downgrade for this agent, so Rule 3b should skip it (alreadyCovered check)
    // Let's verify the downgrade fires
    const downgrade = recs.find(
      (r) => r.type === "downgrade" && r.agent === "explore"
    );
    expect(downgrade).toBeDefined();
  });

  it("agent with config model mismatch but no downgrade → pin-config mismatch (Rule 3b)", () => {
    // Subagent on moderate model, config says cheap — no downgrade rule fires, but 3b should flag mismatch
    const metrics = new Map<string, AgentMetrics>([
      [
        "helper",
        makeMetrics({
          agent: "helper",
          mode: "subagent",
          models: new Map([["github-copilot/claude-sonnet-4.6", 30]]),
          totalCalls: 30,
          sessionCount: 10,
          callsPerSession: [3, 3, 3, 3, 3, 3, 3, 3, 3, 3],
          taskNature: "unknown",
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>([
      ["helper", { name: "helper", mode: "subagent", model: "github-copilot/claude-haiku-4.5" }],
    ]);
    const recs = generateRecommendations(metrics, configs, 30);
    const pin = recs.find(
      (r) => r.type === "pin-config" && r.agent === "helper"
    );
    expect(pin).toBeDefined();
    expect(pin!.reason).toContain("haiku");
    expect(pin!.reason).toContain("sonnet");
  });

  it("agent with matching config model → no pin-config recommendation", () => {
    const metrics = new Map<string, AgentMetrics>([
      [
        "coder",
        makeMetrics({
          agent: "coder",
          mode: "subagent",
          models: new Map([["github-copilot/claude-sonnet-4.6", 30]]),
          totalCalls: 30,
          taskNature: "write",
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>([
      ["coder", { name: "coder", mode: "subagent", model: "github-copilot/claude-sonnet-4.6" }],
    ]);
    const recs = generateRecommendations(metrics, configs, 30);
    const pin = recs.find(
      (r) => r.type === "pin-config" && r.agent === "coder"
    );
    expect(pin).toBeUndefined();
  });

});

// ─── 17. parseAgentConfig (with temp files) ──────────────────────────────────

describe("parseAgentConfig", () => {
  it("parses YAML frontmatter from a .md file", () => {
    const filePath = path.join(tmpDir, "myagent.md");
    fs.writeFileSync(
      filePath,
      [
        "---",
        "description: My agent description",
        "mode: subagent",
        "model: github-copilot/claude-sonnet-4.6",
        "temperature: 0.7",
        "---",
        "Agent instructions here.",
      ].join("\n"),
      "utf-8"
    );
    const config = parseAgentConfig(filePath);
    expect(config.name).toBe("myagent");
    expect(config.description).toBe("My agent description");
    expect(config.mode).toBe("subagent");
    expect(config.model).toBe("github-copilot/claude-sonnet-4.6");
    expect(config.temperature).toBe(0.7);
  });

  it("file without frontmatter returns just name", () => {
    const filePath = path.join(tmpDir, "simple.md");
    fs.writeFileSync(filePath, "Just some plain text\n", "utf-8");
    const config = parseAgentConfig(filePath);
    expect(config.name).toBe("simple");
    expect(config.description).toBeUndefined();
    expect(config.model).toBeUndefined();
  });
});

// ─── 18. parseLogFile (with temp file) ───────────────────────────────────────

describe("parseLogFile", () => {
  it("parses sample log lines and returns correct counts", () => {
    const logPath = path.join(tmpDir, "test.log");
    const lines = [
      "INFO 2026-02-26T07:17:28 +123ms service=llm providerID=github-copilot modelID=github-copilot/claude-opus-4.6 sessionID=s1 agent=build mode=primary stream",
      "INFO 2026-02-26T07:17:29 +456ms service=llm providerID=github-copilot modelID=github-copilot/claude-sonnet-4.6 sessionID=s2 agent=coder mode=subagent stream",
      'INFO 2026-02-26T07:17:30 +789ms service=session id=s2 slug=fix-bug parentID=s1 title="Fix the bug (@coder subagent)" created',
      "DEBUG some debug line we ignore",
      "ERROR 2026-02-26T07:17:31 +100ms service=llm providerID=github-copilot modelID=github-copilot/claude-opus-4.6 sessionID=s3 agent=build mode=primary error={rate_limited}",
    ];
    fs.writeFileSync(logPath, lines.join("\n"), "utf-8");

    const result = parseLogFile(logPath);
    expect(result.llmCalls.length).toBe(3);
    expect(result.sessions.length).toBe(1);
    expect(result.errorCount).toBe(1);
  });
});

// ─── 19. buildSuggestedConfig ────────────────────────────────────────────────

describe("buildSuggestedConfig", () => {
  it("builds valid YAML frontmatter with suggested model", () => {
    const configs = new Map<string, AgentConfig>();
    const result = buildSuggestedConfig(
      "coder",
      configs,
      "github-copilot/claude-sonnet-4.6"
    );
    expect(result).toContain("---");
    expect(result).toContain("model: github-copilot/claude-sonnet-4.6");
  });

  it("preserves existing config fields (description, mode, temperature)", () => {
    const configs = new Map<string, AgentConfig>([
      [
        "coder",
        {
          name: "coder",
          description: "A coding agent",
          mode: "subagent",
          model: "github-copilot/claude-opus-4.6",
          temperature: 0.5,
        },
      ],
    ]);
    const result = buildSuggestedConfig(
      "coder",
      configs,
      "github-copilot/claude-sonnet-4.6"
    );
    expect(result).toContain("description: A coding agent");
    expect(result).toContain("mode: subagent");
    expect(result).toContain("model: github-copilot/claude-sonnet-4.6");
    expect(result).toContain("temperature: 0.5");
  });

  it("agent with no existing config produces minimal config", () => {
    const configs = new Map<string, AgentConfig>();
    const result = buildSuggestedConfig(
      "newagent",
      configs,
      "github-copilot/claude-haiku-4.5"
    );
    const lines = result.split("\n");
    expect(lines[0]).toBe("---");
    expect(lines[lines.length - 1]).toBe("---");
    expect(result).toContain("model: github-copilot/claude-haiku-4.5");
    // Should NOT contain description/mode/temperature since they don't exist
    expect(result).not.toContain("description:");
    expect(result).not.toContain("mode:");
    expect(result).not.toContain("temperature:");
  });
});

// ─── 20. --write-configs integration test ────────────────────────────────────

describe("runSuggest with --write-configs", () => {
  it("writes config files to the specified directory", () => {
    const writeDir = path.join(tmpDir, "output-configs");

    // Build a minimal ParsedLog that will trigger at least one recommendation
    // We need subagent calls on an expensive model to trigger a downgrade rec
    const llmCalls: LlmCall[] = [];
    for (let i = 0; i < 5; i++) {
      llmCalls.push(
        makeLlmCall({
          agent: "coder",
          mode: "subagent",
          modelID: "github-copilot/claude-opus-4.6",
          sessionID: `sess${i}`,
        })
      );
    }
    // Add subagent sessions with read-only titles so we get a Rule 1 downgrade rec
    const sessions: SessionCreation[] = [];
    for (let i = 0; i < 5; i++) {
      sessions.push(
        makeSessionCreation({
          id: `sess${i}`,
          parentID: "parent1",
          title: `Explore and find the files (@coder subagent)`,
        })
      );
    }

    const parsed: ParsedLog = { llmCalls, sessions, errorCount: 0 };

    // Use an empty config dir (tmpDir has no .md files)
    runSuggest(parsed, "test", tmpDir, writeDir);

    // The write dir should have been created
    expect(fs.existsSync(writeDir)).toBe(true);

    // At least one .md file should have been written
    const files = fs.readdirSync(writeDir).filter((f) => f.endsWith(".md"));
    expect(files.length).toBeGreaterThan(0);

    // The coder.md file should exist and contain model: line
    const coderPath = path.join(writeDir, "coder.md");
    expect(fs.existsSync(coderPath)).toBe(true);
    const content = fs.readFileSync(coderPath, "utf-8");
    expect(content).toContain("model:");
  });
});

// ─── 21. parseAllLogFiles ────────────────────────────────────────────────────

describe("parseAllLogFiles", () => {
  it("merges multiple log files from a directory", () => {
    // Write two log files
    const line1 = "INFO 2026-02-26T07:17:28 +123ms service=llm providerID=github-copilot modelID=github-copilot/claude-opus-4.6 sessionID=s1 agent=build mode=primary stream";
    const line2 = "INFO 2026-02-26T07:18:00 +456ms service=llm providerID=github-copilot modelID=github-copilot/claude-sonnet-4.6 sessionID=s2 agent=coder mode=subagent stream";

    fs.writeFileSync(path.join(tmpDir, "2026-02-26T071728.log"), line1, "utf-8");
    fs.writeFileSync(path.join(tmpDir, "2026-02-26T071800.log"), line2, "utf-8");

    const { parsed, files } = parseAllLogFiles(tmpDir);
    expect(files.length).toBe(2);
    expect(parsed.llmCalls.length).toBe(2);
  });

  it("returns empty result for non-existent directory", () => {
    const { parsed, files } = parseAllLogFiles("/nonexistent/directory");
    expect(files.length).toBe(0);
    expect(parsed.llmCalls.length).toBe(0);
    expect(parsed.sessions.length).toBe(0);
  });
});

// ─── 22. getLatestLogFile ────────────────────────────────────────────────────

describe("getLatestLogFile", () => {
  it("returns null for non-existent directory", () => {
    expect(getLatestLogFile("/nonexistent/dir")).toBeNull();
  });

  it("returns null for empty directory", () => {
    expect(getLatestLogFile(tmpDir)).toBeNull();
  });

  it("returns the latest log file (lexicographically last)", () => {
    fs.writeFileSync(path.join(tmpDir, "2026-02-26T070000.log"), "", "utf-8");
    fs.writeFileSync(path.join(tmpDir, "2026-02-27T080000.log"), "", "utf-8");
    fs.writeFileSync(path.join(tmpDir, "2026-02-25T060000.log"), "", "utf-8");
    const latest = getLatestLogFile(tmpDir);
    expect(latest).not.toBeNull();
    expect(latest!).toContain("2026-02-27T080000.log");
  });
});

// ─── 23. loadAgentConfigs ────────────────────────────────────────────────────

describe("loadAgentConfigs", () => {
  it("returns empty map for non-existent directory", () => {
    const result = loadAgentConfigs("/nonexistent/dir");
    expect(result.size).toBe(0);
  });

  it("loads all .md configs from a directory", () => {
    const agentsDir = path.join(tmpDir, "agents");
    fs.mkdirSync(agentsDir);
    fs.writeFileSync(
      path.join(agentsDir, "coder.md"),
      "---\nmodel: github-copilot/claude-sonnet-4.6\n---\n",
      "utf-8"
    );
    fs.writeFileSync(
      path.join(agentsDir, "reviewer.md"),
      "---\nmodel: github-copilot/claude-opus-4.6\n---\n",
      "utf-8"
    );
    const result = loadAgentConfigs(agentsDir);
    expect(result.size).toBe(2);
    expect(result.get("coder")!.model).toBe("github-copilot/claude-sonnet-4.6");
    expect(result.get("reviewer")!.model).toBe("github-copilot/claude-opus-4.6");
  });
});

// ─── 24. shortConfigModel ────────────────────────────────────────────────────

describe("shortConfigModel", () => {
  it("strips provider prefix for defined model", () => {
    expect(shortConfigModel("github-copilot/claude-sonnet-4.6")).toBe("claude-sonnet-4.6");
  });

  it("returns dim '(not set)' for undefined model", () => {
    const result = shortConfigModel(undefined);
    // Strip ANSI codes to check visible text
    const visible = result.replace(/\x1b\[[0-9;]*m/g, "");
    expect(visible).toBe("(not set)");
  });
});

// ─── 25. parseArgs --since ────────────────────────────────────────────────────

describe("parseArgs --since", () => {
  it("parses --since with a date", () => {
    const args = parseArgs(["summary", "--since", "2026-02-27"]);
    expect(args.command).toBe("summary");
    expect(args.since).toBe("2026-02-27");
    expect(args.allLogs).toBe(false);
  });

  it("parses --since with suggest command", () => {
    const args = parseArgs(["suggest", "--since", "2026-02-20"]);
    expect(args.command).toBe("suggest");
    expect(args.since).toBe("2026-02-20");
  });

  it("--since without value does not set since", () => {
    const args = parseArgs(["summary", "--since"]);
    expect(args.since).toBeUndefined();
  });
});

// ─── 25b. parseArgs --until ──────────────────────────────────────────────────

describe("parseArgs --until", () => {
  it("parses --until with a date", () => {
    const args = parseArgs(["summary", "--until", "2026-02-27"]);
    expect(args.command).toBe("summary");
    expect(args.until).toBe("2026-02-27");
  });

  it("parses --until with suggest command", () => {
    const args = parseArgs(["suggest", "--until", "2026-02-20"]);
    expect(args.command).toBe("suggest");
    expect(args.until).toBe("2026-02-20");
  });

  it("--until without value does not set until", () => {
    const args = parseArgs(["summary", "--until"]);
    expect(args.until).toBeUndefined();
  });

  it("parses --since and --until together", () => {
    const args = parseArgs(["summary", "--since", "2026-02-01", "--until", "2026-02-27"]);
    expect(args.command).toBe("summary");
    expect(args.since).toBe("2026-02-01");
    expect(args.until).toBe("2026-02-27");
  });

  it("--until alone does not set allLogs", () => {
    const args = parseArgs(["summary", "--until", "2026-02-27"]);
    expect(args.allLogs).toBe(false);
  });
});

// ─── 26. localDateToUtcPrefix ────────────────────────────────────────────────

describe("localDateToUtcPrefix", () => {
  it("converts a local date to UTC prefix", () => {
    // This test is timezone-dependent. We verify the conversion is internally consistent:
    // new Date("2026-02-27T00:00:00") interpreted as local, then formatted as UTC
    const result = localDateToUtcPrefix("2026-02-27");
    // The result should be a valid ISO-ish timestamp
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    // Verify it round-trips: parsing the result as UTC should give us midnight local
    const asUtc = new Date(result + "Z");
    const asLocal = new Date("2026-02-27T00:00:00");
    expect(asUtc.getTime()).toBe(asLocal.getTime());
  });

  it("handles datetime with hours", () => {
    const result = localDateToUtcPrefix("2026-02-27T09");
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    const asUtc = new Date(result + "Z");
    const asLocal = new Date("2026-02-27T09:00:00");
    expect(asUtc.getTime()).toBe(asLocal.getTime());
  });

  it("handles datetime with hours and minutes", () => {
    const result = localDateToUtcPrefix("2026-02-27T09:30");
    expect(result).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    const asUtc = new Date(result + "Z");
    const asLocal = new Date("2026-02-27T09:30:00");
    expect(asUtc.getTime()).toBe(asLocal.getTime());
  });

  it("returns original string for invalid input", () => {
    expect(localDateToUtcPrefix("not-a-date")).toBe("not-a-date");
  });
  
  it("produces correct offset for known timezone", () => {
    // Get the current system offset
    const jan = new Date("2026-02-27T00:00:00");
    const offsetMinutes = jan.getTimezoneOffset(); // e.g., -600 for UTC+10
    const result = localDateToUtcPrefix("2026-02-27");
    // Parse result as UTC
    const utcTime = new Date(result + "Z").getTime();
    const localMidnight = new Date("2026-02-27T00:00:00").getTime();
    expect(utcTime).toBe(localMidnight);
  });
});

// ─── 27. parseLogFilesFiltered ────────────────────────────────────────────────

describe("parseLogFilesFiltered", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oca-since-"));
    // Create fake log files with different dates
    // The timestamps inside the files are UTC
    fs.writeFileSync(path.join(tmpDir, "2026-02-24T140000.log"), [
      "INFO 2026-02-24T14:00:00 +1ms service=llm providerID=gh modelID=gh/claude-opus-4.6 sessionID=s1 agent=build mode=primary stream",
      "INFO 2026-02-24T23:30:00 +1ms service=llm providerID=gh modelID=gh/claude-opus-4.6 sessionID=s1 agent=build mode=primary stream",
      "INFO 2026-02-25T02:00:00 +1ms service=llm providerID=gh modelID=gh/claude-opus-4.6 sessionID=s1 agent=build mode=primary stream",
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(tmpDir, "2026-02-25T100000.log"), [
      "INFO 2026-02-25T10:00:00 +1ms service=llm providerID=gh modelID=gh/claude-opus-4.6 sessionID=s2 agent=build mode=primary stream",
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(tmpDir, "2026-02-26T070000.log"), [
      "INFO 2026-02-26T07:00:00 +1ms service=llm providerID=gh modelID=gh/claude-opus-4.6 sessionID=s3 agent=build mode=primary stream",
      "INFO 2026-02-26T15:00:00 +1ms service=llm providerID=gh modelID=gh/claude-sonnet-4.6 sessionID=s3 agent=coder mode=subagent stream",
    ].join("\n") + "\n");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("filters events by their actual UTC timestamp", () => {
    // Use a UTC cutoff directly by crafting a since value that maps to it
    // We'll test by asking for events since a specific UTC time via local conversion
    // Since this is timezone-dependent, we test that events before the cutoff are excluded
    const utcCutoff = "2026-02-25T10:00:00";
    // Find local time that maps to this UTC cutoff
    const utcDate = new Date(utcCutoff + "Z");
    const localYear = utcDate.getFullYear();
    const localMonth = String(utcDate.getMonth() + 1).padStart(2, "0");
    const localDay = String(utcDate.getDate()).padStart(2, "0");
    const localHour = String(utcDate.getHours()).padStart(2, "0");
    const localMin = String(utcDate.getMinutes()).padStart(2, "0");
    const localSince = `${localYear}-${localMonth}-${localDay}T${localHour}:${localMin}`;

    const { parsed } = parseLogFilesFiltered(tmpDir, localSince);
    // Should include events at 2026-02-25T10:00, 2026-02-26T07:00, 2026-02-26T15:00
    // Should exclude events at 2026-02-24T14:00, 2026-02-24T23:30, 2026-02-25T02:00
    expect(parsed.llmCalls.length).toBe(3);
    expect(parsed.llmCalls.every(c => c.timestamp >= utcCutoff)).toBe(true);
  });

  it("includes events from a file that spans the cutoff boundary", () => {
    // The first file has events at 14:00, 23:30, and 02:00+1 UTC
    // If we set cutoff to 2026-02-25T00:00 UTC, it should include the 02:00 event from the first file
    const utcDate = new Date("2026-02-25T00:00:00Z");
    const localSince = `${utcDate.getFullYear()}-${String(utcDate.getMonth()+1).padStart(2,"0")}-${String(utcDate.getDate()).padStart(2,"0")}T${String(utcDate.getHours()).padStart(2,"0")}:${String(utcDate.getMinutes()).padStart(2,"0")}`;
    
    const { parsed } = parseLogFilesFiltered(tmpDir, localSince);
    // Should include: 02:00 from first file, 10:00 from second, 07:00+15:00 from third = 4 events
    expect(parsed.llmCalls.length).toBe(4);
  });

  it("returns no events when since is after all log timestamps", () => {
    // Set cutoff well after all events
    const utcDate = new Date("2026-03-01T00:00:00Z");
    const localSince = `${utcDate.getFullYear()}-${String(utcDate.getMonth()+1).padStart(2,"0")}-${String(utcDate.getDate()).padStart(2,"0")}`;
    
    const { parsed } = parseLogFilesFiltered(tmpDir, localSince);
    expect(parsed.llmCalls.length).toBe(0);
  });

  it("returns all events when since is before all logs", () => {
    const utcDate = new Date("2026-01-01T00:00:00Z");
    const localSince = `${utcDate.getFullYear()}-${String(utcDate.getMonth()+1).padStart(2,"0")}-${String(utcDate.getDate()).padStart(2,"0")}`;
    
    const { parsed } = parseLogFilesFiltered(tmpDir, localSince);
    expect(parsed.llmCalls.length).toBe(6); // all events
  });

  it("handles non-existent directory", () => {
    const { files, parsed } = parseLogFilesFiltered("/nonexistent/path", "2026-02-27");
    expect(files.length).toBe(0);
    expect(parsed.llmCalls.length).toBe(0);
  });

  // ── --until tests ──────────────────────────────────────────────────────────

  it("filters events before an until cutoff (exclusive)", () => {
    // Set until to 2026-02-25T10:00 UTC — should exclude events at and after that time
    const utcCutoff = "2026-02-25T10:00:00";
    const utcDate = new Date(utcCutoff + "Z");
    const localYear = utcDate.getFullYear();
    const localMonth = String(utcDate.getMonth() + 1).padStart(2, "0");
    const localDay = String(utcDate.getDate()).padStart(2, "0");
    const localHour = String(utcDate.getHours()).padStart(2, "0");
    const localMin = String(utcDate.getMinutes()).padStart(2, "0");
    const localUntil = `${localYear}-${localMonth}-${localDay}T${localHour}:${localMin}`;

    const { parsed } = parseLogFilesFiltered(tmpDir, undefined, localUntil);
    // Should include events at 2026-02-24T14:00, 2026-02-24T23:30, 2026-02-25T02:00
    // Should exclude events at 2026-02-25T10:00 (exclusive), 2026-02-26T07:00, 2026-02-26T15:00
    expect(parsed.llmCalls.length).toBe(3);
    expect(parsed.llmCalls.every(c => c.timestamp < utcCutoff)).toBe(true);
  });

  it("returns no events when until is before all log timestamps", () => {
    const utcDate = new Date("2026-02-01T00:00:00Z");
    const localUntil = `${utcDate.getFullYear()}-${String(utcDate.getMonth()+1).padStart(2,"0")}-${String(utcDate.getDate()).padStart(2,"0")}`;
    
    const { parsed } = parseLogFilesFiltered(tmpDir, undefined, localUntil);
    expect(parsed.llmCalls.length).toBe(0);
  });

  it("returns all events when until is after all logs", () => {
    const utcDate = new Date("2026-03-01T00:00:00Z");
    const localUntil = `${utcDate.getFullYear()}-${String(utcDate.getMonth()+1).padStart(2,"0")}-${String(utcDate.getDate()).padStart(2,"0")}`;
    
    const { parsed } = parseLogFilesFiltered(tmpDir, undefined, localUntil);
    expect(parsed.llmCalls.length).toBe(6); // all events
  });

  it("filters with both since and until (date range)", () => {
    // since = 2026-02-25T00:00 UTC, until = 2026-02-26T07:00 UTC
    // Should include: 2026-02-25T02:00, 2026-02-25T10:00 = 2 events
    const sinceUtc = new Date("2026-02-25T00:00:00Z");
    const localSince = `${sinceUtc.getFullYear()}-${String(sinceUtc.getMonth()+1).padStart(2,"0")}-${String(sinceUtc.getDate()).padStart(2,"0")}T${String(sinceUtc.getHours()).padStart(2,"0")}:${String(sinceUtc.getMinutes()).padStart(2,"0")}`;
    
    const untilUtc = new Date("2026-02-26T07:00:00Z");
    const localUntil = `${untilUtc.getFullYear()}-${String(untilUtc.getMonth()+1).padStart(2,"0")}-${String(untilUtc.getDate()).padStart(2,"0")}T${String(untilUtc.getHours()).padStart(2,"0")}:${String(untilUtc.getMinutes()).padStart(2,"0")}`;

    const { parsed } = parseLogFilesFiltered(tmpDir, localSince, localUntil);
    expect(parsed.llmCalls.length).toBe(2);
    expect(parsed.llmCalls.every(c => c.timestamp >= "2026-02-25T00:00:00" && c.timestamp < "2026-02-26T07:00:00")).toBe(true);
  });

  it("returns no events when since equals until (empty range)", () => {
    const utcDate = new Date("2026-02-25T10:00:00Z");
    const local = `${utcDate.getFullYear()}-${String(utcDate.getMonth()+1).padStart(2,"0")}-${String(utcDate.getDate()).padStart(2,"0")}T${String(utcDate.getHours()).padStart(2,"0")}:${String(utcDate.getMinutes()).padStart(2,"0")}`;
    
    const { parsed } = parseLogFilesFiltered(tmpDir, local, local);
    // since >= X and until < X => empty range
    expect(parsed.llmCalls.length).toBe(0);
  });
});

// ─── XX. runSuggest with --no-config ─────────────────────────────────────────

describe("runSuggest with --no-config", () => {
  it("generates recommendations without agent configs when noConfig is true", () => {
    // Create subagent calls on an expensive model — should trigger downgrade rec
    const llmCalls: LlmCall[] = [];
    for (let i = 0; i < 5; i++) {
      llmCalls.push(
        makeLlmCall({
          agent: "coder",
          mode: "subagent",
          modelID: "github-copilot/claude-opus-4.6",
          sessionID: `sess${i}`,
        })
      );
    }
    const sessions: SessionCreation[] = [];
    for (let i = 0; i < 5; i++) {
      sessions.push(
        makeSessionCreation({
          id: `sess${i}`,
          parentID: "parent1",
          title: `Explore and find files (@coder subagent)`,
        })
      );
    }

    const parsed: ParsedLog = { llmCalls, sessions, errorCount: 0 };

    // Create a config dir WITH a config file
    const configDir = path.join(tmpDir, "agents");
    fs.mkdirSync(configDir);
    fs.writeFileSync(
      path.join(configDir, "coder.md"),
      "---\nmodel: github-copilot/claude-opus-4.6\n---\nYou are a coder.",
      "utf-8"
    );

    // With noConfig=true, the config file should be ignored
    // This should not throw and should still produce output
    runSuggest(parsed, "test", configDir, undefined, true);

    // The test passes if no error is thrown — the function ran with empty configs
  });

  it("still writes config files when --write-configs is used with --no-config", () => {
    const writeDir = path.join(tmpDir, "output-configs");
    const configDir = path.join(tmpDir, "agents");
    fs.mkdirSync(configDir);

    const llmCalls: LlmCall[] = [];
    for (let i = 0; i < 5; i++) {
      llmCalls.push(
        makeLlmCall({
          agent: "coder",
          mode: "subagent",
          modelID: "github-copilot/claude-opus-4.6",
          sessionID: `sess${i}`,
        })
      );
    }
    const sessions: SessionCreation[] = [];
    for (let i = 0; i < 5; i++) {
      sessions.push(
        makeSessionCreation({
          id: `sess${i}`,
          parentID: "parent1",
          title: `Explore and find files (@coder subagent)`,
        })
      );
    }

    const parsed: ParsedLog = { llmCalls, sessions, errorCount: 0 };

    runSuggest(parsed, "test", configDir, writeDir, true);

    // Should still write config files even with --no-config
    expect(fs.existsSync(writeDir)).toBe(true);
    const files = fs.readdirSync(writeDir).filter((f) => f.endsWith(".md"));
    expect(files.length).toBeGreaterThan(0);
  });
});

describe("generateRecommendations with empty configs (--no-config scenario)", () => {
  it("generates Rule 3a (pin model) recs when no configs exist", () => {
    const metrics = new Map<string, AgentMetrics>([
      [
        "coder",
        {
          agent: "coder",
          mode: "subagent",
          models: new Map([["github-copilot/claude-sonnet-4.6", 20]]),
          totalCalls: 20,
          errorCount: 0,
          sessionCount: 3,
          callsPerSession: [7, 7, 6],
          taskDescriptions: ["Write code", "Fix bug", "Add feature"],
          taskNature: "write" as const,
        },
      ],
    ]);
    const emptyConfigs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, emptyConfigs, 20);
    // Should recommend pinning sonnet since no config exists
    const pinConfig = recs.filter((r) => r.type === "pin-config" && r.agent === "coder");
    expect(pinConfig.length).toBeGreaterThan(0);
  });
});

// ─── XX. Rule 1b — haiku for trivially simple subagent work ──────────────────

describe("generateRecommendations Rule 1b (haiku for trivial work)", () => {
  function makeMetrics(overrides: Partial<AgentMetrics> = {}): AgentMetrics {
    return {
      agent: "explore",
      mode: "subagent",
      models: new Map([["github-copilot/claude-opus-4.6", 10]]),
      totalCalls: 10,
      errorCount: 0,
      sessionCount: 5,
      callsPerSession: [2, 2, 2, 2, 2],
      taskDescriptions: ["Find the config file", "Search for imports"],
      taskNature: "read-only",
      ...overrides,
    };
  }

  it("suggests haiku when median calls/session ≤3 and read-only", () => {
    const metrics = new Map<string, AgentMetrics>([
      ["explore", makeMetrics({ callsPerSession: [1, 2, 3, 2, 1] })],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 10);
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "explore");
    expect(downgrade).toBeDefined();
    expect(downgrade!.suggestedModel).toContain("haiku");
    expect(downgrade!.reason).toContain("Trivially simple");
  });

  it("suggests sonnet when median calls/session >3 and read-only", () => {
    const metrics = new Map<string, AgentMetrics>([
      ["explore", makeMetrics({ callsPerSession: [5, 6, 4, 7, 8] })],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 30);
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "explore");
    expect(downgrade).toBeDefined();
    expect(downgrade!.suggestedModel).toContain("sonnet");
    expect(downgrade!.reason).not.toContain("Trivially simple");
  });

  it("suggests haiku for docs tasks with trivial complexity", () => {
    const metrics = new Map<string, AgentMetrics>([
      ["docs-lookup", makeMetrics({
        agent: "docs-lookup",
        taskNature: "docs",
        callsPerSession: [1, 1, 2, 1, 1],
      })],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 6);
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "docs-lookup");
    expect(downgrade).toBeDefined();
    expect(downgrade!.suggestedModel).toContain("haiku");
  });

  it("does not suggest haiku for write tasks even if trivial", () => {
    // Rule 1 only fires for read-only/docs, so write tasks hit Rule 2 which always suggests sonnet
    const metrics = new Map<string, AgentMetrics>([
      ["coder", makeMetrics({
        agent: "coder",
        taskNature: "write",
        callsPerSession: [1, 2, 1],
        sessionCount: 3,
        totalCalls: 4,
      })],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 4);
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "coder");
    expect(downgrade).toBeDefined();
    expect(downgrade!.suggestedModel).toContain("sonnet");
  });
});

// ─── XX. buildDelegationMetrics ──────────────────────────────────────────────

describe("buildDelegationMetrics", () => {
  it("computes delegation metrics for a primary agent", () => {
    const llmCalls: LlmCall[] = [
      // build makes 5 direct calls in session s1
      ...Array.from({ length: 5 }, (_, i) =>
        makeLlmCall({
          agent: "build",
          mode: "primary",
          sessionID: "s1",
          timestamp: `2026-02-26T07:${String(17 + i).padStart(2, "0")}:00`,
        })
      ),
      // explore subagent calls in session s2
      makeLlmCall({ agent: "explore", mode: "subagent", sessionID: "s2", timestamp: "2026-02-26T07:20:00" }),
      makeLlmCall({ agent: "explore", mode: "subagent", sessionID: "s2", timestamp: "2026-02-26T07:21:00" }),
    ];

    const sessions: SessionCreation[] = [
      // s1 is build's session (no parentID)
      makeSessionCreation({ id: "s1", title: "Build project", parentID: undefined }),
      // s2 is a subagent session spawned from s1
      makeSessionCreation({ id: "s2", parentID: "s1", title: "Explore codebase (@explore subagent)", timestamp: "2026-02-26T07:19:30" }),
    ];

    const result = buildDelegationMetrics(llmCalls, sessions);
    expect(result.has("build")).toBe(true);

    const dm = result.get("build")!;
    expect(dm.directCalls).toBe(5);
    expect(dm.subagentSpawns).toBe(1);
    expect(dm.delegationRatio).toBeCloseTo(0.2, 1);
    expect(dm.longestNonDelegatedStreak).toBeGreaterThanOrEqual(1);
    expect(dm.subagentBreakdown.get("explore")).toBe(1);
  });

  it("returns empty map when no primary agents exist", () => {
    const llmCalls: LlmCall[] = [
      makeLlmCall({ agent: "coder", mode: "subagent", sessionID: "s1" }),
    ];
    const sessions: SessionCreation[] = [];
    const result = buildDelegationMetrics(llmCalls, sessions);
    expect(result.size).toBe(0);
  });

  it("tracks multiple subagent types", () => {
    const llmCalls: LlmCall[] = [
      ...Array.from({ length: 10 }, (_, i) =>
        makeLlmCall({
          agent: "build",
          mode: "primary",
          sessionID: "s1",
          timestamp: `2026-02-26T07:${String(10 + i).padStart(2, "0")}:00`,
        })
      ),
      makeLlmCall({ agent: "explore", mode: "subagent", sessionID: "s2", timestamp: "2026-02-26T07:25:00" }),
      makeLlmCall({ agent: "coder", mode: "subagent", sessionID: "s3", timestamp: "2026-02-26T07:30:00" }),
      makeLlmCall({ agent: "coder", mode: "subagent", sessionID: "s4", timestamp: "2026-02-26T07:35:00" }),
    ];

    const sessions: SessionCreation[] = [
      makeSessionCreation({ id: "s1", title: "Build project" }),
      makeSessionCreation({ id: "s2", parentID: "s1", title: "Explore (@explore subagent)", timestamp: "2026-02-26T07:24:00" }),
      makeSessionCreation({ id: "s3", parentID: "s1", title: "Fix bug (@coder subagent)", timestamp: "2026-02-26T07:29:00" }),
      makeSessionCreation({ id: "s4", parentID: "s1", title: "Add feature (@coder subagent)", timestamp: "2026-02-26T07:34:00" }),
    ];

    const result = buildDelegationMetrics(llmCalls, sessions);
    const dm = result.get("build")!;
    expect(dm.subagentSpawns).toBe(3);
    expect(dm.subagentBreakdown.get("explore")).toBe(1);
    expect(dm.subagentBreakdown.get("coder")).toBe(2);
  });

  it("identifies heavy sessions with ≥10 direct calls", () => {
    const llmCalls: LlmCall[] = Array.from({ length: 15 }, (_, i) =>
      makeLlmCall({
        agent: "build",
        mode: "primary",
        sessionID: "s1",
        timestamp: `2026-02-26T07:${String(10 + i).padStart(2, "0")}:00`,
      })
    );

    const sessions: SessionCreation[] = [
      makeSessionCreation({ id: "s1", title: "Build project" }),
    ];

    const result = buildDelegationMetrics(llmCalls, sessions);
    const dm = result.get("build")!;
    expect(dm.heavySessions.length).toBe(1);
    expect(dm.heavySessions[0].directCalls).toBe(15);
    expect(dm.heavySessions[0].subagentSpawns).toBe(0);
  });

  it("excludes title and compaction agents from primary agents", () => {
    const llmCalls: LlmCall[] = [
      makeLlmCall({ agent: "title", mode: "primary", sessionID: "t1" }),
      makeLlmCall({ agent: "compaction", mode: "primary", sessionID: "c1" }),
    ];
    const sessions: SessionCreation[] = [];
    const result = buildDelegationMetrics(llmCalls, sessions);
    expect(result.size).toBe(0);
  });
});

// ─── 28. generateRecommendations with userConfig ──────────────────────────────

describe("generateRecommendations with userConfig", () => {
  function makeMetrics(overrides: Partial<AgentMetrics> = {}): AgentMetrics {
    return {
      agent: "coder",
      mode: "subagent",
      models: new Map([["github-copilot/claude-opus-4.6", 20]]),
      totalCalls: 20,
      errorCount: 0,
      sessionCount: 5,
      callsPerSession: [4, 4, 4, 4, 4],
      taskDescriptions: [],
      taskNature: "read-only",
      ...overrides,
    };
  }

  const googleUserConfig: UserConfig = {
    preferredModels: {
      expensive: "google/gemini-3-pro-preview",
      moderate: "google/gemini-2.5-pro",
      cheap: "google/gemini-2.5-flash",
    },
    providers: ["google"],
  };

  it("uses userConfig moderate model for expensive→moderate downgrade (Rule 2)", () => {
    // Subagent on opus doing mixed tasks → Rule 2 fires → moderate tier
    const metrics = new Map<string, AgentMetrics>([
      [
        "coder",
        makeMetrics({
          agent: "coder",
          taskNature: "mixed",
          callsPerSession: [6, 7, 8, 5, 6],
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 20, googleUserConfig);
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "coder");
    expect(downgrade).toBeDefined();
    expect(downgrade!.suggestedModel).toBe("google/gemini-2.5-pro");
  });

  it("uses userConfig cheap model for expensive→cheap downgrade (Rule 1b)", () => {
    // Subagent on opus doing read-only tasks with median ≤3 calls → Rule 1b fires → cheap tier
    const metrics = new Map<string, AgentMetrics>([
      [
        "explore",
        makeMetrics({
          agent: "explore",
          taskNature: "read-only",
          models: new Map([["github-copilot/claude-opus-4.6", 10]]),
          totalCalls: 10,
          sessionCount: 5,
          callsPerSession: [1, 2, 3, 2, 1],
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 10, googleUserConfig);
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "explore");
    expect(downgrade).toBeDefined();
    expect(downgrade!.suggestedModel).toBe("google/gemini-2.5-flash");
  });

  it("uses userConfig cheap model for new-agent suggestions (Rule 4b)", () => {
    // Read-only agent on moderate tier with many simple sessions → Rule 4b fires → new-agent
    const metrics = new Map<string, AgentMetrics>([
      [
        "explore",
        makeMetrics({
          agent: "explore",
          mode: "subagent",
          models: new Map([["github-copilot/claude-sonnet-4.6", 30]]),
          totalCalls: 30,
          sessionCount: 10,
          // 8 of 10 sessions are ≤5 calls (≥50% simple ratio triggers Rule 4b)
          callsPerSession: [2, 3, 4, 5, 2, 3, 2, 4, 10, 12],
          taskNature: "read-only",
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 30, googleUserConfig);
    const newAgent = recs.find((r) => r.type === "new-agent" && r.suggestedAgentName === "search");
    expect(newAgent).toBeDefined();
    expect(newAgent!.suggestedModel).toBe("google/gemini-2.5-flash");
    expect(newAgent!.suggestedAgentConfig).toContain("model: google/gemini-2.5-flash");
  });

  it("uses userConfig cheap model for moderate→cheap downgrade (Rule 4c)", () => {
    // Agent on sonnet with simple tasks, median ≤3 → Rule 4c fires → cheap tier
    const customUserConfig: UserConfig = {
      preferredModels: {
        expensive: "opencode/claude-opus-4.6",
        moderate: "opencode/claude-sonnet-4.6",
        cheap: "opencode/gpt-5-nano",
      },
      providers: ["opencode"],
    };
    const metrics = new Map<string, AgentMetrics>([
      [
        "helper",
        makeMetrics({
          agent: "helper",
          mode: "subagent",
          models: new Map([["github-copilot/claude-sonnet-4.6", 20]]),
          totalCalls: 20,
          sessionCount: 5,
          callsPerSession: [2, 3, 2, 3, 2],
          taskNature: "write",
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>([
      ["helper", { name: "helper", mode: "subagent", model: "github-copilot/claude-sonnet-4.6" }],
    ]);
    const recs = generateRecommendations(metrics, configs, 20, customUserConfig);
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "helper");
    expect(downgrade).toBeDefined();
    expect(downgrade!.suggestedModel).toBe("opencode/gpt-5-nano");
  });

  it("falls back to Claude models when userConfig is null", () => {
    // Same setup as the moderate downgrade test, but with null userConfig
    const metrics = new Map<string, AgentMetrics>([
      [
        "coder",
        makeMetrics({
          agent: "coder",
          taskNature: "mixed",
          callsPerSession: [6, 7, 8, 5, 6],
        }),
      ],
    ]);
    const configs = new Map<string, AgentConfig>();
    const recs = generateRecommendations(metrics, configs, 20, null);
    const downgrade = recs.find((r) => r.type === "downgrade" && r.agent === "coder");
    expect(downgrade).toBeDefined();
    expect(downgrade!.suggestedModel).toContain("claude-sonnet");
  });
});

// ─── 29. getModelCostTier enhanced patterns ───────────────────────────────────

describe("getModelCostTier enhanced patterns", () => {
  // ── Google Gemini ───────────────────────────────────────────────────────────
  it("google/gemini-3-pro-preview is expensive (gemini-3 + pro)", () => {
    expect(getModelCostTier("google/gemini-3-pro-preview")).toBe("expensive");
  });

  it("google/gemini-2.5-flash is cheap (flash)", () => {
    expect(getModelCostTier("google/gemini-2.5-flash")).toBe("cheap");
  });

  it("google/gemini-2.5-flash-lite is cheap (flash + lite)", () => {
    expect(getModelCostTier("google/gemini-2.5-flash-lite")).toBe("cheap");
  });

  it("google/gemini-2.5-pro is moderate (pro but not gemini-3)", () => {
    expect(getModelCostTier("google/gemini-2.5-pro")).toBe("moderate");
  });

  // ── DeepSeek ────────────────────────────────────────────────────────────────
  it("synthetic/hf:deepseek-ai/DeepSeek-R1 is expensive (R1)", () => {
    expect(getModelCostTier("synthetic/hf:deepseek-ai/DeepSeek-R1")).toBe("expensive");
  });

  it("synthetic/hf:deepseek-ai/DeepSeek-V3 is moderate (V3)", () => {
    expect(getModelCostTier("synthetic/hf:deepseek-ai/DeepSeek-V3")).toBe("moderate");
  });

  // ── OpenAI / opencode GPT-5 family ──────────────────────────────────────────
  it("opencode/gpt-5 is expensive", () => {
    expect(getModelCostTier("opencode/gpt-5")).toBe("expensive");
  });

  it("opencode/gpt-5-nano is cheap (nano overrides gpt-5)", () => {
    expect(getModelCostTier("opencode/gpt-5-nano")).toBe("cheap");
  });

  it("opencode/gpt-5-mini is cheap (mini overrides gpt-5)", () => {
    expect(getModelCostTier("opencode/gpt-5-mini")).toBe("cheap");
  });

  // ── Kimi ────────────────────────────────────────────────────────────────────
  it("opencode/kimi-k2.5 is expensive (k2.5)", () => {
    expect(getModelCostTier("opencode/kimi-k2.5")).toBe("expensive");
  });

  it("opencode/kimi-k2 is moderate (k2 without .5)", () => {
    expect(getModelCostTier("opencode/kimi-k2")).toBe("moderate");
  });

  // ── Claude (existing behaviour, regression guard) ───────────────────────────
  it("github-copilot/claude-opus-4.6 is expensive (opus, existing behaviour)", () => {
    expect(getModelCostTier("github-copilot/claude-opus-4.6")).toBe("expensive");
  });

  it("github-copilot/claude-sonnet-4.6 is moderate (sonnet, existing behaviour)", () => {
    expect(getModelCostTier("github-copilot/claude-sonnet-4.6")).toBe("moderate");
  });

  it("github-copilot/claude-haiku-4.5 is cheap (haiku, existing behaviour)", () => {
    expect(getModelCostTier("github-copilot/claude-haiku-4.5")).toBe("cheap");
  });
});
