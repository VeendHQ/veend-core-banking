/**
 * `/makercheckers`: the checker inbox (Fineract [V] `MakercheckersApiResource`; platform-core §6,
 * FR-PLT-06, BR-PLT-03, BR-PLT-04).
 *
 *   GET    /makercheckers                     held commands the caller may check, oldest first
 *          ?actionName=&entityName=&makerId=&makerDateTimeFrom=&makerDateTimeTo=
 *   GET    /makercheckers/searchtemplate      the action and entity names that can be held
 *   POST   /makercheckers/{auditId}?command=approve   runs the held command; its CommandProcessingResult
 *   DELETE /makercheckers/{auditId}?command=reject    rejects it: { auditId }
 *   DELETE /makercheckers/{auditId}                   withdraws it (its maker, or a checker): { auditId }
 *
 * `POST ?command=reject` is accepted too (platform-core §6 lists it). The caller's checker permissions
 * (`<PERMISSION>_CHECKER`, CHECKER_SUPER_USER, ALL_FUNCTIONS) decide what it sees and may decide, so the
 * routes need only a signed-in tenant caller. `makerDateTimeFrom`/`To` are `yyyy-MM-dd[ HH:mm:ss]` in
 * the tenant's timezone, or ISO-8601 with an offset.
 *
 * `commandAsJson` has secrets (password hashes) redacted. `appUsers` in the template lists the tenant's
 * users (id and username).
 *
 * Not yet: Fineract's office, group, client, loan and savings filters and `resourceId` (they arrive with
 * those modules; until then they are ignored).
 * [A version] Fineract's date-time format for `madeOnDate` and its codes for an unknown command are
 * not verified against the pinned version (D12).
 */

import type { Request } from 'express';
import { commandBus, type CommandBus } from '../../platform/commands/bus.js';
import { canonicalJson } from '../../platform/commands/canonical.js';
import { MakerCheckerEntryNotFoundError } from '../../platform/commands/errors.js';
import { instantIn } from '../../platform/business-date/dates.js';
import { deleteRequest, listCheckable, rejectRequest, type InboxEntry, type InboxFilter } from '../../platform/maker-checker/store.js';
import type { Principal } from '../../platform/iam/principal.js';
import { redactSecrets } from '../../platform/iam/passwords.js';
import { withTenantTx } from '../../platform/tx/index.js';
import type { RouteSpec } from './access.js';
import { sendCommandOutcome } from './commands.js';
import { parameterErrorWithValue, unAuthenticated, validationErrors, type ApiParameterError } from './errors.js';
import { userLookups } from './users.js';

export interface AuditData {
  id: number;
  actionName: string;
  entityName: string;
  maker: string;
  madeOnDate: string;
  processingResult: string;
  commandAsJson: string;
  /** [Extension] when the entry expires if nobody checks it (BR-PLT-04). */
  expiresOnDate: string;
}

export function auditData(entry: InboxEntry): AuditData {
  return {
    id: entry.commandId,
    actionName: entry.actionName,
    entityName: entry.entityName,
    maker: entry.makerId,
    madeOnDate: entry.submittedAt.toISOString(),
    processingResult: 'Awaiting Approval',
    commandAsJson: canonicalJson(redactSecrets(entry.input)),
    expiresOnDate: entry.expiresAt.toISOString()
  };
}

function caller(req: Request): Principal & { tenantKey: string } {
  const principal = req.principal;
  if (!principal?.tenantKey) throw unAuthenticated();
  return principal as Principal & { tenantKey: string };
}

function auditIdOf(req: Request): number {
  const raw = req.params.auditId;
  if (!/^[1-9]\d{0,15}$/.test(raw)) throw new MakerCheckerEntryNotFoundError(raw);
  return Number(raw);
}

function badCommand(command: unknown, expected: string[]): never {
  throw validationErrors([
    parameterErrorWithValue(
      'validation.msg.makerchecker.command.is.not.one.of.expected.enumerations',
      `The parameter \`command\` must be one of [ ${expected.join(', ')} ] .`,
      'command',
      typeof command === 'string' ? command : null,
      expected
    )
  ]);
}

