/** Reading loan products and their versions (05-modules/loan-products.md §5, FR-LP-04). */

import { EntityNotFoundError } from '../../../platform/commands/errors.js';
import type { TxHandle } from '../../../platform/tx/index.js';
import { idOf } from '../shared.js';
import type { LoanProductTerms } from './terms.js';

export interface GlMapping {
  role: string;
  glAccountId: number;
  paymentTypeId?: number;
  chargeId?: number;
}

export interface LoanProduct {
  id: number;
  name: string;
  shortName: string;
  description?: string;
  externalId?: string;
  /** Hidden from customer-facing listings (on-lending products). */
  isSystem: boolean;
  /** The delinquency bucket its loans are classified by (FR-COB-07). */
  delinquencyBucketId?: number;
  /** `YYYY-MM-DD`. */
  startDate?: string;
  closeDate?: string;
  version: number;
  terms: LoanProductTerms;
  glMappings: GlMapping[];
}

export interface LoanProductVersion {
  productId: number;
  version: number;
  terms: LoanProductTerms;
  createdAt: Date;
  createdBy: string;
}

interface ProductRow {
  id: string;
  name: string;
  short_name: string;
  description: string | null;
  external_id: string | null;
  is_system: boolean;
  delinquency_bucket_id: string | null;
  start_date: string | null;
  close_date: string | null;
  current_version: number;
  terms: LoanProductTerms;
  mappings: Array<{ role: string; gl_account_id: number; payment_type_id: number | null; charge_id: number | null }>;
}

const SELECT = `
  SELECT p.id, p.name, p.short_name, p.description, p.external_id, p.is_system, p.delinquency_bucket_id,
         p.start_date::text AS start_date, p.close_date::text AS close_date, p.current_version, v.terms,
         COALESCE((SELECT json_agg(json_build_object('role', m.role, 'gl_account_id', m.gl_account_id,
                                                      'payment_type_id', m.payment_type_id, 'charge_id', m.charge_id)
                                   ORDER BY m.role, m.payment_type_id NULLS FIRST, m.charge_id NULLS FIRST)
                     FROM loan_product_gl_mapping m WHERE m.product_id = p.id), '[]') AS mappings
    FROM loan_product p
    JOIN loan_product_version v ON v.product_id = p.id AND v.version = p.current_version`;

function product(row: ProductRow): LoanProduct {
  return {
    id: idOf(row.id),
    name: row.name,
    shortName: row.short_name,
    ...(row.description ? { description: row.description } : {}),
    ...(row.external_id ? { externalId: row.external_id } : {}),
    isSystem: row.is_system,
    ...(row.delinquency_bucket_id !== null ? { delinquencyBucketId: Number(row.delinquency_bucket_id) } : {}),
    ...(row.start_date ? { startDate: row.start_date } : {}),
    ...(row.close_date ? { closeDate: row.close_date } : {}),
    version: Number(row.current_version),
    terms: row.terms,
    glMappings: row.mappings.map((m) => ({
      role: m.role,
      glAccountId: Number(m.gl_account_id),
      ...(m.payment_type_id !== null ? { paymentTypeId: Number(m.payment_type_id) } : {}),
      ...(m.charge_id !== null ? { chargeId: Number(m.charge_id) } : {})
    }))
  };
}

export async function listProducts(tx: TxHandle): Promise<LoanProduct[]> {
  return (await tx.query<ProductRow>(`${SELECT} ORDER BY p.id`)).map(product);
}

export async function findProduct(tx: TxHandle, id: number, options: { lock?: boolean } = {}): Promise<LoanProduct | undefined> {
  const [row] = await tx.query<ProductRow>(`${SELECT} WHERE p.id = $1${options.lock ? ' FOR UPDATE OF p' : ''}`, [id]);
  return row ? product(row) : undefined;
}

export async function listVersions(tx: TxHandle, productId: number): Promise<LoanProductVersion[]> {
  const rows = await tx.query<{ version: number; terms: LoanProductTerms; created_at: Date; created_by: string }>(
    'SELECT version, terms, created_at, created_by FROM loan_product_version WHERE product_id = $1 ORDER BY version',
    [productId]
  );
  return rows.map((r) => ({ productId, version: Number(r.version), terms: r.terms, createdAt: r.created_at, createdBy: r.created_by }));
}

/** True when the product is open on `date` (`YYYY-MM-DD`): started and not closed (Fineract's active). */
export function isActiveOn(p: Pick<LoanProduct, 'startDate' | 'closeDate'>, date: string): boolean {
  return (!p.startDate || p.startDate <= date) && (!p.closeDate || p.closeDate >= date);
}

export function productNotFound(id: number | string): EntityNotFoundError {
  return new EntityNotFoundError('error.msg.loanproduct.id.invalid', `Loan product with identifier ${id} does not exist`, id);
}
