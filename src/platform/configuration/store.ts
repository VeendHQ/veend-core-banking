/**
 * Global configuration (05-modules/platform-core.md FR-PLT-09; Fineract `c_configuration`, the subset
 * this service uses): named settings in the tenant's core schema, seeded by migrations (tenant 0013).
 */

import type { TxHandle } from '../tx/index.js';

export interface Configuration {
  id: number;
  name: string;
  enabled: boolean;
  value?: number;
  dateValue?: string;
  stringValue?: string;
  trapDoor: boolean;
  description: string;
}

/** The settings this service reads, by name. */
export const CONFIGURATION = Object.freeze({
  /** BR-LN-04: disbursements dated further back than this wait for a checker. */
  MAX_BACKDATE_DAYS: 'max-backdate-days',
  REVERSAL_WINDOW_DAYS: 'reversal-window-days',
  /** writeoff-provisioning BR-WO-02: a repayment on a written-off loan is booked as a recovery. On/off only. */
  ROUTE_REPAYMENTS_TO_RECOVERY: 'route-repayments-to-recovery',
  /** charges BR-CHG-05 (Fineract): days past due before an instalment draws its overdue penalty. */
  PENALTY_WAIT_PERIOD: 'penalty-wait-period',
  /** Fineract: days after the due date an overdue penalty is dated. */
  GRACE_ON_PENALTY_POSTING: 'grace-on-penalty-posting',
  /** Fineract: apply overdue penalties missed on earlier dates. On/off only. */
  BACKDATE_PENALTIES_ENABLED: 'backdate-penalties-enabled'
});

interface Row {
  id: number;
  name: string;
  enabled: boolean;
  value: string | null;
  date_value: string | null;
  string_value: string | null;
  trap_door: boolean;
  description: string;
}

const COLUMNS = "id, name, enabled, value::text AS value, to_char(date_value, 'YYYY-MM-DD') AS date_value, string_value, trap_door, description";

function configuration(r: Row): Configuration {
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled,
    ...(r.value !== null ? { value: Number(r.value) } : {}),
    ...(r.date_value !== null ? { dateValue: r.date_value } : {}),
    ...(r.string_value !== null ? { stringValue: r.string_value } : {}),
    trapDoor: r.trap_door,
    description: r.description
  };
}

export async function listConfigurations(tx: TxHandle): Promise<Configuration[]> {
  return (await tx.query<Row>(`SELECT ${COLUMNS} FROM configuration ORDER BY id`)).map(configuration);
}

export async function findConfiguration(tx: TxHandle, by: { id: number } | { name: string }, options: { lock?: boolean } = {}): Promise<Configuration | undefined> {
  const [where, bind] = 'id' in by ? ['id = $1', by.id] : ['name = $1', by.name];
  const [row] = await tx.query<Row>(`SELECT ${COLUMNS} FROM configuration WHERE ${where}${options.lock ? ' FOR UPDATE' : ''}`, [bind]);
  return row ? configuration(row) : undefined;
}

/** The setting's number when it is enabled; undefined when it is disabled or has no value. */
export async function enabledValue(tx: TxHandle, name: string): Promise<number | undefined> {
  const c = await findConfiguration(tx, { name });
  return c?.enabled ? c.value : undefined;
}
