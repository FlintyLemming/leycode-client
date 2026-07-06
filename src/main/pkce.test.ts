// @vitest-environment node
import { describe, expect, it } from "vitest";
import { challengeOf, genState, genVerifier } from "./pkce";

describe("pkce", () => {
  it("RFC 7636 附录 B 测试向量", () => {
    expect(challengeOf("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
  it("verifier 43 字符 base64url、state ≥ 8", () => {
    expect(genVerifier()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(genState().length).toBeGreaterThanOrEqual(8);
    expect(genVerifier()).not.toBe(genVerifier());
  });
});
