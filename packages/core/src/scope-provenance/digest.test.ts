import { describe, expect, it } from "vitest";
import {
  buildApprovedScopeRecord,
  buildDelegatedApprovalStamp,
  computeFileScopeDigest,
  DELEGATED_STAMP_MAX_WINDOW_HOURS,
  evaluateFenceApprovalStamp,
  extractFileScope,
  extractPlanId,
  fenceAdmitsApprovalStamp,
  isHumanApprovalStamp,
  normalizeFileScope,
  scopeExpansion,
} from "./digest.js";

describe("scope-provenance digest (#3145)", () => {
  it("extracts plan id and file_scope", () => {
    const payload = {
      plan: {
        id: "demo",
        metadata: { swarm: { file_scope: ["a.ts", "b.ts"] } },
      },
    };
    expect(extractPlanId(payload)).toBe("demo");
    expect(extractFileScope(payload)).toEqual(["a.ts", "b.ts"]);
  });

  it("builds approved records with stable digests", () => {
    const payload = {
      plan: { id: "demo", metadata: { swarm: { file_scope: ["b.ts", "a.ts"] } } },
    };
    const rec = buildApprovedScopeRecord({
      xbriefRelPath: "xbrief/active/demo.xbrief.json",
      payload,
      humanApproval: { kind: "operator", actor: "scott", mintedAt: "2026-08-06T00:00:00Z" },
    });
    expect(rec.fileScopeDigest).toBe(computeFileScopeDigest(["a.ts", "b.ts"]));
    expect(rec.fileScope).toEqual(normalizeFileScope(["a.ts", "b.ts"]));
    expect(isHumanApprovalStamp(rec.humanApproval)).toBe(true);
    expect(rec.xbriefBodyDigest).toBeUndefined();
    expect(scopeExpansion(rec.fileScope, ["a.ts", "b.ts", "c.ts"])).toEqual(["c.ts"]);
  });

  it("does not write xbriefBodyDigest when raw text is provided (#3384 F4)", () => {
    const rec = buildApprovedScopeRecord({
      xbriefRelPath: "xbrief/active/demo.xbrief.json",
      payload: { plan: { id: "demo", metadata: { swarm: { file_scope: ["a.ts"] } } } },
      xbriefRawText: '{"plan":{"id":"demo"}}',
      humanApproval: { kind: "operator", actor: "scott", mintedAt: "2026-08-06T00:00:00Z" },
    });
    expect(rec.xbriefBodyDigest).toBeUndefined();
    expect("xbriefBodyDigest" in rec).toBe(false);
  });

  it("rejects agent stamps", () => {
    expect(
      isHumanApprovalStamp({ kind: "agent", actor: "agent:x", mintedAt: "2026-08-06T00:00:00Z" }),
    ).toBe(false);
  });

  it("evaluateFenceApprovalStamp admits human and valid <=72h delegated stamps and names every malformed delegated cause (#7480)", () => {
    expect(DELEGATED_STAMP_MAX_WINDOW_HOURS).toBe(72);
    const valid = buildDelegatedApprovalStamp({
      actor: "scott",
      delegationId: "del-1",
      mintedAt: "2026-12-01T00:00:00Z",
      expiresAt: "2026-12-04T00:00:00Z", // exact 72h boundary
    });
    expect(isHumanApprovalStamp(valid)).toBe(false);
    expect(evaluateFenceApprovalStamp(valid)).toEqual({ admitted: true, kind: "delegated" });
    expect(fenceAdmitsApprovalStamp(valid)).toBe(true);

    const cases: Array<[string, Record<string, unknown>, RegExp]> = [
      ["wrong mintedVia", { ...valid, mintedVia: "terminal" }, /wrong mintedVia/],
      ["missing delegationId", { ...valid, delegationId: "   " }, /missing delegationId/],
      ["blank actor", { ...valid, actor: "" }, /blank or agent actor/],
      ["agent actor", { ...valid, actor: "agent:worker" }, /blank or agent actor/],
      ["unparseable mintedAt", { ...valid, mintedAt: "not-a-date" }, /unparseable mintedAt/],
      ["unparseable expiresAt", { ...valid, expiresAt: "not-a-date" }, /unparseable expiresAt/],
      [
        "mintedAt not before expiresAt",
        { ...valid, mintedAt: "2026-12-02T00:00:00Z", expiresAt: "2026-12-02T00:00:00Z" },
        /mintedAt is not before expiresAt/,
      ],
      [
        "window over 72h",
        { ...valid, mintedAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-04T00:00:01Z" },
        /exceeds 72h max/,
      ],
    ];
    for (const [label, stamp, pattern] of cases) {
      const verdict = evaluateFenceApprovalStamp(
        stamp as Parameters<typeof evaluateFenceApprovalStamp>[0],
      );
      expect(verdict.admitted, label).toBe(false);
      if (!verdict.admitted) {
        expect(verdict.cause, label).toMatch(pattern);
        expect(verdict.cause, label).toMatch(/#6945/);
      }
      expect(
        fenceAdmitsApprovalStamp(stamp as Parameters<typeof fenceAdmitsApprovalStamp>[0]),
        label,
      ).toBe(false);
    }
  });
});
