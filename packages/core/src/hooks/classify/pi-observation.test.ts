import { describe, expect, it } from "vitest";
import {
  PI_ADMISSION_VERDICT,
  PI_MIN_ADMITTED_VERSION,
  PI_OBSERVED_BUILTIN_TOOLS,
  PI_OBSERVED_HOST_VERSION,
  PI_TOOL_CALL_FIXTURES,
  type PiAdmissionVerdict,
  piDepositAdmitted,
  piVersionMeetsFloor,
} from "./pi-observation.js";

describe("Pi real-host observation record and admission gate (#7753 / #7770 s2)", () => {
  it("records real Pi 1.7.0 built-in tools and fixtures", () => {
    expect(PI_OBSERVED_HOST_VERSION).toBe("1.7.0");
    expect(PI_MIN_ADMITTED_VERSION).toBe("1.7.0");
    expect([...PI_OBSERVED_BUILTIN_TOOLS]).toEqual([
      "bash",
      "powershell",
      "write",
      "edit",
      "read",
      "grep",
      "find",
      "ls",
    ]);
    for (const tool of PI_OBSERVED_BUILTIN_TOOLS) {
      expect(PI_TOOL_CALL_FIXTURES[tool].toolName).toBe(tool);
    }
  });

  it("enforces the Pi semver version floor", () => {
    expect(piVersionMeetsFloor("1.7.0")).toBe(true);
    expect(piVersionMeetsFloor("v1.7.1")).toBe(true);
    expect(piVersionMeetsFloor("1.8.0")).toBe(true);
    expect(piVersionMeetsFloor("2.0.0")).toBe(true);
    expect(piVersionMeetsFloor("1.7.0-beta.1")).toBe(false);
    expect(piVersionMeetsFloor("1.7.0-rc.1")).toBe(false);
    expect(piVersionMeetsFloor("1.6.9")).toBe(false);
    expect(piVersionMeetsFloor("0.9.9")).toBe(false);
    expect(piVersionMeetsFloor("not-a-version")).toBe(false);
  });

  it("admits the committed Pi 1.7.0 verdict when extension wiring satisfies mitigation and fail-closed bounds", () => {
    expect(
      piDepositAdmitted(PI_ADMISSION_VERDICT, {
        extensionFreezesEventInputOnAllow: true,
        failsClosedOnSpawnErrorOrMalformedStdout: true,
        hostVersion: "1.7.0",
      }),
    ).toBe(true);
  });

  it("fails closed when verdict is absent, wiring is omitted, has a failing property, lacks deep-freeze wiring, or is below version floor", () => {
    expect(piDepositAdmitted(undefined)).toBe(false);
    expect(piDepositAdmitted(PI_ADMISSION_VERDICT)).toBe(false);
    expect(
      piDepositAdmitted(PI_ADMISSION_VERDICT, {
        extensionFreezesEventInputOnAllow: false,
        failsClosedOnSpawnErrorOrMalformedStdout: true,
      }),
    ).toBe(false);
    expect(
      piDepositAdmitted(PI_ADMISSION_VERDICT, {
        extensionFreezesEventInputOnAllow: true,
        failsClosedOnSpawnErrorOrMalformedStdout: false,
      }),
    ).toBe(false);
    expect(
      piDepositAdmitted(PI_ADMISSION_VERDICT, {
        extensionFreezesEventInputOnAllow: true,
        failsClosedOnSpawnErrorOrMalformedStdout: true,
        hostVersion: "1.6.9",
      }),
    ).toBe(false);

    const failedVerdict: PiAdmissionVerdict = {
      ...PI_ADMISSION_VERDICT,
      overall: "fail",
      properties: {
        ...PI_ADMISSION_VERDICT.properties,
        nonWeakenableDenial: {
          ...PI_ADMISSION_VERDICT.properties.nonWeakenableDenial,
          status: "fail",
        },
      },
    };
    expect(piDepositAdmitted(failedVerdict)).toBe(false);
  });
});
