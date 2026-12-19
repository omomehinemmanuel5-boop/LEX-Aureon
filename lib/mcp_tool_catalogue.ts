import { createHash } from "node:crypto";

/**
 * Produces a deterministic, profile-scoped revision for the exact tool
 * catalogue returned to an MCP client. Pass the already-filtered tools array
 * so inaccessible tools cannot influence or leak into another profile's
 * catalogue revision.
 */
export function getMcpToolCatalogueVersion(
  profile: string,
  tools: readonly unknown[],
): string {
  const canonicalPayload = JSON.stringify({ profile, tools });
  return createHash("sha256").update(canonicalPayload, "utf8").digest("hex");
}
