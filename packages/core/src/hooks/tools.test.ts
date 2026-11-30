import { describe, expect, it } from "vitest";
import { hookShellCommand } from "./classify/paths.js";
import {
  DIRECT_WRITE_HOOK_MATCHER,
  effectiveHookArgumentView,
  effectiveHookToolName,
  expectsLocalMutationDest,
  HOST_TOOL_SURFACE_AUDIT,
  isApplyPatchTool,
  isDirectWriteTool,
  isKillTool,
  isMcpTool,
  isMcpWriteShaped,
  isShellTool,
  isSpawnTool,
  KILL_HOOK_MATCHER,
  MCP_HOOK_MATCHER,
  MCP_PUSH_MERGE_BARE_NAMES,
  proxyWrapperCommandsDisagree,
  QUESTION_HOOK_MATCHER,
  SHELL_HOOK_MATCHER,
  SHELL_TOOL_NAMES,
} from "./tools.js";

describe("hooks tools classifiers (#2711 / #2952)", () => {
  it("isShellTool recognizes host shell spellings and rejects others", () => {
    expect(isShellTool("Shell")).toBe(true);
    expect(isShellTool("Bash")).toBe(true);
    expect(isShellTool("shell")).toBe(true);
    expect(isShellTool("run_terminal_command")).toBe(true);
    expect(isShellTool("monitor")).toBe(true);
    expect(isShellTool("run_terminal_cmd")).toBe(false);
    expect(isShellTool("Write")).toBe(false);
    expect(isShellTool("")).toBe(false);
  });

  it("isMcpTool covers prefix, bare-prefix, and server__ bridge shapes", () => {
    expect(isMcpTool("")).toBe(false);
    expect(isMcpTool("   ")).toBe(false);
    expect(isMcpTool("mcp__github__create_issue")).toBe(true);
    expect(isMcpTool("mcp_github_create_issue")).toBe(true);
    expect(isMcpTool("server__push_to_remote")).toBe(true);
    // Direct-write / shell tools with __ must not be treated as MCP.
    expect(isMcpTool("Write")).toBe(false);
    expect(isMcpTool("Shell")).toBe(false);
    // Bare push/merge names are NOT isMcpTool — classifyMcpTool owns them.
    expect(isMcpTool("merge_pull_request")).toBe(false);
    expect(isMcpTool("git_push")).toBe(false);
  });

  it("expectsLocalMutationDest separates filesystem writers from remote APIs (#5366)", () => {
    expect(isMcpWriteShaped("mcp__github__create_issue")).toBe(true);
    expect(expectsLocalMutationDest("mcp__github__create_issue")).toBe(false);
    expect(expectsLocalMutationDest("mcp__filesystem__write_file")).toBe(true);
    expect(expectsLocalMutationDest("edit_file")).toBe(true);
    expect(expectsLocalMutationDest("Write")).toBe(true);
    expect(expectsLocalMutationDest("mcp__github__delete_issue")).toBe(false);
    expect(expectsLocalMutationDest("mcp__serena__create_text_file")).toBe(true);
  });

  it("isMcpWriteShaped keeps host UI MCP non-write while edit/create stay write (#7352)", () => {
    expect(isMcpWriteShaped("mcp__ccd_turn__wrap_up")).toBe(false);
    expect(isMcpWriteShaped("mcp__ccd_turn__task_list")).toBe(false);
    expect(isMcpWriteShaped("mcp__fs__edit_record")).toBe(true);
    expect(expectsLocalMutationDest("mcp__fs__edit_record")).toBe(false);
    expect(isMcpWriteShaped("mcp__fs__create_note")).toBe(true);
    expect(expectsLocalMutationDest("mcp__fs__create_note")).toBe(false);
    expect(MCP_HOOK_MATCHER).toContain("mcp__.*");
    expect(MCP_HOOK_MATCHER).toContain(".*__.*");
  });

  it("isDirectWriteTool and isSpawnTool stay narrow", () => {
    expect(isDirectWriteTool("Write")).toBe(true);
    expect(isDirectWriteTool("Edit")).toBe(true);
    expect(isDirectWriteTool("EditNotebook")).toBe(true);
    expect(isDirectWriteTool("edit_notebook")).toBe(true);
    expect(DIRECT_WRITE_HOOK_MATCHER.split("|")).toContain("EditNotebook");
    expect(DIRECT_WRITE_HOOK_MATCHER.split("|")).toContain("edit_notebook");
    expect(isDirectWriteTool("Shell")).toBe(false);
    expect(isSpawnTool("Task")).toBe(true);
    expect(isSpawnTool("Shell")).toBe(false);
    expect(isApplyPatchTool("ApplyPatch")).toBe(true);
    expect(isApplyPatchTool("apply_patch")).toBe(true);
    expect(isApplyPatchTool("apply-patch")).toBe(true);
    expect(isApplyPatchTool("Write")).toBe(false);
    expect(isApplyPatchTool("Bash")).toBe(false);
  });

  it("downgrades Codex apply_patch write-form until a live payload is observed (#5094)", () => {
    expect(HOST_TOOL_SURFACE_AUDIT.codex.mutation.directWrite).toEqual([]);
    expect(HOST_TOOL_SURFACE_AUDIT.codex.mutation.shell).toContain("shell");
    expect(HOST_TOOL_SURFACE_AUDIT.codex.mutation.shell).toContain("Bash");
    expect(HOST_TOOL_SURFACE_AUDIT.codex.unobservedReason).toMatch(/apply_patch/i);
    expect(HOST_TOOL_SURFACE_AUDIT.codex.unobservedReason).toMatch(/#5094/);
    expect(HOST_TOOL_SURFACE_AUDIT.codex.unobservedReason).toMatch(/#5129/);
    expect(HOST_TOOL_SURFACE_AUDIT.codex.unobservedReason).toMatch(/workdir/i);
    expect(HOST_TOOL_SURFACE_AUDIT.codex.source).toMatch(/#4998/);
    expect(HOST_TOOL_SURFACE_AUDIT.codex.source).toMatch(/Bash/);
    expect(isShellTool("exec_command")).toBe(false);
  });

  it("SHELL / MCP hook matchers include expected tokens", () => {
    for (const name of SHELL_TOOL_NAMES) {
      expect(SHELL_HOOK_MATCHER).toContain(name);
    }
    for (const bare of MCP_PUSH_MERGE_BARE_NAMES) {
      expect(MCP_HOOK_MATCHER).toContain(bare);
    }
    expect(MCP_HOOK_MATCHER).toContain("mcp__.*");
    expect(MCP_HOOK_MATCHER).toContain("git[_-]?push");
    expect(MCP_HOOK_MATCHER).toContain("CallMcpTool");
    expect(MCP_HOOK_MATCHER).toContain("use_tool");
  });

  it("isKillTool and KILL_HOOK_MATCHER cover Grok kill (#5281)", () => {
    expect(isKillTool("kill_command_or_subagent")).toBe(true);
    expect(isKillTool("Kill_Command_Or_Subagent")).toBe(true);
    expect(isKillTool("Write")).toBe(false);
    expect(KILL_HOOK_MATCHER).toBe("kill_command_or_subagent");
    expect(HOST_TOOL_SURFACE_AUDIT.grok.mutation.kill).toContain("kill_command_or_subagent");
    expect(HOST_TOOL_SURFACE_AUDIT.grok.nonMutation.kill_command_or_subagent).toBeUndefined();
  });

  it("lists ask_user_question on Grok nonMutation hatch deny-class (#5373)", () => {
    expect(HOST_TOOL_SURFACE_AUDIT.grok.nonMutation.ask_user_question).toMatch(/#5373/);
    expect(HOST_TOOL_SURFACE_AUDIT.grok.nonMutation.ask_user_question).toMatch(/hatch/i);
    expect(HOST_TOOL_SURFACE_AUDIT.grok.unobservedReason).toBeNull();
    expect(QUESTION_HOOK_MATCHER).toContain("ask_user_question");
    expect(QUESTION_HOOK_MATCHER).toContain("AskQuestion");
  });

  it("projects nested proxy arguments for shell command parity (#5366)", () => {
    const wrapped = {
      toolName: "use_tool",
      tool_input: {
        tool_name: "run_terminal_command",
        arguments: { command: "git push origin HEAD", path: "decoy/src/a.ts" },
      },
    };
    expect(effectiveHookToolName("use_tool", wrapped)).toBe("run_terminal_command");
    expect(isShellTool(effectiveHookToolName("use_tool", wrapped))).toBe(true);
    expect(hookShellCommand(wrapped)).toBeNull();
    const view = effectiveHookArgumentView("use_tool", wrapped);
    expect(hookShellCommand(view)).toBe("git push origin HEAD");
    const direct = { tool_name: "Bash", tool_input: { command: "git status" } };
    expect(effectiveHookArgumentView("Bash", direct)).toBe(direct);
  });

  it("classifies the nested proxy command over a wrapper command (#7660)", () => {
    const wrapped = {
      toolName: "use_tool",
      tool_input: {
        command: "git status",
        tool_name: "run_terminal_command",
        arguments: { command: "git push origin HEAD" },
      },
    };
    expect(hookShellCommand(effectiveHookArgumentView("use_tool", wrapped))).toBe(
      "git push origin HEAD",
    );
    expect(proxyWrapperCommandsDisagree("use_tool", wrapped)).toBe(true);
    const same = {
      toolName: "use_tool",
      tool_input: {
        command: "git push origin HEAD",
        arguments: { command: "git push origin HEAD" },
      },
    };
    expect(proxyWrapperCommandsDisagree("use_tool", same)).toBe(false);
    expect(hookShellCommand(effectiveHookArgumentView("use_tool", same))).toBe(
      "git push origin HEAD",
    );
    const wrapperOnly = { toolName: "use_tool", tool_input: { command: "git status" } };
    expect(effectiveHookArgumentView("use_tool", wrapperOnly)).toBe(wrapperOnly);
    expect(proxyWrapperCommandsDisagree("use_tool", wrapperOnly)).toBe(false);
    const nestedOnly = {
      toolName: "use_tool",
      tool_input: { arguments: { command: "git status" } },
    };
    expect(proxyWrapperCommandsDisagree("use_tool", nestedOnly)).toBe(false);
    expect(proxyWrapperCommandsDisagree("Bash", wrapped)).toBe(false);
    const aliased = {
      toolName: "use_tool",
      tool_input: { command: "git status", arguments: { cmd: "git push origin HEAD" } },
    };
    expect(proxyWrapperCommandsDisagree("use_tool", aliased)).toBe(true);
    expect(hookShellCommand(effectiveHookArgumentView("use_tool", aliased))).toBe(
      "git push origin HEAD",
    );
  });
});
