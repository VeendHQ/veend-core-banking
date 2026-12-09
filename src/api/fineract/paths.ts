/**
 * Where the Fineract API is served (ADR-012). The router for it arrives in S5; the framework middleware
 * already treats everything under FINERACT_BASE_PATH as a financial route:
 * - never cached, and always sent with Cache-Control: no-store (G10);
 * - never passed through the legacy x-tag payload "encryption" (G11): TLS and real auth instead.
 */

export const FINERACT_BASE_PATH = '/fineract-provider';
export const FINERACT_API_PATH = `${FINERACT_BASE_PATH}/api/v1`;

/** True for any URL or path under the Fineract base path (query string ignored). */
export function isFineractPath(urlOrPath: string | undefined): boolean {
  if (!urlOrPath) return false;
  const path = urlOrPath.split('?')[0].toLowerCase();
  return path === FINERACT_BASE_PATH || path.startsWith(`${FINERACT_BASE_PATH}/`);
}
