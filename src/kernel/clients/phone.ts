/**
 * Mobile numbers are stored as E.164 (Clients BR-CLI-01): spaces, dashes, dots and brackets are dropped,
 * a leading 0 on an 11-digit number becomes +234, and 234… or 00… gain their +. Anything that is still
 * not E.164 is refused. [A] Numbers without a leading 0 or country code (8031234567) are refused rather
 * than guessed at.
 */

const E164 = /^\+[1-9]\d{7,14}$/;

export function normaliseMobileNo(raw: string): string | undefined {
  let s = raw.trim().replace(/[\s\-().]/g, '');
  if (s.startsWith('00')) s = `+${s.slice(2)}`;
  else if (/^0\d{10}$/.test(s)) s = `+234${s.slice(1)}`;
  else if (/^234\d{10}$/.test(s)) s = `+${s}`;
  return E164.test(s) ? s : undefined;
}
