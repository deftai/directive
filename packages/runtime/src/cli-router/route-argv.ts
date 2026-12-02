/**
 * Maps `directive <namespace> <verb>` argv to flat dispatcher verbs (#1670 / #11 S3).
 * Mirrors the `task <namespace>:<verb>` surface one-to-one.
 */

import { dropLeadingDoubleDash, resolveCanonicalVerb } from "../dispatch.js";

/** Top-level UX verbs promoted above the namespace layer (#1670). */
export const TOP_LEVEL_UX_VERBS = [
  "init",
  "update",
  "check",
  "doctor",
  "version",
  "feature",
] as const;

/**
 * Retired installation verbs (AC13.6 / AC3.16). Unknown-command — not revived.
 * Contract migrate remains via the Contract 1 entry; this is the user-facing CLI verb.
 */
export const RETIRED_TOP_LEVEL_INSTALL_VERBS = new Set([
  "migrate",
  "bootstrap",
  "sync",
  "install-upgrade",
  "install-uninstall",
]);

/** Stubbed until a later story lands the handler (#1670 / #11). */
export const STUBBED_TOP_LEVEL_VERBS = new Set<string>([]);

/** Registered but not yet implemented as TS handlers. */
export const DEFERRED_TOP_LEVEL_VERBS = new Set<string>(["feature"]);

/** scope:* lifecycle verbs routed through scope-lifecycle handler. */
export const SCOPE_LIFECYCLE_VERBS = new Set([
  "promote",
  "activate",
  "complete",
  "fail",
  "cancel",
  "restore",
  "block",
  "unblock",
  "stamp-evidence",
  "bind-clause",
  "confess",
]);

/** pr:* task names that do not hyphenate 1:1 to handler stems. */
export const PR_VERB_MAP: Readonly<Record<string, string>> = {
  "merge-ready": "pr-merge-readiness",
  "check-protected-issues": "pr-protected-issues",
  "check-closing-keywords": "pr-closing-keywords",
  "wait-mergeable-and-merge": "pr-wait-mergeable",
  watch: "pr-watch",
  "finish-loop": "pr-finish-loop",
};

/** verify:* aliases that map to non-verify-* handler stems. */
export const VERIFY_VERB_MAP: Readonly<Record<string, string>> = {
  routing: "swarm-routing-verify",
  "codebase-map-fresh": "codebase-map-fresh",
  "strategy-output": "validate-strategy-output",
  "vbrief-conformance": "vbrief-validate",
  "destructive-gh-verbs": "preflight-gh",
  "cache-fresh": "preflight-cache",
  "pack-drift": "pack-render",
};

