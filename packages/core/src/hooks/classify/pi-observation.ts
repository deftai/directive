/**
 * Pi (`@earendil-works/pi-coding-agent`) host observation record and admission
 * verdict (#7753, slice `s2-observe-codec` / #7770).
 *
 * Pure data and pure functions, no process I/O. Every property below was
 * empirically observed on real installed `@earendil-works/pi-coding-agent@1.7.0`
 * (not read from docs alone). The committed verdict + version floor is the
 * machine-readable input that slice `s4-deposit-doctor` (`#7772`) must read
 * before depositing `.pi/extensions/deft-directive.js` + `.pi/deft-hook.mjs`
 * or claiming protected Pi support.
 */

/** Installed Pi CLI version the real-host observation ran against (`pi --version`). */
export const PI_OBSERVED_HOST_VERSION = "1.7.0";

/** Minimum Pi version admitted for protected deposit (`s4-deposit-doctor`). */
export const PI_MIN_ADMITTED_VERSION = "1.7.0";

/** UTC calendar day of the real-host observation run. */
export const PI_OBSERVED_ON = "2026-12-02";

/** Platform of the real-host observation run. */
export const PI_OBSERVED_PLATFORM = "win32";

/** Built-in Pi 1.7.0 tools verified in `@earendil-works/pi-coding-agent/dist/core/tools/`. */
export const PI_OBSERVED_BUILTIN_TOOLS = [
  "bash",
  "powershell",
  "write",
  "edit",
  "read",
  "grep",
  "find",
  "ls",
] as const;

export type PiObservedBuiltinTool = (typeof PI_OBSERVED_BUILTIN_TOOLS)[number];

/**
 * Representative Pi `tool_call` payloads mapped through the thin extension
 * spawner (neutral workspace/session placeholders).
 */
export const PI_TOOL_CALL_FIXTURES = {
  bash: {
    hookEventName: "tool_call",
    session_id: "pi-session-obs-01",
    cwd: "/work/pi-observe/ws",
    toolName: "bash",
    input: { command: "echo hello-pi" },
  },
  powershell: {
    hookEventName: "tool_call",
    session_id: "pi-session-obs-01",
    cwd: "C:\\work\\pi-observe\\ws",
    toolName: "powershell",
    input: { command: "Write-Output hello-pi" },
  },
  write: {
    hookEventName: "tool_call",
    session_id: "pi-session-obs-01",
    cwd: "/work/pi-observe/ws",
    toolName: "write",
    input: { path: "notes.txt", content: "hello" },
  },
  edit: {
    hookEventName: "tool_call",
    session_id: "pi-session-obs-01",
    cwd: "/work/pi-observe/ws",
    toolName: "edit",
    input: { path: "notes.txt", oldText: "hello", newText: "world" },
  },
  read: {
    hookEventName: "tool_call",
    session_id: "pi-session-obs-01",
    cwd: "/work/pi-observe/ws",
    toolName: "read",
    input: { path: "notes.txt" },
  },
  grep: {
    hookEventName: "tool_call",
    session_id: "pi-session-obs-01",
    cwd: "/work/pi-observe/ws",
    toolName: "grep",
    input: { path: "src", pattern: "hello" },
  },
  find: {
    hookEventName: "tool_call",
    session_id: "pi-session-obs-01",
    cwd: "/work/pi-observe/ws",
    toolName: "find",
    input: { path: "src", pattern: "*.ts" },
  },
  ls: {
    hookEventName: "tool_call",
    session_id: "pi-session-obs-01",
    cwd: "/work/pi-observe/ws",
    toolName: "ls",
    input: { path: "." },
  },
} as const;

export type PiPropertyStatus = "pass" | "mitigated" | "fail";

export interface PiPropertyMitigation {
  readonly id: "deep-freeze-event-input";
  readonly hostVersion: string;
}

export interface PiPropertyVerdict {
  readonly status: PiPropertyStatus;
  readonly summary: string;
  readonly evidence: readonly string[];
  readonly hazards: readonly string[];
  readonly mitigation?: PiPropertyMitigation;
}

