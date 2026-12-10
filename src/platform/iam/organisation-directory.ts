/**
 * How the user commands reach offices and staff (P1 `/users`).
 *
 * A Fineract user belongs to an office and may be linked to a staff member. Both live in the kernel's
 * schema (05-modules/organisation.md), which the platform may not import (boundaries/downward-only) and
 * the tenant role cannot read. So the kernel registers this directory when it loads
 * (src/kernel/organisation/register.ts), and the user commands call it under the kernel's role
 * (`withCapability('kernel', ...)`).
 */

import { withCapability, type TxHandle } from '../tx/index.js';

export interface DirectoryOffice {
  id: number;
  name: string;
}

export interface DirectoryStaff {
  id: number;
  officeId: number;
  displayName: string;
}

export interface OrganisationDirectory {
  office(tx: TxHandle, id: number): Promise<DirectoryOffice | undefined>;
  staff(tx: TxHandle, id: number): Promise<DirectoryStaff | undefined>;
}

let directory: OrganisationDirectory | undefined;

export function registerOrganisationDirectory(value: OrganisationDirectory): void {
  directory = value;
}

function current(): OrganisationDirectory {
  if (!directory) throw new Error('No organisation directory is registered: load the kernel (src/kernel/organisation/contract.ts) first');
  return directory;
}

/** The office with this id, looked up under the kernel's role in the current tenant transaction. */
export function lookupOffice(id: number): Promise<DirectoryOffice | undefined> {
  return withCapability('kernel', (tx) => current().office(tx, id));
}

/** The staff member with this id, looked up under the kernel's role in the current tenant transaction. */
export function lookupStaff(id: number): Promise<DirectoryStaff | undefined> {
  return withCapability('kernel', (tx) => current().staff(tx, id));
}
