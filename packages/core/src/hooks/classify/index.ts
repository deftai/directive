/**
 * Pure hook payload classification (#2950 Phase A).
 *
 * Payload → tool identity + write intent + path set. No process I/O.
 * Policy / ritual / scope / permission emission stay in dispatcher + CLI adapter.
 */

export { classifyHookPayload } from "./classify.js";
export {
  EXACT_LIFECYCLE_VERBS,
  type ExactLifecycleCommandConflict,
  type ExactLifecycleCommandInspection,
  type ExactLifecycleCommandResult,
  type ExactLifecycleCommandRewrite,
  type ExactLifecycleVerb,
  exactLifecycleCommandVerb,
  type HintedLifecycleSessionId,
  HOST_IDENTITY_PROVIDERS,
  type HookHostIdentityProvider,
  type HookHostIdentityResolution,
  type HookHostIdentitySource,
  type HookHostIdentityStatus,
  hintUninspectableLifecycleCommand,
  hookHostIdentitySource,
  hostIdentityFallsBackToExplicitOwner,
  inspectExactLifecycleCommand,
  inspectHintedLifecycleSessionId,
  MAX_HOOK_HOST_IDENTITY_UTF8_BYTES,
  PI_HOST_IDENTITY_SOURCE,
  PI_PRINT_COMPANION_ENV_VAR,
  type PiHookHostIdentityResolution,
  resolveHookHostIdentity,
  resolvePiHookHostIdentity,
  rewriteExactLifecycleCommand,
} from "./host-session-identity.js";
export {
  hookApplyPatchBodyPaths,
  hookApplyPatchBodyText,
  hookMcpArgsText,
  hookMutationTargetPaths,
  hookPathSet,
  hookShellCommand,
  hookWriteTargetPath,
  normalizeMutationTargetPaths,
  resolveMutationTargetPath,
} from "./paths.js";
export {
  fieldPresent,
  fieldString,
  firstString,
  hookPayloadEnvironBag,
  hookPayloadTopLevelKeys,
  landProcessOnlyFlagOnToolInput,
  mergeHookDispatchEnviron,
  record,
  toolInputRecord,
} from "./payload.js";
export {
  PI_ADMISSION_VERDICT,
  PI_MIN_ADMITTED_VERSION,
  PI_OBSERVED_BUILTIN_TOOLS,
  PI_OBSERVED_HOST_VERSION,
  PI_OBSERVED_ON,
  PI_OBSERVED_PLATFORM,
  PI_TOOL_CALL_FIXTURES,
  type PiAdmissionVerdict,
  type PiDepositWiring,
  type PiObservedBuiltinTool,
  type PiPropertyMitigation,
  type PiPropertyStatus,
  type PiPropertyVerdict,
  piDepositAdmitted,
  piVersionMeetsFloor,
} from "./pi-observation.js";
export {
  deepFreezeValue,
  evaluatePiSpawnerOutcome,
  normalizePiHookPayload,
  PI_TOOL_DISPOSITIONS,
  type PiParsedHookOutput,
  type PiRenderableDecision,
  type PiSpawnerOutcome,
  type PiToolCallDecision,
  type PiToolDisposition,
  parsePiHookOutput,
  piWriteIntent,
  renderPiHostDecision,
} from "./pi-wire.js";
export {
  applyPatchBodyFieldTexts,
  applyPatchBodyTextFromParsed,
  applyPatchHarvestedInputUnclassified,
  applyPatchHasCanonicalEnvelope,
  applyPatchMutationPaths,
  parseHookStdin,
  stripUtf8Bom,
} from "./stdin.js";
export {
  hookToolName,
  inferCursorDirectWriteToolName,
  type MissingToolNameInput,
  missingToolNameMessage,
} from "./tool-name.js";
export type {
  ClassifyHookHost,
  ClassifyHookPayloadInput,
  HookClassification,
  HookPayloadContext,
  HookWriteIntent,
  ParsedHookPayload,
} from "./types.js";
export { CLASSIFY_HOOK_HOSTS } from "./types.js";