/** Namespace handlers that require a subcommand token after the handler stem. */
export const SUBCOMMAND_ROUTES: Readonly<Record<string, readonly [string, string]>> = {
  "triage:accept": ["triage-actions", "accept"],
  "triage:reject": ["triage-actions", "reject"],
  "triage:defer": ["triage-actions", "defer"],
  "triage:needs-ac": ["triage-actions", "needs-ac"],
  "triage:mark-duplicate": ["triage-actions", "mark-duplicate"],
  "triage:status": ["triage-actions", "status"],
  "triage:reset": ["triage-actions", "reset"],
  "triage:history": ["triage-actions", "history"],
  "triage:bulk-accept": ["triage-bulk", "accept"],
  "triage:bulk-reject": ["triage-bulk", "reject"],
  "triage:bulk-defer": ["triage-bulk", "defer"],
  "triage:bulk-needs-ac": ["triage-bulk", "needs-ac"],
  "triage:show": ["triage-queue", "show"],
  "triage:audit": ["triage-queue", "audit"],
  "cache:put": ["cache", "put"],
  "cache:get": ["cache", "get"],
  "cache:invalidate": ["cache", "invalidate"],
  "cache:fetch-all": ["cache", "fetch-all"],
  "cache:prune": ["cache", "prune"],
  "cache:clear": ["cache", "clear"],
  "cache:archive-closed": ["cache", "archive-closed"],
  "cache:archive-list": ["cache", "archive-list"],
  "cache:restore-from-archive": ["cache", "restore-from-archive"],
  "triage:cache-archive": ["cache", "archive-closed"],
  "triage:archive-list": ["cache", "archive-list"],
  "triage:restore-from-archive": ["cache", "restore-from-archive"],
  "policy:show": ["policy", "show"],
  "policy:disable-directive": ["policy", "disable-directive"],
  "policy:enable-directive": ["policy", "enable-directive"],
  "policy:enforce-branches": ["policy", "enforce-branches"],
  "policy:allow-direct-commits": ["policy", "allow-direct-commits"],
  "policy:allow-destructive-gh-verbs": ["policy", "allow-destructive-gh-verbs"],
  "policy:enforce-destructive-gh-verbs": ["policy", "enforce-destructive-gh-verbs"],
  "policy:allow-bot-merge": ["policy", "allow-bot-merge"],
  "policy:enable-value-feedback": ["policy", "enable-value-feedback"],
  "policy:disable-host-hooks": ["policy", "disable-host-hooks"],
  "policy:set-ceremony-dial": ["policy", "set-ceremony-dial"],
  "policy:set-coverage-mode": ["policy", "set-coverage-mode"],
  "policy:set-changelog-mode": ["policy", "set-changelog-mode"],
  "policy:set-spec-guard-enforcement": ["policy", "set-spec-guard-enforcement"],
  "policy:set-one-pr-scope-proof": ["policy", "set-one-pr-scope-proof"],
  "policy:set-hook-enforcement": ["policy", "set-hook-enforcement"],
  "policy:clear-value-feedback": ["policy", "clear-value-feedback"],
  "authz:show": ["authz", "show"],
  "authz:uat-start": ["authz", "uat-start"],
  "authz:uat-suspend": ["authz", "uat-suspend"],
  "authz:grant": ["authz", "grant"],
  "authz:revoke": ["authz", "revoke"],
  "kill-switch:on": ["kill-switch", "on"],
  "kill-switch:off": ["kill-switch", "off"],
  "delegate:enroll": ["delegate", "enroll"],
  "delegate:off": ["delegate", "off"],
  "delegate:status": ["delegate", "status"],
  "escalation:file": ["escalation-cli", "file"],
  "escalation:list": ["escalation-cli", "list"],
  "escalation:resolve": ["escalation-cli", "resolve"],
  "escalation:batch-approve": ["escalation-cli", "batch-approve"],
  "product-signal:status": ["product-signal", "status"],
  "product-signal:enable": ["product-signal", "enable"],
  "product-signal:consent": ["product-signal", "consent"],
  "product-signal:submit": ["product-signal", "submit"],
  "product-signal:bootstrap-sink": ["product-signal", "bootstrap-sink"],
  "vbrief:reconcile-graph": ["vbrief-reconcile", "graph"],
  "vbrief:reconcile-labels": ["vbrief-reconcile", "labels"],
  "vbrief:reconcile-umbrellas": ["vbrief-reconcile", "umbrellas"],
  "slice:record-existing": ["slice", "record-existing"],
  "slice:list": ["slice", "list"],
  "github-body:issue-create": ["github-body", "issue-create"],
  "github-body:issue-edit": ["github-body", "issue-edit"],
  "github-body:issue-fetch": ["github-body", "issue-fetch"],
  "github-body:issue-lint": ["github-body", "issue-lint"],
  "github-body:comment-create": ["github-body", "comment-create"],
  "github-body:comment-edit": ["github-body", "comment-edit"],
  "github-body:pr-edit": ["github-body", "pr-edit"],
  "github-body:pr-lint": ["github-body", "pr-lint"],
  // #5521: pinned AGENTS scm:body:* colon aliases → github-body engine (argv inserts subcommand)
  "scm:body:issue:create": ["github-body", "issue-create"],
  "scm:body:issue:edit": ["github-body", "issue-edit"],
  "scm:body:issue:fetch": ["github-body", "issue-fetch"],
  "scm:body:issue:lint": ["github-body", "issue-lint"],
  "scm:body:comment:create": ["github-body", "comment-create"],
  "scm:body:comment:edit": ["github-body", "comment-edit"],
  "scm:body:pr:edit": ["github-body", "pr-edit"],
  "scm:body:pr:lint": ["github-body", "pr-lint"],
  "plan-sequence:set": ["plan-sequence", "set"],
  "plan-sequence:current": ["plan-sequence", "current"],
  "plan-sequence:clear": ["plan-sequence", "clear"],
  "plan-sequence:advance": ["plan-sequence", "advance"],
  "plan-sequence:insert": ["plan-sequence", "insert"],
};