function inboxFilter(req: Request): InboxFilter {
  const text = (name: string): string | undefined => {
    const v = req.query[name];
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
  };
  const timeZone = req.tenant?.timezone ?? 'UTC';
  const errors: ApiParameterError[] = [];
  const when = (name: string): Date | undefined => {
    const raw = text(name);
    if (raw === undefined) return undefined;
    const at = instantIn(timeZone, raw);
    if (!at) {
      errors.push(
        parameterErrorWithValue(
          `validation.msg.makerchecker.${name}.invalid.date.time`,
          `The parameter \`${name}\` must be a date and time as yyyy-MM-dd HH:mm:ss.`,
          name,
          raw
        )
      );
    }
    return at;
  };
  const filter: InboxFilter = {
    actionName: text('actionName')?.toUpperCase(),
    entityName: text('entityName')?.toUpperCase(),
    makerId: text('makerId'),
    from: when('makerDateTimeFrom'),
    to: when('makerDateTimeTo')
  };
  if (errors.length) throw validationErrors(errors);
  return filter;
}

export interface MakerCheckerRouteOptions {
  /** For tests: another bus (its registry runs approved commands) and clock. */
  bus?: CommandBus;
  now?: () => Date;
}

export function makerCheckerRoutes(options: MakerCheckerRouteOptions = {}): RouteSpec[] {
  const bus = options.bus ?? commandBus;
  const now = options.now ?? (() => new Date());
  return [
    {
      method: 'get',
      path: '/',
      access: 'authenticated',
      handler: async (req, res) => {
        const principal = caller(req);
        const filter = inboxFilter(req);
        const entries = await withTenantTx(principal.tenantKey, (tx) => listCheckable(tx, principal, now(), filter));
        res.json(entries.map(auditData));
      }
    },
    {
      method: 'get',
      path: '/searchtemplate',
      access: 'authenticated',
      handler: async (req, res) => {
        const principal = caller(req);
        const appUsers = await userLookups(principal.tenantKey);
        const rows = await withTenantTx(principal.tenantKey, (tx) =>
          tx.query<{ kind: 'action' | 'entity'; name: string }>(
            `SELECT DISTINCT 'action' AS kind, action AS name FROM permission WHERE can_maker_checker AND action IS NOT NULL
             UNION
             SELECT DISTINCT 'entity', entity FROM permission WHERE can_maker_checker AND entity IS NOT NULL
             ORDER BY 1, 2`
          )
        );
        res.json({
          appUsers,
          actionNames: rows.filter((r) => r.kind === 'action').map((r) => r.name),
          entityNames: rows.filter((r) => r.kind === 'entity').map((r) => r.name)
        });
      }
    },
    {
      method: 'post',
      path: '/:auditId',
      access: 'authenticated',
      handler: async (req, res) => {
        const principal = caller(req);
        const auditId = auditIdOf(req);
        const command = req.query.command;
        if (command === 'approve') {
          sendCommandOutcome(res, await bus.approve(auditId, principal));
        } else if (command === 'reject') {
          res.json({ auditId: await rejectRequest(principal.tenantKey, auditId, principal, now()) });
        } else {
          badCommand(command, ['approve', 'reject']);
        }
      }
    },
    {
      method: 'delete',
      path: '/:auditId',
      access: 'authenticated',
      handler: async (req, res) => {
        const principal = caller(req);
        const auditId = auditIdOf(req);
        const command = req.query.command;
        if (command === 'reject') {
          res.json({ auditId: await rejectRequest(principal.tenantKey, auditId, principal, now()) });
        } else if (command === undefined) {
          res.json({ auditId: await deleteRequest(principal.tenantKey, auditId, principal, now()) });
        } else {
          badCommand(command, ['reject']);
        }
      }
    }
  ];
}

export const MAKERCHECKER_ROUTES: readonly RouteSpec[] = makerCheckerRoutes();
