/**
 * The ISO 4217 currencies Fineract-Mod knows (Organisation FR-ORG-03). Each tenant's `currency` table
 * (db/migrations/capability/kernel/0002_organisation.sql) is seeded with exactly this list, and a test
 * checks that the two agree, so `Money` and the tenant's currency settings never disagree on scale.
 *
 * Digits are ISO's minor units; they are not tenant settings (Fineract chooses digits per product, not
 * per currency). A tenant only chooses which currencies are enabled (`PUT /currencies`).
 */

export interface IsoCurrency {
  readonly code: string;
  readonly name: string;
  readonly digitsAfterDecimal: number;
  readonly displaySymbol?: string;
}

export const ISO_CURRENCIES: readonly IsoCurrency[] = Object.freeze([
  { code: 'AED', name: 'UAE Dirham', digitsAfterDecimal: 2, displaySymbol: 'د.إ' },
  { code: 'AUD', name: 'Australian Dollar', digitsAfterDecimal: 2, displaySymbol: 'A$' },
  { code: 'BHD', name: 'Bahraini Dinar', digitsAfterDecimal: 3, displaySymbol: 'BD' },
  { code: 'BRL', name: 'Brazilian Real', digitsAfterDecimal: 2, displaySymbol: 'R$' },
  { code: 'CAD', name: 'Canadian Dollar', digitsAfterDecimal: 2, displaySymbol: 'CA$' },
  { code: 'CHF', name: 'Swiss Franc', digitsAfterDecimal: 2, displaySymbol: 'CHF' },
  { code: 'CNY', name: 'Yuan Renminbi', digitsAfterDecimal: 2, displaySymbol: '¥' },
  { code: 'DKK', name: 'Danish Krone', digitsAfterDecimal: 2, displaySymbol: 'kr' },
  { code: 'EGP', name: 'Egyptian Pound', digitsAfterDecimal: 2, displaySymbol: 'E£' },
  { code: 'ETB', name: 'Ethiopian Birr', digitsAfterDecimal: 2, displaySymbol: 'Br' },
  { code: 'EUR', name: 'Euro', digitsAfterDecimal: 2, displaySymbol: '€' },
  { code: 'GBP', name: 'Pound Sterling', digitsAfterDecimal: 2, displaySymbol: '£' },
  { code: 'GHS', name: 'Ghana Cedi', digitsAfterDecimal: 2, displaySymbol: 'GH₵' },
  { code: 'GMD', name: 'Dalasi', digitsAfterDecimal: 2, displaySymbol: 'D' },
  { code: 'HKD', name: 'Hong Kong Dollar', digitsAfterDecimal: 2, displaySymbol: 'HK$' },
  { code: 'INR', name: 'Indian Rupee', digitsAfterDecimal: 2, displaySymbol: '₹' },
  { code: 'JPY', name: 'Yen', digitsAfterDecimal: 0, displaySymbol: '¥' },
  { code: 'KES', name: 'Kenyan Shilling', digitsAfterDecimal: 2, displaySymbol: 'KSh' },
  { code: 'KWD', name: 'Kuwaiti Dinar', digitsAfterDecimal: 3, displaySymbol: 'KD' },
  { code: 'LRD', name: 'Liberian Dollar', digitsAfterDecimal: 2, displaySymbol: 'L$' },
  { code: 'MAD', name: 'Moroccan Dirham', digitsAfterDecimal: 2, displaySymbol: 'MAD' },
  { code: 'MXN', name: 'Mexican Peso', digitsAfterDecimal: 2, displaySymbol: 'MX$' },
  { code: 'NGN', name: 'Nigerian Naira', digitsAfterDecimal: 2, displaySymbol: '₦' },
  { code: 'NOK', name: 'Norwegian Krone', digitsAfterDecimal: 2, displaySymbol: 'kr' },
  { code: 'OMR', name: 'Rial Omani', digitsAfterDecimal: 3, displaySymbol: 'OMR' },
  { code: 'RWF', name: 'Rwanda Franc', digitsAfterDecimal: 0, displaySymbol: 'FRw' },
  { code: 'SAR', name: 'Saudi Riyal', digitsAfterDecimal: 2, displaySymbol: 'SAR' },
  { code: 'SEK', name: 'Swedish Krona', digitsAfterDecimal: 2, displaySymbol: 'kr' },
  { code: 'SGD', name: 'Singapore Dollar', digitsAfterDecimal: 2, displaySymbol: 'S$' },
  { code: 'SLE', name: 'Leone', digitsAfterDecimal: 2, displaySymbol: 'Le' },
  { code: 'TND', name: 'Tunisian Dinar', digitsAfterDecimal: 3, displaySymbol: 'DT' },
  { code: 'TZS', name: 'Tanzanian Shilling', digitsAfterDecimal: 2, displaySymbol: 'TSh' },
  { code: 'UGX', name: 'Uganda Shilling', digitsAfterDecimal: 0, displaySymbol: 'USh' },
  { code: 'USD', name: 'US Dollar', digitsAfterDecimal: 2, displaySymbol: '$' },
  { code: 'XAF', name: 'CFA Franc BEAC', digitsAfterDecimal: 0, displaySymbol: 'FCFA' },
  { code: 'XOF', name: 'CFA Franc BCEAO', digitsAfterDecimal: 0, displaySymbol: 'CFA' },
  { code: 'ZAR', name: 'Rand', digitsAfterDecimal: 2, displaySymbol: 'R' },
  { code: 'ZMW', name: 'Zambian Kwacha', digitsAfterDecimal: 2, displaySymbol: 'ZK' }
]);