/** Eight scm:body:* dual-invoke names (#5521); keep in sync with SUBCOMMAND_ROUTES above. */
export const SCM_BODY_COLON_VERBS = [
  "scm:body:issue:create",
  "scm:body:issue:edit",
  "scm:body:issue:fetch",
  "scm:body:issue:lint",
  "scm:body:comment:create",
  "scm:body:comment:edit",
  "scm:body:pr:edit",
  "scm:body:pr:lint",
] as const;

/**
 * Colon forms handled by explicit `routeNamespaceVerb` branches (not SUBCOMMAND_ROUTES /
 * PR_VERB_MAP / VERIFY_VERB_MAP / SCOPE_LIFECYCLE_VERBS). Scraped by rule-to-verb parity
 * so valid citations like `deft framework:doctor` pass (#5521).
 */
export const ROUTER_BRANCH_COLON_VERBS = [
  "framework:doctor",
  "agents:refresh",
  "scope:demote",
  "scope:decompose",
  "scope:undo",
  "scope:record-approved-scope",
  "scope:record-observable-scope",
  "scope:record-intent-constraint",
  "approvers:enroll",
  "approvers:remove",
  "scm:issue:design-critique-chip",
  "scm:issue:design-critique-stale-ready",
  "scm:issue:work-claim",
  "issue:ingest",
  "issue:emit",
  "issue:sync-from-xbrief",
] as const;

export type RouteKind = "dispatch" | "stub";

export interface RoutedArgv {
  kind: RouteKind;
  argv: string[];
  stubMessage?: string;
}

function isMetaVerb(token: string): boolean {
  return token === "--help" || token === "-h" || token === "--version" || token === "-V";
}

function retiredInstallStub(first: string): RoutedArgv {
  const suggestion =
    first === "migrate" || first === "install-upgrade"
      ? " Did you mean: upgrade?"
      : first === "bootstrap" || first === "sync"
        ? " Did you mean: install?"
        : first === "install-uninstall"
          ? " Did you mean: uninstall?"
          : "";
  return {
    kind: "stub",
    argv: [],
    stubMessage:
      `Unknown command '${first}'. Known installation commands: install, upgrade, uninstall, doctor.` +
      suggestion,
  };
}

function routeTopLevel(first: string, rest: string[]): RoutedArgv | null {
  if (RETIRED_TOP_LEVEL_INSTALL_VERBS.has(first)) {
    return retiredInstallStub(first);
  }
  if (first === "version") {
    return { kind: "dispatch", argv: ["--version", ...rest] };
  }
  if (first === "check" || first === "doctor") {
    return { kind: "dispatch", argv: [first, ...rest] };
  }
  if (first === "init" || first === "update") {
    return { kind: "dispatch", argv: [first, ...rest] };
  }
  if (STUBBED_TOP_LEVEL_VERBS.has(first)) {
    return {
      kind: "stub",
      argv: [],
      stubMessage: `directive ${first}: not yet implemented in the TS CLI (#1670 / #11).`,
    };
  }
  if (DEFERRED_TOP_LEVEL_VERBS.has(first)) {
    return {
      kind: "stub",
      argv: [],
      stubMessage: `directive ${first}: not yet implemented in the TS CLI (#1670 / #11).`,
    };
  }
  return null;
}

function routeSubcommandKey(ns: string, verb: string, rest: string[]): RoutedArgv | null {
  const colonKey = `${ns}:${verb}`;
  const mapped = SUBCOMMAND_ROUTES[colonKey];
  if (mapped !== undefined) {
    return { kind: "dispatch", argv: [...mapped, ...rest] };
  }
  return null;
}

