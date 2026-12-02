/**
 * scope-provenance package surface (#3145).
 */

export {
  type ApprovedScopeMembershipFinding,
  type ApprovedScopeMembershipInput,
  type ApprovedScopeMembershipKind,
  CHANGELOG_REL,
  concreteProductionScopeEntries,
  evaluateApprovedScopeMembership,
  evaluateProductionScopeFence,
  isConcreteFileScopeEntry,
  isProductionRootPath,
  isTestOrFixturePath,
  PRODUCTION_ALLOWANCE_CAP,
  PRODUCTION_ALLOWANCE_FLOOR,
  type ProductionScopeFenceFinding,
  type ProductionScopeFenceInput,
  pathMatchesFileScope,
  productionAllowance,
} from "./base-fence.js";
export { compareExtractedIntent } from "./compare-intent.js";
export {
  APPROVED_SCOPE_DIR,
  type ApprovedScopeRecord,
  approvedScopeDir,
  approvedScopeIntentPath,
  approvedScopeIntentRel,
  approvedScopeRecordPath,
  buildApprovedScopeRecord,
  buildDelegatedApprovalStamp,
  computeFileScopeDigest,
  computeTextDigest,
  DELEGATED_APPROVAL_STAMP_KIND,
  DELEGATED_APPROVAL_STAMP_MINTED_VIA,
  DELEGATED_STAMP_CI_RESIDUAL_NOTE,
  DELEGATED_STAMP_MAX_WINDOW_HOURS,
  evaluateFenceApprovalStamp,
  extractFileScope,
  extractPlanId,
  type FenceApprovalStampVerdict,
  fenceAdmitsApprovalStamp,
  isDelegatedApprovalStamp,
  isHumanApprovalStamp,
  listApprovedScopeRecords,
  normalizeFileScope,
  readApprovedScopeRecord,
  scopeExpansion,
  writeApprovedScopeRecord,
} from "./digest.js";
export {
  baseApprovalAuthorizesCurrent,
  evaluateOneScopeProvenance,
  evaluateScopeProvenance,
  parseApprovedScopeRecordRaw,
  resolveDefaultBaseRef,
  type ScopeProvenanceFinding,
  type ScopeProvenanceOptions,
  type ScopeProvenanceResult,
  type ScopeProvenanceViolationKind,
} from "./evaluate.js";
export {
  extractIntentFromPayload,
  extractIntentFromRaw,
  GITHUB_ISSUE_REF_TYPES,
  type IntentPreimage,
} from "./extract-intent.js";
export { computeAuthHashV1 } from "./forge-approval.js";
export {
  DEFAULT_GIT_TIMEOUT_SECONDS,
  type DeclaredRefusalMode,
  type DeclaredRefusalRow,
  GIT_TIMEOUT_ENV,
  GitCallTimeoutError,
  type GitSpawn,
  parseGitTimeoutSeconds,
  resolveGitTimeoutSeconds,
  SCOPE_PROVENANCE_GIT_CALL_TIMEOUT,
} from "./git-call.js";
export { computeIntentDigest, INTENT_DIGEST_ALGO } from "./intent-digest.js";
export { parseJsonRejectingDuplicateKeys } from "./json-tokenizer.js";
export { allKnownMachineLeaves, KNOWN_MACHINE_WRITERS } from "./known-machine.js";
export {
  mintApprovedScopeArtifacts,
  recoverApprovedScopePairs,
  recoverIncompleteApprovedScopePair,
} from "./mint-artifacts.js";
