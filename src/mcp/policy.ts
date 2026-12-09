/**
 * Which models MCP may see (ADR-008 G8; N11).
 *
 * The framework's own models are never exposed over MCP, neither as resources nor as tools:
 * - RequestLogs: the request log (audit trail), with IP addresses and redacted request bodies;
 * - Trash: copies of deleted records.
 * Write tools additionally need the model's `_mcpWritable` mark (see servers/models/tools.ts).
 */

export const PROTECTED_MODELS: ReadonlySet<string> = new Set(['RequestLogs', 'Trash']);

/** True when MCP may expose this model at all. */
export function isMcpVisible(modelName: string): boolean {
  return !PROTECTED_MODELS.has(modelName);
}
