/**
 * Reading a client's BVN and NIN in clear (Clients §10): only callers holding READ_CLIENT_PII (or
 * ALL_FUNCTIONS) see them. ALL_FUNCTIONS_READ is not enough, so read-everything service clients and
 * auditors see whether a client has a BVN, never the number. Every disclosure is logged with who saw
 * which client's which fields, never the values.
 * [A] The access log is the application log today; a durable PII-access table comes with the audit
 * module (`/audits`, P1).
 */

import log from '../../services/logger/index.js';
import type { Principal } from '../../platform/iam/principal.js';
import { openPii } from '../../platform/pii/index.js';
import { kernelRead } from '../read.js';
import { readSealedIdentity } from './model.js';

export const READ_CLIENT_PII = 'READ_CLIENT_PII';

export function canReadPii(principal: Pick<Principal, 'permissions'>): boolean {
  return principal.permissions.includes(READ_CLIENT_PII) || principal.permissions.includes('ALL_FUNCTIONS');
}

export interface ClientIdentity {
  bvn?: string;
  nin?: string;
}

/** The client's BVN and NIN in clear, for a caller allowed to see them; undefined for anyone else. */
export async function readClientIdentity(principal: Principal & { tenantKey: string }, clientId: number): Promise<ClientIdentity | undefined> {
  if (!canReadPii(principal)) return undefined;
  const sealed = await kernelRead(principal.tenantKey, (tx) => readSealedIdentity(tx, clientId));
  if (!sealed || (!sealed.bvn && !sealed.nin)) return {};
  const identity: ClientIdentity = {
    ...(sealed.bvn ? { bvn: openPii(principal.tenantKey, 'bvn', sealed.bvn) } : {}),
    ...(sealed.nin ? { nin: openPii(principal.tenantKey, 'nin', sealed.nin) } : {})
  };
  log.info('client PII disclosed', {
    tenant: principal.tenantKey,
    actorType: principal.actorType,
    actorId: principal.actorId,
    clientId,
    fields: Object.keys(identity)
  });
  return identity;
}
