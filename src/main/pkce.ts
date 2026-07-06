/** RFC 7636 PKCE（S256）。verifier 只驻留 main 内存。 */
import { createHash, randomBytes } from "node:crypto";

export function genVerifier(): string {
  return randomBytes(32).toString("base64url"); // 43 字符
}

export function challengeOf(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function genState(): string {
  return randomBytes(16).toString("base64url");
}
