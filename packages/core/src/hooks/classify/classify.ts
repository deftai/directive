/**
 * Pure classify entry: payload → tool identity + write intent + paths (#2950 Phase A).
 * No process I/O, no ritual/scope/policy evaluation.
 */

import { isDirectWriteTool, isMcpTool, isShellTool, isSpawnTool } from "../tools.js";
import { agyWriteIntent } from "./agy-wire.js";
import { hookPathSet, hookShellCommand, hookWriteTargetPath } from "./paths.js";
import { hookPayloadTopLevelKeys } from "./payload.js";
import { piWriteIntent } from "./pi-wire.js";
import { hookToolName } from "./tool-name.js";
import type { ClassifyHookPayloadInput, HookClassification, HookWriteIntent } from "./types.js";

function writeIntentForTool(toolName: string | null, host?: string): HookWriteIntent {
  if (toolName === null) return "unknown";
  if (host === "agy") {
    const agy = agyWriteIntent(toolName);
    if (agy !== null) return agy;
  }
  if (host === "pi") {
    const pi = piWriteIntent(toolName);
    if (pi !== null) return pi;
  }
  if (isDirectWriteTool(toolName)) return "direct-write";
  if (isSpawnTool(toolName)) return "spawn";
  if (isShellTool(toolName)) return "shell";
  if (isMcpTool(toolName)) return "mcp";
  return "other";
}

/**
 * Classify a host hook payload without policy or filesystem access.
 */
export function classifyHookPayload(input: ClassifyHookPayloadInput): HookClassification {
  const toolName = hookToolName(input.payload, input.host);
  const writeTargetPath = hookWriteTargetPath(input.payload, input.host);
  return {
    toolName,
    writeIntent: writeIntentForTool(toolName, input.host),
    writeTargetPath,
    shellCommand: hookShellCommand(input.payload, input.host),
    topLevelKeys: hookPayloadTopLevelKeys(input.payload),
    paths: hookPathSet(input.payload, input.host),
  };
}