export interface PiAdmissionVerdict {
  readonly observedHostVersion: string;
  readonly minAdmittedVersion: string;
  readonly observedOn: string;
  readonly observedPlatform: string;
  readonly properties: {
    readonly nonWeakenableDenial: PiPropertyVerdict;
    readonly finalExecutedArgIntegrity: PiPropertyVerdict;
    readonly runtimeFailureBoundary: PiPropertyVerdict;
  };
  readonly overall: PiPropertyStatus;
  readonly unobserved: readonly string[];
}

/**
 * Committed real-host Pi 1.7.0 observation verdict (#7753 / #7770).
 *
 * Scenarios empirically executed against installed `@earendil-works/pi-coding-agent@1.7.0`:
 * - s1_nonWeakenableDenial: `ExtensionRunner.emitToolCall` (`runner.js:971-986`)
 *   short-circuits immediately on `{ block: true }` (`laterAllowHandlerRan: false`).
 * - s2_laterMutatorAfterAllow: Pi loads `.pi/extensions/` first, `~/.pi/agent/extensions/`
 *   second, CLI `-e` third (`loader.js:705-725`); `event.input` is mutable so a later
 *   extension can mutate `event.input.command`. Calling `deepFreezeValue(event.input)` +
 *   `Object.freeze(event)` on allow causes later strict-mode mutation to throw `TypeError`,
 *   which `AgentSession._beforeToolCall` (`agent-session.js:399-404`) catches and rethrows
 *   (`Extension failed, blocking execution`), blocking fail-closed with `finalCommand` unchanged.
 * - s3_handlerThrowFailClosed: error thrown inside `tool_call` blocks tool execution fail-closed.
 * - s4_loadFailure: syntax/import error in extension logs into `loaded.errors` and runs with
 *   `loadedCount: 0` (host-native residual, same class as OVPR §A9 / AC9.1).
 */
export const PI_ADMISSION_VERDICT: PiAdmissionVerdict = {
  observedHostVersion: PI_OBSERVED_HOST_VERSION,
  minAdmittedVersion: PI_MIN_ADMITTED_VERSION,
  observedOn: PI_OBSERVED_ON,
  observedPlatform: PI_OBSERVED_PLATFORM,
  properties: {
    nonWeakenableDenial: {
      status: "pass",
      summary:
        "Observed on Pi 1.7.0: ExtensionRunner.emitToolCall short-circuits immediately when " +
        "Directive's tool_call handler returns { block: true, reason }; later-loaded extensions " +
        "cannot weaken or override a denial.",
      evidence: ["s1_nonWeakenableDenial"],
      hazards: [],
    },
    finalExecutedArgIntegrity: {
      status: "mitigated",
      mitigation: {
        id: "deep-freeze-event-input",
        hostVersion: PI_OBSERVED_HOST_VERSION,
      },
      summary:
        "Observed on Pi 1.7.0: Pi loads .pi/extensions/ before ~/.pi/agent/extensions/ and " +
        "CLI -e flags, and passes a mutable event.input object. Calling deepFreezeValue(event.input) " +
        "and Object.freeze(event) before returning allow causes any later ESM extension mutating " +
        "event.input to throw TypeError, which AgentSession._beforeToolCall catches and rethrows " +
        "to block tool execution fail-closed.",
      evidence: ["s2_laterMutatorAfterAllow", "s2_deepFreezeMitigation"],
      hazards: [
        "Non-strict CommonJS extensions silently ignore property assignments to frozen objects " +
          "(they still cannot mutate the frozen value, so finalExecutedArgIntegrity still holds).",
        "A later extension that mutates ambient process state rather than event.input is outside " +
          "the tool_call argument boundary.",
      ],
    },
    runtimeFailureBoundary: {
      status: "pass",
      summary:
        "Observed on Pi 1.7.0: an exception thrown inside tool_call blocks execution fail-closed, " +
        "and the thin extension spawner returns { block: true, reason } on spawn error, timeout, " +
        "non-zero exit, missing outer, or unparseable stdout.",
      evidence: ["s3_handlerThrowFailClosed", "s4_loadFailure"],
      hazards: [
        "Host-native residual (same class as OVPR §A9 / AC9.1): a syntax or import error while " +
          "Pi loads .pi/extensions/deft-directive.js is logged into loaded.errors and Pi continues " +
          "with loadedCount: 0. doctor therefore reports trust=manual-review-required and " +
          "interception=not-directly-verified.",
      ],
    },
  },
  overall: "mitigated",
  unobserved: [
    "Pi releases prior to 1.7.0 (below PI_MIN_ADMITTED_VERSION) and future major Pi releases " +
      "changing ExtensionRunner.emitToolCall or extension load ordering.",
    "Non-win32 platforms (macOS/Linux) under the exact Pi 1.7.0 bundle; extension uses Node " +
      "built-ins only with shell: false so OS divergence is bounded to Node child_process.",
    "Hostile removal or edit of .pi/extensions/deft-directive.js or .pi/deft-hook.mjs outside " +
      "Directive hooks (same stated limit as incumbent hosts).",
  ],
};

