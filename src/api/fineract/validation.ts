/**
 * Reading Fineract request bodies: `locale`, `dateFormat` + date strings, locale-formatted decimals,
 * and Fineract-coded validation errors (ADR-012; api-design §2 "Dates", "Amounts").
 *
 * Codes and messages follow Apache Fineract's `JsonParserHelper` and `DataValidatorBuilder` ([V] read
 * from apache/fineract `develop`, 2026-12-09). Collect every problem, then throw once: a 400 with
 * `validation.msg.validation.errors.exist` and one entry per problem, as Fineract does.
 *
 * Stricter than Fineract (api-design §4, additive or stricter only): an impossible calendar date such
 * as 30 February is refused, where Java's SMART resolver would move it to the end of the month. [A]
 */

import type { ZodError, ZodIssue } from 'zod';
import { Dec } from '../../platform/money/index.js';
import { parameterError, validationErrors, type ApiParameterError } from './errors.js';

// ---------------------------------------------------------------------------------------------
// Locale ([V] JsonParserHelper.localeFromString)

const languageNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'none' });
const regionNames = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });

// The optional `never`-ish members keep `.error` and `.tag` addressable when a non-strict compile
// (tsconfig.test.json) cannot narrow on `ok`.
export type LocaleResult =
  | { ok: true; locale: string; tag: string; error?: undefined }
  | { ok: false; error: ApiParameterError; locale?: undefined; tag?: undefined };

/** Parse a Fineract locale string (`en`, `en_GB`, `fr`) into a BCP 47 tag for Intl. */
export function parseLocale(raw: unknown): LocaleResult {
  const code = 'validation.msg.invalid.locale.format';
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { ok: false, error: parameterError(code, 'The parameter `locale` is invalid. It cannot be blank.', 'locale') };
  }
  const [language, country, ...rest] = raw.trim().split(/[_-]/);
  if (!/^[A-Za-z]{2,3}$/.test(language) || languageNames.of(language.toLowerCase()) === undefined) {
    return { ok: false, error: parameterError(code, `The parameter \`locale\` has an invalid language value ${language} .`, 'locale', language) };
  }
  if (country !== undefined && (!/^[A-Za-z]{2}$/.test(country) || regionNames.of(country.toUpperCase()) === undefined)) {
    return { ok: false, error: parameterError(code, `The parameter \`locale\` has an invalid country value ${country} .`, 'locale', country) };
  }
  if (rest.length > 0) {
    return { ok: false, error: parameterError(code, `The parameter \`locale\` is invalid: ${raw} .`, 'locale', raw) };
  }
  const tag = country ? `${language.toLowerCase()}-${country.toUpperCase()}` : language.toLowerCase();
  return { ok: true, locale: raw, tag };
}

// ---------------------------------------------------------------------------------------------
// Dates (Java DateTimeFormatter patterns as Fineract clients send them)

type Field = 'year4' | 'year2' | 'monthNum' | 'monthShort' | 'monthLong' | 'day' | 'dayName';
type Token = { kind: 'field'; field: Field } | { kind: 'literal'; text: string };

const PATTERN_LETTERS: Record<string, (count: number) => Field | undefined> = {
  y: (n) => (n === 2 ? 'year2' : 'year4'),
  u: (n) => (n === 2 ? 'year2' : 'year4'),
  M: (n) => (n >= 4 ? 'monthLong' : n === 3 ? 'monthShort' : 'monthNum'),
  L: (n) => (n >= 4 ? 'monthLong' : n === 3 ? 'monthShort' : 'monthNum'),
  d: (n) => (n <= 2 ? 'day' : undefined),
  E: () => 'dayName'
};

