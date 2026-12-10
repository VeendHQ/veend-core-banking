/** Clients BR-CLI-01: mobile numbers normalised to E.164. */

import { expect } from 'chai';
import { normaliseMobileNo } from '../../../../src/kernel/clients/contract.js';

describe('kernel/clients mobile number normalisation (BR-CLI-01)', function () {
  const cases: Array<[string, string | undefined]> = [
    ['08031234567', '+2348031234567'],
    ['0803 123 4567', '+2348031234567'],
    ['0803-123-4567', '+2348031234567'],
    ['(0803) 123.4567', '+2348031234567'],
    ['2348031234567', '+2348031234567'],
    ['+2348031234567', '+2348031234567'],
    ['002348031234567', '+2348031234567'],
    ['+447700900123', '+447700900123'],
    ['8031234567', undefined],
    ['0803123456', undefined],
    ['+0123456789', undefined],
    ['phone', undefined],
    ['', undefined]
  ];
  for (const [raw, expected] of cases) {
    it(`${JSON.stringify(raw)} → ${expected ?? 'refused'}`, function () {
      expect(normaliseMobileNo(raw)).to.equal(expected);
    });
  }
});