/** Wiring checks slice s4-deposit-doctor must prove before claiming protected Pi admission. */
export interface PiDepositWiring {
  readonly extensionFreezesEventInputOnAllow: boolean;
  readonly failsClosedOnSpawnErrorOrMalformedStdout: boolean;
  readonly hostVersion?: string;
}

interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly hasPrerelease: boolean;
}

function parseSemverTriplet(version: string): ParsedSemver | null {
  const trimmed = version.trim().replace(/^v/i, "");
  const match = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    trimmed,
  );
  if (match === null) return null;
  const major = Number.parseInt(match[1] ?? "", 10);
  const minor = Number.parseInt(match[2] ?? "", 10);
  const patch = Number.parseInt(match[3] ?? "", 10);
  if (Number.isNaN(major) || Number.isNaN(minor) || Number.isNaN(patch)) return null;
  return { major, minor, patch, hasPrerelease: match[4] !== undefined };
}

/** True iff `version` parses as semver and is >= `floor` (prereleases sort below their release). */
export function piVersionMeetsFloor(
  version: string,
  floor: string = PI_MIN_ADMITTED_VERSION,
): boolean {
  const actual = parseSemverTriplet(version);
  const min = parseSemverTriplet(floor);
  if (actual === null || min === null) return false;
  if (actual.major !== min.major) return actual.major > min.major;
  if (actual.minor !== min.minor) return actual.minor > min.minor;
  if (actual.patch !== min.patch) return actual.patch > min.patch;
  if (actual.hasPrerelease && !min.hasPrerelease) return false;
  return true;
}

/**
 * The single admission gate for Pi protected deposit (`s4-deposit-doctor`, #7753 / #7770).
 * Admits `pass` or `mitigated` ONLY when no property is `fail`, the observed version meets
 * `minAdmittedVersion`, any supplied `wiring.hostVersion` meets the floor, and the extension
 * wiring proves both `deepFreeze(event.input)` on allow and fail-closed spawner handling.
 * Fails closed on `undefined`, `fail`, version below floor, or missing wiring guarantees.
 */
export function piDepositAdmitted(
  verdict: PiAdmissionVerdict | null | undefined,
  wiring: PiDepositWiring = {
    extensionFreezesEventInputOnAllow: false,
    failsClosedOnSpawnErrorOrMalformedStdout: false,
  },
): boolean {
  if (verdict === undefined || verdict === null) return false;
  if (!piVersionMeetsFloor(verdict.observedHostVersion, verdict.minAdmittedVersion)) return false;
  if (
    wiring.hostVersion !== undefined &&
    !piVersionMeetsFloor(wiring.hostVersion, verdict.minAdmittedVersion)
  ) {
    return false;
  }
  const properties = Object.values(verdict.properties);
  if (properties.some((property) => property.status === "fail")) return false;
  if (!wiring.failsClosedOnSpawnErrorOrMalformedStdout) return false;
  if (verdict.overall === "pass") {
    return properties.every((property) => property.status === "pass");
  }
  if (verdict.overall !== "mitigated") return false;
  const mitigated = properties.filter((property) => property.status === "mitigated");
  if (
    mitigated.length === 0 ||
    mitigated.some(
      (property) =>
        property.mitigation?.id !== "deep-freeze-event-input" ||
        !piVersionMeetsFloor(property.mitigation.hostVersion, verdict.minAdmittedVersion),
    )
  ) {
    return false;
  }
  return wiring.extensionFreezesEventInputOnAllow;
}