/** Tokenise a pattern such as `dd MMMM yyyy`. Returns undefined for a pattern we cannot read. */
function tokenise(pattern: string): Token[] | undefined {
  const tokens: Token[] = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "'") {
      const end = pattern.indexOf("'", i + 1);
      if (end === -1) return undefined;
      tokens.push({ kind: 'literal', text: end === i + 1 ? "'" : pattern.slice(i + 1, end) });
      i = end + 1;
    } else if (/[A-Za-z]/.test(ch)) {
      let n = 1;
      while (pattern[i + n] === ch) n++;
      const field = PATTERN_LETTERS[ch]?.(n);
      if (!field) return undefined;
      tokens.push({ kind: 'field', field });
      i += n;
    } else {
      tokens.push({ kind: 'literal', text: ch });
      i++;
    }
  }
  return tokens;
}

function names(tag: string, option: Intl.DateTimeFormatOptions, count: number, at: (i: number) => Date): string[] {
  const fmt = new Intl.DateTimeFormat(tag, { ...option, timeZone: 'UTC' });
  return Array.from({ length: count }, (_, i) => fmt.format(at(i)).toLowerCase().replace(/\.$/, ''));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Parse `value` with a Fineract `dateFormat` and locale tag. Returns `YYYY-MM-DD`, or undefined when
 * the value does not match or is not a real date. Matching is case-insensitive, and numeric fields
 * accept one or two digits, as Fineract's lenient parser does.
 */
export function parseDateWithFormat(value: string, dateFormat: string, localeTag: string): string | undefined {
  const tokens = tokenise(dateFormat);
  if (!tokens) return undefined;
  const longMonths = names(localeTag, { month: 'long' }, 12, (m) => new Date(Date.UTC(2021, m, 1)));
  const shortMonths = names(localeTag, { month: 'short' }, 12, (m) => new Date(Date.UTC(2021, m, 1)));
  const dayNames = [
    ...names(localeTag, { weekday: 'long' }, 7, (d) => new Date(Date.UTC(2021, 0, 3 + d))),
    ...names(localeTag, { weekday: 'short' }, 7, (d) => new Date(Date.UTC(2021, 0, 3 + d)))
  ];

  const groups: Field[] = [];
  const regex = tokens
    .map((t) => {
      if (t.kind === 'literal') return escapeRegExp(t.text);
      groups.push(t.field);
      switch (t.field) {
        case 'year4':
          return '(\\d{4})';
        case 'year2':
          return '(\\d{2})';
        case 'monthNum':
        case 'day':
          return '(\\d{1,2})';
        case 'monthShort':
          return `(${shortMonths.map(escapeRegExp).join('|')})\\.?`;
        case 'monthLong':
          return `(${longMonths.map(escapeRegExp).join('|')})`;
        case 'dayName':
          return `(${dayNames.map(escapeRegExp).join('|')})\\.?`;
      }
    })
    .join('');
  const match = new RegExp(`^${regex}$`, 'i').exec(value.trim());
  if (!match) return undefined;

  let year: number | undefined;
  let month: number | undefined;
  let day: number | undefined;
  groups.forEach((field, i) => {
    const text = match[i + 1].toLowerCase();
    if (field === 'year4') year = Number(text);
    else if (field === 'year2') year = 2000 + Number(text);
    else if (field === 'monthNum') month = Number(text);
    else if (field === 'monthShort') month = shortMonths.indexOf(text) + 1;
    else if (field === 'monthLong') month = longMonths.indexOf(text) + 1;
    else if (field === 'day') day = Number(text);
  });
  if (year === undefined || month === undefined || day === undefined) return undefined;
  if (month < 1 || month > 12 || day < 1) return undefined;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > lastDay) return undefined;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------------------------
// Decimals ([V] JsonParserHelper.convertFrom(String, String, Locale))

/** Parse a locale-formatted number (`15,500.50` in en, `15 500,50` in fr) into a plain decimal string. */
export function parseDecimalWithLocale(value: string, localeTag: string): string | undefined {
  const parts = new Intl.NumberFormat(localeTag).formatToParts(12345.6);
  const group = parts.find((p) => p.type === 'group')?.value ?? ',';
  const decimal = parts.find((p) => p.type === 'decimal')?.value ?? '.';
  const text = value.trim();
  // At most one decimal separator; grouping only in the integer part.
  const pieces = text.split(decimal);
  if (pieces.length > 2) return undefined;
  const [integerPart, fraction] = pieces;
  const isSpace = /\s/.test(group);
  const integer = isSpace ? integerPart.replace(/[\s\u00a0\u202f]/g, '') : integerPart.split(group).join('');
  if (!/^[-+]?\d+$/.test(integer)) return undefined;
  if (fraction !== undefined && !/^\d+$/.test(fraction)) return undefined;
  const plain = fraction === undefined ? integer : `${integer}.${fraction}`;
  return plain.replace(/^\+/, '');
}

// ---------------------------------------------------------------------------------------------
// Request reader: collects errors, throws once

export class FineractRequest {
  private readonly errors: ApiParameterError[] = [];
  private localeChecked = false;
  private localeTag: string | undefined;

  constructor(readonly body: Record<string, unknown>) {}

  /** The validated locale tag, or undefined (after recording why) when it is missing or invalid. */
  private locale(forParameter: string): string | undefined {
    if (this.localeChecked) return this.localeTag;
    this.localeChecked = true;
    if (this.body.locale === undefined || this.body.locale === null) {
      this.errors.push(
        parameterError(
          'validation.msg.missing.locale.parameter',
          `The parameter \`${forParameter}\` requires a \`locale\` parameter to be passed with it.`,
          forParameter
        )
      );
      return undefined;
    }
    const parsed = parseLocale(this.body.locale);
    if (!parsed.ok) {
      this.errors.push(parsed.error);
      return undefined;
    }
    this.localeTag = parsed.tag;
    return this.localeTag;
  }

  /** A date parameter as `YYYY-MM-DD`; needs `dateFormat` and `locale` in the body when present. */
  date(name: string): string | undefined {
    const value = this.body[name];
    if (value === undefined || value === null || value === '') return undefined;
    const dateFormat = this.body.dateFormat;
    if (typeof dateFormat !== 'string' || dateFormat.trim() === '') {
      this.errors.push(
        parameterError(
          'validation.msg.missing.dateFormat.parameter',
          `The parameter \`${name}\` requires a \`dateFormat\` parameter to be passed with it.`,
          name
        )
      );
      this.locale(name);
      return undefined;
    }
    const tag = this.locale(name);
    if (!tag) return undefined;
    const parsed = typeof value === 'string' ? parseDateWithFormat(value, dateFormat, tag) : undefined;
    if (!parsed) {
      this.errors.push(
        parameterError(
          'validation.msg.invalid.dateFormat.format',
          `The parameter \`${name}\` is invalid based on the dateFormat: \`${dateFormat}\` and locale: \`${String(this.body.locale)}\` provided:`,
          name,
          null,
          dateFormat
        )
      );
    }
    return parsed;
  }

  /**
   * A decimal parameter as a plain string for Money/Dec. JSON numbers are taken as they are; strings
   * are read with the body's locale. [A] Whether Fineract demands `locale` for JSON numbers is unverified;
   * we do not.
   */
  decimal(name: string): string | undefined {
    const value = this.body[name];
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'number') {
      if (Number.isFinite(value)) return String(value);
    } else if (typeof value === 'string') {
      const tag = this.locale(name);
      if (!tag) return undefined;
      const parsed = parseDecimalWithLocale(value, tag);
      if (parsed !== undefined) return parsed;
    }
    this.errors.push(
      parameterError(
        'validation.msg.invalid.decimal.format',
        `The parameter \`${name}\` has value: ${String(value)} which is invalid decimal value for provided locale of [${String(this.body.locale)}].`,
        name,
        value
      )
    );
    return undefined;
  }

  /**
   * An integer parameter. JSON numbers must be whole; strings are read with the body's locale, as
   * decimals are. [A] Code and message as Fineract's `JsonParserHelper.convertToInteger`.
   */
  integer(name: string): number | undefined {
    const value = this.body[name];
    if (value === undefined || value === null || value === '') return undefined;
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
    if (typeof value === 'string') {
      const tag = this.locale(name);
      if (!tag) return undefined;
      const parsed = parseDecimalWithLocale(value, tag);
      if (parsed !== undefined && /^-?\d+$/.test(parsed) && Number.isSafeInteger(Number(parsed))) return Number(parsed);
    }
    this.errors.push(
      parameterError(
        'validation.msg.invalid.integer.format',
        `The parameter \`${name}\` has value: ${String(value)} which is invalid integer value for provided locale of [${String(this.body.locale)}].`,
        name,
        value
      )
    );
    return undefined;
  }

  /** A boolean parameter: JSON true/false, or the strings "true"/"false". [A] Fineract's code for anything else. */
  boolean(name: string): boolean | undefined {
    const value = this.body[name];
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string' && /^(true|false)$/i.test(value.trim())) return value.trim().toLowerCase() === 'true';
    this.errors.push(
      parameterError('validation.msg.invalid.boolean.format', `The parameter \`${name}\` has value: ${String(value)} which is invalid boolean value.`, name, value)
    );
    return undefined;
  }

  /**
   * Refuse body parameters the endpoint does not take ([V] Fineract's FromJsonHelper
   * `checkForUnsupportedParameters`: 400 with `error.msg.parameter.unsupported` per parameter).
   * `dateFormat` and `locale` are always allowed.
   */
  supportedParameters(...names: string[]): this {
    const allowed = new Set([...names, 'dateFormat', 'locale']);
    for (const key of Object.keys(this.body)) {
      if (!allowed.has(key)) {
        this.errors.push(parameterError('error.msg.parameter.unsupported', `The parameter ${key} is not supported.`, key, key));
      }
    }
    return this;
  }

  /** Validation rules for one parameter, in Fineract's DataValidatorBuilder style. */
  parameter(resource: string, name: string, value: unknown = this.body[name]): ParameterRules {
    return new ParameterRules(resource, name, value, this.errors);
  }

  /** Add an error found elsewhere (for example by a zod schema). */
  add(...errors: ApiParameterError[]): void {
    this.errors.push(...errors);
  }

  /** The problems found so far, handed over (to a parent request) and cleared here. */
  takeErrors(): ApiParameterError[] {
    return this.errors.splice(0);
  }

  get hasErrors(): boolean {
    return this.errors.length > 0;
  }

  /** Throw a Fineract 400 listing every problem, if there is any. */
  throwIfErrors(): void {
    if (this.errors.length > 0) throw validationErrors([...this.errors]);
  }
}

