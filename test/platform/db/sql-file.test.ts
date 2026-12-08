import { expect } from 'chai';
import { MIGRATION_FILE, parseMigrationSql } from '../../../src/platform/db/sql-file.js';

describe('platform/db sql-file', function () {
  it('splits up and down sections', function () {
    const m = parseMigrationSql('-- header\n-- migrate:up\nCREATE TABLE a (id INT);\n-- migrate:down\nDROP TABLE a;\n', 'x.sql');
    expect(m.up).to.equal('CREATE TABLE a (id INT);');
    expect(m.down).to.equal('DROP TABLE a;');
  });

  it('allows a missing down section', function () {
    expect(parseMigrationSql('-- migrate:up\nSELECT 1;', 'x.sql').down).to.equal(null);
  });

  it('requires an up marker and a non-empty up section', function () {
    expect(() => parseMigrationSql('CREATE TABLE a (id INT);', 'x.sql')).to.throw(/no "-- migrate:up" marker/);
    expect(() => parseMigrationSql('-- migrate:up\n\n-- migrate:down\nDROP TABLE a;', 'x.sql')).to.throw(/empty up/);
  });

  it('checksums the up section only, so editing a down section is allowed', function () {
    const a = parseMigrationSql('-- migrate:up\nSELECT 1;\n-- migrate:down\nSELECT 2;', 'x.sql');
    const b = parseMigrationSql('-- migrate:up\nSELECT 1;\n-- migrate:down\nSELECT 3;', 'x.sql');
    const c = parseMigrationSql('-- migrate:up\nSELECT 9;\n-- migrate:down\nSELECT 2;', 'x.sql');
    expect(a.checksum).to.equal(b.checksum);
    expect(a.checksum).to.not.equal(c.checksum);
  });

  it('accepts only NNNN_description.sql file names', function () {
    expect(MIGRATION_FILE.test('0001_platform_baseline.sql')).to.equal(true);
    expect(MIGRATION_FILE.test('1_baseline.sql')).to.equal(false);
    expect(MIGRATION_FILE.test('0001-Baseline.sql')).to.equal(false);
  });
});
