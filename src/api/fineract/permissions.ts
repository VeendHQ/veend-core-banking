/**
 * `/permissions` (Fineract [V] `PermissionsApiResource`; platform-core §6, FR-PLT-06).
 *
 *   GET /permissions                        every permission except the *_CHECKER codes, `selected: true`
 *   GET /permissions?makerCheckerable=true  the maker-checkable ones; `selected` = maker-checker enabled,
 *                                           plus `makerCheckerThreshold` [Extension] when one is set
 *   PUT /permissions                        { permissions: { CODE: true|false }, makerCheckerThresholds? }
 *                                           → UPDATE_PERMISSION on the command bus
 *
 * Maker-checkable means not READ_*, not *_CHECKER and not a special code, as in Fineract.
 * [A version] Fineract's ordering and `selected` for the plain list are not verified (D12).
 */

import '../../platform/maker-checker/register.js';
import { withTenantTx } from '../../platform/tx/index.js';
import { Money } from '../../platform/money/index.js';
import type { RouteSpec } from './access.js';
import { commandRoute } from './commands.js';
import { unAuthenticated } from './errors.js';

export interface PermissionData {
  grouping: string;
  code: string;
  entityName?: string;
  actionName?: string;
  selected: boolean;
  /** [Extension] amounts up to this run without a checker. `amount` serialises as a JSON number at currency scale. */
  makerCheckerThreshold?: { amount: Money; currency: string };
}

interface Row {
  grouping: string;
  code: string;
  entity: string | null;
  action: string | null;
  selected: boolean;
  threshold_amount: string | null;
  threshold_currency: string | null;
}

function permissionData(row: Row): PermissionData {
  return {
    grouping: row.grouping,
    code: row.code,
    ...(row.entity ? { entityName: row.entity } : {}),
    ...(row.action ? { actionName: row.action } : {}),
    selected: row.selected,
    ...(row.threshold_amount && row.threshold_currency
      ? { makerCheckerThreshold: { amount: Money.fromDb(row.threshold_amount, row.threshold_currency), currency: row.threshold_currency } }
      : {})
  };
}

export const PERMISSION_ROUTES: readonly RouteSpec[] = [
  {
    method: 'get',
    path: '/',
    access: { permission: 'READ_PERMISSION' },
    handler: async (req, res) => {
      const tenantKey = req.principal?.tenantKey;
      if (!tenantKey) throw unAuthenticated();
      const makerCheckerable = String(req.query.makerCheckerable ?? '').toLowerCase() === 'true';
      const rows = await withTenantTx(tenantKey, (tx) =>
        tx.query<Row>(
          makerCheckerable
            ? `SELECT p."grouping", p.code, p.entity, p.action, coalesce(c.enabled, false) AS selected,
                      c.threshold_amount::text AS threshold_amount, c.threshold_currency
                 FROM permission p LEFT JOIN maker_checker_config c ON c.permission_code = p.code
                WHERE p.can_maker_checker
                ORDER BY p."grouping", coalesce(p.entity, ''), p.code`
            : `SELECT p."grouping", p.code, p.entity, p.action, true AS selected,
                      NULL::text AS threshold_amount, NULL::text AS threshold_currency
                 FROM permission p
                WHERE p.code NOT LIKE '%\\_CHECKER'
                ORDER BY p."grouping", coalesce(p.entity, ''), p.code`
        )
      );
      res.json(rows.map(permissionData));
    }
  },
  commandRoute({ method: 'put', path: '/', command: 'UPDATE_PERMISSION' })
];
