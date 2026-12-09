/**
 * Deployment profiles (ADR-011 decision 6; modular strategy §3.7; S12).
 *
 * One codebase and one image; the profile (DEPLOYMENT_PROFILE) decides what a deployment serves:
 *
 * | Profile    | Who                       | Capabilities                          | Processes                                   |
 * |------------|---------------------------|---------------------------------------|---------------------------------------------|
 * | `lender`   | Veend lending tenants     | kernel, lending, risk, insight        | api, worker, clock                          |
 * | `treasury` | Giro (investor deposits)  | kernel, deposits, insight             | api, worker, clock                          |
 * | `bank`     | licensed MFB tenants      | all eight                             | + channel-api, report-worker                |
 *
 * - Fineract resources that belong to a capability are mounted only when the profile enables it
 *   (src/api/fineract/router.ts); platform resources (authentication, business date, tenants) always are.
 * - A process type the profile does not include refuses to start (src/main.ts).
 * - Every tenant still gets every capability schema and role (S11), whatever the profile: profiles
 *   change what is served, not the database layout, so a tenant can move to another profile.
 *
 * [A] The capability sets follow ADR-010's money-movement boundary: for lender and treasury tenants the
 * channels move money (no `payments`), and teller cash and the posting desk (`cash`, `finops`) are
 * bank-only. Revisit if a lender needs the posting desk.
 */

import config from './index.js';
import { CAPABILITIES, type Capability } from '../platform/tenancy/capabilities.js';

export const PROCESS_TYPES = ['api', 'worker', 'clock', 'channel-api', 'report-worker'] as const;
export type ProcessType = (typeof PROCESS_TYPES)[number];

export const PROFILE_NAMES = ['lender', 'treasury', 'bank'] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];

export interface DeploymentProfile {
  readonly name: ProfileName;
  readonly capabilities: readonly Capability[];
  readonly processes: readonly ProcessType[];
}

const CORE_PROCESSES: readonly ProcessType[] = ['api', 'worker', 'clock'];

export const PROFILES: Readonly<Record<ProfileName, DeploymentProfile>> = Object.freeze({
  lender: { name: 'lender', capabilities: ['kernel', 'lending', 'risk', 'insight'], processes: CORE_PROCESSES },
  treasury: { name: 'treasury', capabilities: ['kernel', 'deposits', 'insight'], processes: CORE_PROCESSES },
  bank: { name: 'bank', capabilities: CAPABILITIES, processes: PROCESS_TYPES }
});

export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileError';
  }
}

export function isProcessType(value: unknown): value is ProcessType {
  return typeof value === 'string' && (PROCESS_TYPES as readonly string[]).includes(value);
}

export function profileNamed(name: string): DeploymentProfile {
  const profile = (PROFILES as Record<string, DeploymentProfile | undefined>)[name];
  if (!profile) throw new ProfileError(`Unknown deployment profile "${name}": expected one of ${PROFILE_NAMES.join(', ')}`);
  return profile;
}

/** The profile this deployment runs (DEPLOYMENT_PROFILE, default `lender`). */
export function activeProfile(): DeploymentProfile {
  return profileNamed(config.profile);
}

export function capabilityEnabled(capability: Capability, profile: DeploymentProfile = activeProfile()): boolean {
  return profile.capabilities.includes(capability);
}

/** Throws unless `process` is a known process type that `profile` runs. */
export function assertProcessAllowed(process: string, profile: DeploymentProfile = activeProfile()): ProcessType {
  if (!isProcessType(process)) {
    throw new ProfileError(`Unknown process type "${process}": expected one of ${PROCESS_TYPES.join(', ')}`);
  }
  if (!profile.processes.includes(process)) {
    throw new ProfileError(
      `The ${profile.name} profile does not run ${process} (it runs ${profile.processes.join(', ')}). ` +
        'Set DEPLOYMENT_PROFILE=bank for channel-api and report-worker'
    );
  }
  return process;
}
