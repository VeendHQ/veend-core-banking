/**
 * The Clients kernel area's published surface (ADR-011; boundaries/contracts-only): the party record
 * (05-modules/clients.md).
 *
 * - Importing this module registers the client commands with the command bus.
 * - `read*` functions are for code outside a command (API GET routes); each runs under the kernel role.
 * - `findClient` runs inside a command whose search path includes the kernel schema, for the loan
 *   modules (borrower checks, P2).
 */

import './register.js';
import { kernelRead } from '../read.js';
import { findClient, findClientByExternalId, listClients, searchClients, type Client, type ClientPage, type ClientQuery } from './model.js';

export { CLIENT_COMMANDS } from './commands.js';
export {
  CLIENT_ORDER_BY,
  CLIENT_STATUS,
  CLIENT_STATUS_FILTERS,
  clientNotFound,
  DEFAULT_PAGE_SIZE,
  findClient,
  LEGAL_FORM,
  MAX_PAGE_SIZE,
  type Client,
  type ClientOrderBy,
  type ClientPage,
  type ClientQuery,
  type ClientStatus,
  type ClientStatusFilter,
  type LegalForm
} from './model.js';
export { normaliseMobileNo } from './phone.js';
export { canReadPii, readClientIdentity, READ_CLIENT_PII, type ClientIdentity } from './pii-access.js';

export const readClient = (tenantKey: string, id: number): Promise<Client | undefined> => kernelRead(tenantKey, (tx) => findClient(tx, id));
export const readClientByExternalId = (tenantKey: string, externalId: string): Promise<Client | undefined> =>
  kernelRead(tenantKey, (tx) => findClientByExternalId(tx, externalId));
export const readClients = (tenantKey: string, query?: ClientQuery): Promise<ClientPage> => kernelRead(tenantKey, (tx) => listClients(tx, query));
export const readClientSearch = (tenantKey: string, text: string, options?: { exact?: boolean; mobileNo?: string }): Promise<Client[]> =>
  kernelRead(tenantKey, (tx) => searchClients(tx, text, options));