function routeNamespaceVerb(ns: string, verb: string, rest: string[]): RoutedArgv | null {
  const colonKey = `${ns}:${verb}`;

  const subcommand = routeSubcommandKey(ns, verb, rest);
  if (subcommand !== null) return subcommand;

  // PR stems (watch → pr-watch) must win over colon aliases like pr:watch (#2652),
  // otherwise `directive pr watch` would dispatch the colon token and break PR_VERB_MAP.
  if (ns === "pr") {
    const prStem = PR_VERB_MAP[verb];
    if (prStem !== undefined) {
      return { kind: "dispatch", argv: [prStem, ...rest] };
    }
  }

  if (resolveCanonicalVerb(colonKey) !== null) {
    return { kind: "dispatch", argv: [colonKey, ...rest] };
  }

  if (ns === "framework" && verb === "doctor") {
    return { kind: "dispatch", argv: ["doctor", ...rest] };
  }

  if (ns === "agents" && verb === "refresh") {
    return { kind: "dispatch", argv: ["agents-refresh", ...rest] };
  }

  if (ns === "scope") {
    if (SCOPE_LIFECYCLE_VERBS.has(verb)) {
      return { kind: "dispatch", argv: ["scope-lifecycle", verb, ...rest] };
    }
    if (verb === "demote") return { kind: "dispatch", argv: ["scope-demote", ...rest] };
    if (verb === "decompose") return { kind: "dispatch", argv: ["scope-decompose", ...rest] };
    if (verb === "undo") return { kind: "dispatch", argv: ["scope-undo", ...rest] };
    if (verb === "record-approved-scope") {
      return { kind: "dispatch", argv: ["scope-record-approved-scope", ...rest] };
    }
    if (verb === "record-observable-scope") {
      return { kind: "dispatch", argv: ["scope-record-observable-scope", ...rest] };
    }
    if (verb === "record-intent-constraint") {
      return { kind: "dispatch", argv: ["scope-record-intent-constraint", ...rest] };
    }
  }

  if (ns === "approvers") {
    if (verb === "enroll") return { kind: "dispatch", argv: ["approvers-enroll", ...rest] };
    if (verb === "remove") return { kind: "dispatch", argv: ["approvers-remove", ...rest] };
  }

  if (ns === "verify") {
    const verifyStem = VERIFY_VERB_MAP[verb];
    if (verifyStem !== undefined) {
      return { kind: "dispatch", argv: [verifyStem, ...rest] };
    }
  }

  if (ns === "scm" && verb === "issue:design-critique-chip") {
    return { kind: "dispatch", argv: ["scm", "issue", "design-critique-chip", ...rest] };
  }

  if (ns === "scm" && verb === "issue:design-critique-stale-ready") {
    return { kind: "dispatch", argv: ["scm", "issue", "design-critique-stale-ready", ...rest] };
  }

  if (ns === "scm" && verb === "issue:work-claim") {
    return { kind: "dispatch", argv: ["scm", "issue", "work-claim", ...rest] };
  }

  if (ns === "issue" && verb === "ingest") {
    return { kind: "dispatch", argv: ["issue-ingest", ...rest] };
  }
  if (ns === "issue" && verb === "emit") {
    return { kind: "dispatch", argv: ["issue-emit", ...rest] };
  }
  if (ns === "issue" && verb === "sync-from-xbrief") {
    return { kind: "dispatch", argv: ["issue-sync-from-xbrief", ...rest] };
  }

  if (ns === "triage" && verb.startsWith("bulk-")) {
    return { kind: "dispatch", argv: ["triage-bulk", verb.slice("bulk-".length), ...rest] };
  }

  const hyphenStem = `${ns}-${verb}`;
  if (resolveCanonicalVerb(hyphenStem) !== null) {
    return { kind: "dispatch", argv: [hyphenStem, ...rest] };
  }

  return null;
}

/** Split `namespace:verb` task keys (e.g. scope:promote) for namespace routing (#2654). */
function tryColonNamespaceRoute(first: string, rest: readonly string[]): RoutedArgv | null {
  // Registered colon aliases (policy:show, pr:watch, …) stay on the flat path.
  if (resolveCanonicalVerb(first) !== null) return null;
  const colon = first.indexOf(":");
  if (colon <= 0) return null;
  const ns = first.slice(0, colon);
  const verb = first.slice(colon + 1);
  if (verb.length === 0) return null;
  return routeNamespaceVerb(ns, verb, [...rest]);
}

/** Split `scope-<verb>` dash aliases (e.g. scope-promote) for namespace routing (#2654). */
function tryScopeDashRoute(first: string, rest: readonly string[]): RoutedArgv | null {
  if (resolveCanonicalVerb(first) !== null) return null;
  const prefix = "scope-";
  if (!first.startsWith(prefix)) return null;
  const verb = first.slice(prefix.length);
  if (verb.length === 0) return null;
  return routeNamespaceVerb("scope", verb, [...rest]);
}

