/** Helpers the client command files share. */

import type { CommandContext } from '../../platform/commands/define.js';
import type { TxHandle } from '../../platform/tx/index.js';
import { clientNotFound, getClient, type Client } from './model.js';

/** What audit and events may record about a client: no BVN or NIN, only whether one is held. */
export function auditView(c: Client): Omit<Client, 'attributes' | 'version'> {
  const view: Partial<Client> = { ...c };
  delete view.attributes;
  delete view.version;
  return view as Omit<Client, 'attributes' | 'version'>;
}

export function clientEvent(
  ctx: CommandContext<unknown>,
  type: 'client.created' | 'client.updated' | 'client.closed',
  c: Client,
  data: Record<string, unknown>
): void {
  ctx.emit({
    type,
    aggregate: { type: 'client', id: c.id, ...(c.externalId ? { externalId: c.externalId } : {}) },
    data: { clientId: c.id, accountNo: c.accountNo, officeId: c.officeId, status: c.status, ...data }
  });
}

export function ids(c: Pick<Client, 'id' | 'officeId' | 'externalId'>) {
  return { officeId: c.officeId, clientId: c.id, resourceId: c.id, ...(c.externalId ? { resourceExternalId: c.externalId } : {}) };
}

export async function lockClient(tx: TxHandle, clientId: number): Promise<Client> {
  if ((await tx.lockForUpdate('client', [clientId])).length === 0) throw clientNotFound(clientId);
  return getClient(tx, clientId);
}