// ---------------------------------------------------------------------------------------------
// Parameter rules ([V] DataValidatorBuilder codes and messages)

export class ParameterRules {
  constructor(
    private readonly resource: string,
    private readonly name: string,
    private readonly value: unknown,
    private readonly errors: ApiParameterError[]
  ) {}

  private code(suffix: string): string {
    return `validation.msg.${this.resource}.${this.name}.${suffix}`;
  }

  private get absent(): boolean {
    return this.value === undefined || this.value === null;
  }

  notNull(): this {
    if (this.absent) this.errors.push(parameterError(this.code('cannot.be.blank'), `The parameter \`${this.name}\` is mandatory.`, this.name, null));
    return this;
  }

  notBlank(): this {
    if (this.absent || (typeof this.value === 'string' && this.value.trim() === '')) {
      this.errors.push(parameterError(this.code('cannot.be.blank'), `The parameter \`${this.name}\` is mandatory.`, this.name, null));
    }
    return this;
  }

  notExceedingLengthOf(maxLength: number): this {
    if (!this.absent && String(this.value).length > maxLength) {
      this.errors.push(
        parameterError(this.code('exceeds.max.length'), `The parameter \`${this.name}\` exceeds max length of ${maxLength}.`, this.name, maxLength, String(this.value))
      );
    }
    return this;
  }

