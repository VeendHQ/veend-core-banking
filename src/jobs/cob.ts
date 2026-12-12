/**
 * Close of business in a process (P4, cob-jobs §4): loads the COB targets and steps of the capabilities
 * the deployment profile enables, and wires the platform's runner into the process.
 *
 * - `installCob()` in every process that executes commands (api, channel-api, clock): commands on a COB
 *   target first close it for the latest COB date (inline COB, FR-COB-05).
 * - `cobScheduler()` in the clock process: its leader kicks each tenant's catch-up after every tick.
 *
 * Lives in src/jobs because it reaches across layers: the platform runner must not import the kernel or
 * the capabilities whose steps it runs (ADR-011, downward-only).
 */

import { activeProfile, capabilityEnabled, type DeploymentProfile } from '../config/profiles.js';
import { CobRunner, CobScheduler, installInlineCob } from '../platform/cob/index.js';

/** Register the kernel's tenant steps and each enabled capability's targets and steps. */
export async function loadCobRegistrations(profile: DeploymentProfile = activeProfile()): Promise<void> {
  await import('../kernel/accounting/contract.js');
  if (capabilityEnabled('lending', profile)) await import('../capabilities/lending/contract.js');
  if (capabilityEnabled('risk', profile)) await import('../capabilities/risk/contract.js');
}

export async function installCob(profile: DeploymentProfile = activeProfile()): Promise<void> {
  await loadCobRegistrations(profile);
  installInlineCob();
}

export async function cobScheduler(profile: DeploymentProfile = activeProfile()): Promise<CobScheduler> {
  await installCob(profile);
  const concurrency = Number(process.env.COB_CONCURRENCY ?? 4);
  return new CobScheduler({ runner: new CobRunner({ concurrency: Number.isInteger(concurrency) && concurrency > 0 ? concurrency : 4 }) });
}
