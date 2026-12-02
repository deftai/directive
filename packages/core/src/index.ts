import type { EngineInfo } from "@deftai/directive-types";
import { readCorePackageVersion } from "./engine-version.js";

/**
 * `@deftai/directive-core` — the deft directive engine core.
 *
 * Hosts the ported enforcement gates during the strangler-fig migration
 * (#1530). The Wave-1 encoding gate (`verify:encoding`, #1718) is re-exported
 * flat from the root for backward compatibility. The Wave-2 gates each expose
 * an `evaluate()` / `EvaluateResult` pair, so they are re-exported under stable
 * namespaces here (and as `@deftai/directive-core/<gate>` subpaths in package.json) to
 * avoid colliding on those shared symbol names.
 */

export * as approvers from "./approvers/index.js";
export * as authz from "./authz/index.js";
export * as branch from "./branch/index.js";
export * as cache from "./cache/index.js";
export * as capacity from "./capacity/index.js";
export * as changelog from "./changelog/index.js";
export * as check from "./check/index.js";
export * as classChecks from "./class-checks/index.js";
export * as codebase from "./codebase/index.js";
export * as consumerCheckContract from "./consumer-check-contract/index.js";
export * from "./coverage-applicability/index.js";
export * from "./coverage-hotspots/index.js";
export * as deliveryAttempt from "./delivery-attempt/index.js";
export * as dispatchPostcondition from "./dispatch-postcondition/index.js";
export * as doctor from "./doctor/index.js";
export * as durableEffectAcquisition from "./durable-effect-acquisition/index.js";
export * from "./encoding/index.js";
export * as escalation from "./escalation/index.js";
export * as evalCrud from "./eval/crud-telemetry.js";
export * as evalHealth from "./eval/health.js";
export * as evalReport from "./eval/report.js";
export * as evalRun from "./eval/run.js";
export * as evalVersionPin from "./eval/version-pin.js";
export * as events from "./events/attribution-ledger.js";
export * from "./forward-coverage/evaluate.js";
export * as freshness from "./freshness/index.js";
// #2951 Phase 1: contained-write API for product sinks.
export {
  ContainedWriteError,
  ContainedWriteErrorCode,
  type ContainedWriteInput,
  type ContainedWriteMode,
  type ContainedWriteResult,
  containedWrite,
  resolveContainedTarget,
} from "./fs/contained-write.js";
// #3487: single source of truth for walk exclusions, shared by every gate.
export {
  AGENT_HOST_WORKING_DIRS,
  AGENT_SCRATCH_DIRS,
  NON_PRODUCT_DIRS,
} from "./fs/non-product-dirs.js";
export {
  assertDestinationNotSymlink,
  assertDirectoryNotSymlink,
  assertProjectionContained,
  assertWriteTargetSafe,
  PROJECTION_CONTAINMENT_REFUSED_EXIT_CODE,
  ProjectionContainmentError,
  walkDirectoryRejectSymlinks,
} from "./fs/projection-containment.js";
export * as handoffEvidence from "./handoff-evidence/index.js";
export * as intake from "./intake/index.js";
export * as layout from "./layout/index.js";
export * as lifecycle from "./lifecycle/index.js";
export * as literalAcceptance from "./literal-acceptance/index.js";
export * as metrics from "./metrics/index.js";
export * as observableScope from "./observable-scope/index.js";
export * as onePrUnit from "./one-pr-unit/index.js";
export * as orchestration from "./orchestration/index.js";
export * as packs from "./packs/index.js";
export * as parentTurnShape from "./parent-turn-shape/index.js";
export * as platform from "./platform/index.js";
export * as agentMemoryGrant from "./policy/agent-memory-grant.js";
export {
  FIELD_COVERAGE_MODE,
  FIELD_COVERAGE_MODE_CLI_ALIAS,
  setCoverageMode,
} from "./policy/coverage-mode.js";
export * as policy from "./policy/index.js";
export * as prClosingKeywords from "./pr-closing-keywords/index.js";
export * as prMergeReadiness from "./pr-merge-readiness/index.js";
export * as prMonitor from "./pr-monitor/index.js";
export * as prProtectedIssues from "./pr-protected-issues/index.js";
export * as prWaitMergeable from "./pr-wait-mergeable/index.js";
export * as prePrController from "./pre-pr-controller/index.js";
export * as preflight from "./preflight/index.js";
export * as presentationCeiling from "./presentation-ceiling/index.js";
export * as presentationCoverage from "./presentation-coverage/index.js";
export * as productFirstDoneGate from "./product-first-done-gate/index.js";
export * as project from "./project/index.js";
export * as release from "./release/index.js";
export * as releaseBump from "./release-bump/index.js";
export * as releaseE2e from "./release-e2e/index.js";
export * as releasePublish from "./release-publish/index.js";
export * as releaseRollback from "./release-rollback/index.js";
export * as render from "./render/index.js";
export * as resolution from "./resolution/index.js";
export * as runSummary from "./run-summary/index.js";
export * as scm from "./scm/index.js";
export * as scope from "./scope/index.js";
export * as scopeProvenance from "./scope-provenance/index.js";
export * as session from "./session/index.js";
export * as slash from "./slash/index.js";
export * as slice from "./slice/index.js";
export * as storyReady from "./story-ready/index.js";
export * as swarm from "./swarm/index.js";
export * as testBoundary from "./test-boundary/index.js";
export * as toolEvents from "./tool-events/index.js";
export * as triage from "./triage/index.js";
export * as userConfig from "./user-config/index.js";
export * as validateContent from "./validate-content/index.js";
export * as vbriefActivate from "./vbrief-activate/index.js";
export * as vbriefBuild from "./vbrief-build/index.js";
export * as vbriefReconcile from "./vbrief-reconcile/index.js";
export * as vbriefValidate from "./vbrief-validate/index.js";
export * as vbriefValidation from "./vbrief-validation/index.js";
export * as verifyAc from "./verify-ac/index.js";
export * as verifyEnv from "./verify-env/index.js";
export * as verifySource from "./verify-source/index.js";
export * as wipCap from "./wip-cap/index.js";
export * as xbrief from "./xbrief/index.js";
export * as xbriefMigrate from "./xbrief-migrate/index.js";

export const CORE_PACKAGE = "@deftai/directive-core" as const;

/** Returns identifying metadata for the core engine package. */
export function engineInfo(): EngineInfo {
  return { name: CORE_PACKAGE, version: readCorePackageVersion() };
}
