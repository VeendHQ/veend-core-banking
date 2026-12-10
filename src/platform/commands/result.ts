/**
 * Fineract's `CommandProcessingResult`: the body of every write response (ADR-012 §4; api-design §2).
 * The command bus builds it from a handler's result and stores it for idempotent replays, so it lives
 * here rather than in the API layer; src/api/fineract/serializers.ts re-exports it.
 */

/**
 * The fields of Fineract's `CommandProcessingResult` ([V] apache/fineract `develop`,
 * CommandProcessingResult.java). Ids are numbers except `transactionId`, which Fineract types as a string;
 * external ids are strings.
 */
export interface CommandProcessingResult {
  commandId?: number;
  officeId?: number;
  groupId?: number;
  clientId?: number;
  loanId?: number;
  savingsId?: number;
  resourceId?: number;
  subResourceId?: number;
  transactionId?: string;
  changes?: Record<string, unknown>;
  resourceIdentifier?: string;
  productId?: number;
  gsimId?: number;
  glimId?: number;
  rollbackTransaction?: boolean;
  resourceExternalId?: string;
  subResourceExternalId?: string;
  loanExternalId?: string;
  subResources?: Array<{ resourceId?: number; resourceExternalId?: string }>;
  /**
   * [Extension] true when a create found an existing active client with the same mobile number or BVN and
   * returned it instead of creating another (Clients BR-CLI-02).
   */
  deduplicated?: boolean;
}

export const COMMAND_RESULT_FIELDS: ReadonlyArray<keyof CommandProcessingResult> = [
  'commandId',
  'officeId',
  'groupId',
  'clientId',
  'loanId',
  'savingsId',
  'resourceId',
  'subResourceId',
  'transactionId',
  'changes',
  'resourceIdentifier',
  'productId',
  'gsimId',
  'glimId',
  'rollbackTransaction',
  'resourceExternalId',
  'subResourceExternalId',
  'loanExternalId',
  'subResources',
  'deduplicated'
];

/**
 * The write response: only the ids that apply are present ("with only the relevant ids set",
 * api-design §2). Unknown keys are dropped, null and undefined are left out, and `changes` is left out
 * when empty (Fineract's getter returns null for an empty map).
 */
export function commandProcessingResult(fields: CommandProcessingResult): CommandProcessingResult {
  const out: Record<string, unknown> = {};
  for (const key of COMMAND_RESULT_FIELDS) {
    const value = fields[key];
    if (value === null || value === undefined) continue;
    if (key === 'changes' && Object.keys(value as object).length === 0) continue;
    out[key] = value;
  }
  return out as CommandProcessingResult;
}
