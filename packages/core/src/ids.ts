/** Cross-runtime id helper (Node >= 18 and all modern browsers expose this). */
export function newId(): string {
  return globalThis.crypto.randomUUID();
}