function routeThreeToken(
  ns: string,
  verb: string,
  subverb: string,
  rest: string[],
): RoutedArgv | null {
  if (ns === "scm" && verb === "issue") {
    return { kind: "dispatch", argv: ["scm", "issue", subverb, ...rest] };
  }

  if (ns === "vbrief" && verb === "reconcile") {
    return { kind: "dispatch", argv: ["vbrief-reconcile", subverb, ...rest] };
  }

  if (ns === "policy" && verb === "set") {
    return { kind: "dispatch", argv: ["policy-set", subverb, ...rest] };
  }

  const compositeKey = `${ns}:${verb}-${subverb}`;
  const subcommand = SUBCOMMAND_ROUTES[compositeKey];
  if (subcommand !== undefined) {
    return { kind: "dispatch", argv: [...subcommand, ...rest] };
  }

  return null;
}

/** Routed heads that `routeArgv` returns as given: help and version forms (#6912). */
const META_HEADS = new Set(["--help", "-h", "help", "--version", "-V"]);

/**
 * Handlers whose next token may be a subcommand (#6912): the handler of every
 * SUBCOMMAND_ROUTES value, plus scope-lifecycle.
 */
const SUBCOMMAND_HANDLERS: ReadonlySet<string> = new Set([
  ...Object.values(SUBCOMMAND_ROUTES).map(([handler]) => handler),
  "scope-lifecycle",
]);

function isWordToken(token: string | undefined): boolean {
  return token !== undefined && token.length > 0 && !token.startsWith("-");
}

/**
 * #6912 / #6887: drop one lone `--` at the boundary between the routed verb tokens and the
 * user's arguments. The boundary is after the next token when the head is a subcommand
 * handler and that token is a word; otherwise it is right after the head. `scm` results
 * (whose `--` reaches `gh`), meta forms, empty argv and stubs are returned unchanged.
 */
function applyDoubleDashBoundary(routed: RoutedArgv): RoutedArgv {
  if (routed.kind !== "dispatch") return routed;
  const { argv } = routed;
  const head = argv[0];
  if (head === undefined || head === "scm" || META_HEADS.has(head)) return routed;
  const boundary = SUBCOMMAND_HANDLERS.has(head) && isWordToken(argv[1]) ? 2 : 1;
  if (argv[boundary] !== "--") return routed;
  return {
    ...routed,
    argv: [...argv.slice(0, boundary), ...dropLeadingDoubleDash(argv.slice(boundary))],
  };
}

/**
 * Transform user-facing argv (`directive <ns> <verb>` or top-level UX) into
 * flat dispatcher argv consumed by `dispatch()`.
 */
export function routeArgv(argv: readonly string[]): RoutedArgv {
  return applyDoubleDashBoundary(routeArgvTokens(argv));
}

function routeArgvTokens(argv: readonly string[]): RoutedArgv {
  if (argv.length === 0) {
    return { kind: "dispatch", argv: [] };
  }

  const [first, second, third, ...tail] = argv;
  if (first === undefined) {
    return { kind: "dispatch", argv: [] };
  }

  if (isMetaVerb(first) || first === "help") {
    return { kind: "dispatch", argv: [...argv] };
  }

  const topLevel = routeTopLevel(first, argv.slice(1));
  if (topLevel !== null) return topLevel;

  const colonRoute = tryColonNamespaceRoute(first, argv.slice(1));
  if (colonRoute !== null) return colonRoute;

  const scopeDashRoute = tryScopeDashRoute(first, argv.slice(1));
  if (scopeDashRoute !== null) return scopeDashRoute;

  if (argv.length === 1 && resolveCanonicalVerb(first) !== null) {
    return { kind: "dispatch", argv: [first] };
  }

  if (second !== undefined) {
    const nsRoute = routeNamespaceVerb(
      first,
      second,
      third !== undefined ? [third, ...tail] : tail,
    );
    if (nsRoute !== null) return nsRoute;
  }

  if (second !== undefined && third !== undefined) {
    const threeToken = routeThreeToken(first, second, third, tail);
    if (threeToken !== null) return threeToken;
  }

  return { kind: "dispatch", argv: [...argv] };
}

/** Map `namespace:verb` task key to flat dispatcher argv (test seam). */
export function taskKeyToDispatchArgv(
  taskKey: string,
  rest: readonly string[] = [],
): string[] | null {
  const colon = taskKey.indexOf(":");
  if (colon <= 0) return null;
  const ns = taskKey.slice(0, colon);
  const verb = taskKey.slice(colon + 1);
  const routed = routeNamespaceVerb(ns, verb, [...rest]);
  return routed?.kind === "dispatch" ? routed.argv : null;
}