  positiveAmount(): this {
    if (!this.absent && !(Number(this.value) > 0)) {
      this.errors.push(parameterError(this.code('not.greater.than.zero'), `The parameter \`${this.name}\` must be greater than 0.`, this.name, this.value, 0));
    }
    return this;
  }

  zeroOrPositiveAmount(): this {
    if (!this.absent && !(Number(this.value) >= 0)) {
      this.errors.push(
        parameterError(this.code('not.zero.or.greater'), `The parameter \`${this.name}\` must be greater than or equal to 0.`, this.name, this.value, 0)
      );
    }
    return this;
  }

  integerGreaterThanZero(): this {
    if (!this.absent && !(Number.isInteger(Number(this.value)) && Number(this.value) >= 1)) {
      this.errors.push(parameterError(this.code('not.greater.than.zero'), `The parameter \`${this.name}\` must be greater than 0.`, this.name, this.value, 0));
    }
    return this;
  }

  /** [V] DataValidatorBuilder.arrayNotEmpty; a value that is not an array counts as empty. */
  arrayNotEmpty(): this {
    if (!this.absent && !(Array.isArray(this.value) && this.value.length > 0)) {
      this.errors.push(
        parameterError(this.code('cannot.be.empty'), `The parameter \`${this.name}\` cannot be empty. You must select at least one.`, this.name)
      );
    }
    return this;
  }

  /** [V] DataValidatorBuilder.integerGreaterThanNumber: a whole number above `n`. */
  integerGreaterThanNumber(n: number): this {
    if (!this.absent && !(Number.isInteger(Number(this.value)) && Number(this.value) > n)) {
      this.errors.push(
        parameterError(this.code('not.greater.than.specified.number'), `The parameter \`${this.name}\` must be greater than ${n}.`, this.name, this.value, n)
      );
    }
    return this;
  }

  /** [A] DataValidatorBuilder.inMinMaxRange (integers). */
  inMinMaxRange(min: number, max: number): this {
    const n = Number(this.value);
    if (!this.absent && !(Number.isInteger(n) && n >= min && n <= max)) {
      this.errors.push(
        parameterError(this.code('is.not.within.expected.range'), `The parameter \`${this.name}\` must be between ${min} and ${max}.`, this.name, this.value, min, max)
      );
    }
    return this;
  }

  private decimalValue(): InstanceType<typeof Dec> | undefined {
    if (this.absent) return undefined;
    try {
      return new Dec(String(this.value));
    } catch {
      return undefined;
    }
  }

  /** [A] DataValidatorBuilder.notLessThanMin. */
  notLessThanMin(min: string | number): this {
    const v = this.decimalValue();
    if (v && v.lessThan(new Dec(min))) {
      this.errors.push(
        parameterError(this.code('is.less.than.min'), `The parameter \`${this.name}\` must be greater than or equal to ${String(min)}.`, this.name, this.value, min)
      );
    }
    return this;
  }

  /** [A] DataValidatorBuilder.notGreaterThanMax. */
  notGreaterThanMax(max: string | number): this {
    const v = this.decimalValue();
    if (v && v.greaterThan(new Dec(max))) {
      this.errors.push(
        parameterError(this.code('is.greater.than.max'), `The parameter \`${this.name}\` must be less than or equal to ${String(max)}.`, this.name, this.value, max)
      );
    }
    return this;
  }

  /** [A] DataValidatorBuilder.inMinAndMaxAmountRange. */
  inMinAndMaxAmountRange(min: string | number, max: string | number): this {
    const v = this.decimalValue();
    if (v && (v.lessThan(new Dec(min)) || v.greaterThan(new Dec(max)))) {
      this.errors.push(
        parameterError(
          this.code('amount.is.not.within.min.max.range'),
          `The parameter \`${this.name}\` amount ${String(this.value)} must be between ${String(min)} and ${String(max)} .`,
          this.name,
          this.value,
          min,
          max
        )
      );
    }
    return this;
  }

  isOneOfTheseValues(...values: unknown[]): this {
    if (!this.absent && !values.includes(this.value)) {
      this.errors.push(
        parameterError(
          this.code('is.not.one.of.expected.enumerations'),
          `The parameter \`${this.name}\` must be one of [ ${values.join(', ')} ] .`,
          this.name,
          this.value,
          values
        )
      );
    }
    return this;
  }
}

// ---------------------------------------------------------------------------------------------
// zod issues as Fineract parameter errors

/** Fineract names an array element `charges[0][amount]`; the code uses the field path without indexes. */
function pathNames(path: (string | number)[]): { parameterName: string; codePath: string } {
  if (path.length === 0) return { parameterName: 'body', codePath: 'body' };
  let parameterName = String(path[0]);
  for (let i = 1; i < path.length; i++) {
    const part = path[i];
    const afterIndex = typeof path[i - 1] === 'number';
    parameterName += typeof part === 'number' || afterIndex ? `[${part}]` : `.${part}`;
  }
  const codePath = path.filter((p) => typeof p !== 'number').join('.');
  return { parameterName, codePath };
}

function fromIssue(resource: string, issue: ZodIssue): ApiParameterError {
  const { parameterName, codePath } = pathNames(issue.path);
  const code = (suffix: string) => `validation.msg.${resource}.${codePath}.${suffix}`;
  const mandatory = () => parameterError(code('cannot.be.blank'), `The parameter \`${parameterName}\` is mandatory.`, parameterName, null);

  switch (issue.code) {
    case 'invalid_type':
      if (issue.received === 'undefined' || issue.received === 'null') return mandatory();
      break;
    case 'too_small':
      if (issue.type === 'string' && Number(issue.minimum) <= 1) return mandatory();
      if (issue.type === 'number' && Number(issue.minimum) === 0) {
        return issue.inclusive
          ? parameterError(code('not.zero.or.greater'), `The parameter \`${parameterName}\` must be greater than or equal to 0.`, parameterName, null, 0)
          : parameterError(code('not.greater.than.zero'), `The parameter \`${parameterName}\` must be greater than 0.`, parameterName, null, 0);
      }
      if (issue.type === 'number' && Number(issue.minimum) === 1 && issue.inclusive) {
        return parameterError(code('not.greater.than.zero'), `The parameter \`${parameterName}\` must be greater than 0.`, parameterName, null, 0);
      }
      break;
    case 'too_big':
      if (issue.type === 'string') {
        return parameterError(
          code('exceeds.max.length'),
          `The parameter \`${parameterName}\` exceeds max length of ${String(issue.maximum)}.`,
          parameterName,
          Number(issue.maximum)
        );
      }
      break;
    case 'custom': {
      // A rule that names its Fineract code: ctx.addIssue({ code: 'custom', message, params: { fineractCode } }).
      const fineractCode = (issue.params as { fineractCode?: unknown } | undefined)?.fineractCode;
      if (typeof fineractCode === 'string') return parameterError(fineractCode, issue.message, parameterName);
      break;
    }
    case 'invalid_enum_value':
      return parameterError(
        code('is.not.one.of.expected.enumerations'),
        `The parameter \`${parameterName}\` must be one of [ ${issue.options.join(', ')} ] .`,
        parameterName,
        issue.received,
        issue.options
      );
    default:
      break;
  }
  // [A] No Fineract code for this kind of problem: ours, in the same pattern.
  return parameterError(code('invalid'), `The parameter \`${parameterName}\` is invalid: ${issue.message}.`, parameterName);
}

/** zod issues as Fineract parameter errors for `resource` (`client`, `loan`, ...). */
export function fromZodError(resource: string, error: ZodError): ApiParameterError[] {
  return error.issues.map((issue) => fromIssue(resource, issue));
}
