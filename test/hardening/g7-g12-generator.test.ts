/**
 * G7 / G12 (ADR-008 amendment 2026-12-08): the code generator is kept, hardened and MongoDB/API only.
 * - G7: generated services have no bulk update-by-query or delete-by-query endpoints.
 * - G12: generated models do not copy record data into search tags; search uses a text index on
 *   named fields, and no search-index queue or job exists.
 * - `--sql` is refused: PostgreSQL tables come from db/migrations only.
 */

import { expect } from 'chai';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import _ from 'lodash';
import queues from '../../src/services/queue/bull.js';
import jobs from '../../src/services/queue/jobs.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);

/** Render a template with the same data the gulp `service` task passes for `-n Gadget`. */
function render(file: string): string {
  const source = fs.readFileSync(path.join(root, 'template', file), 'utf8');
  return _.template(source)({
    service: 'Gadget',
    object: 'gadget',
    objectCamelCase: 'gadget',
    namePlural: 'gadgets',
    nameCapitalisePlural: 'Gadgets',
    registrationBasename: 'gadget',
    baseurl: 'http://localhost:8080',
    endpoint: 'widgets'
  });
}

describe('hardening G7/G12: generator', function () {
  it('offers npm run generate and the gulp service task', function () {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts.generate).to.equal('npx gulp --gulpfile gulpfile.cjs service');

    require(path.join(root, 'gulpfile.cjs'));
    const gulp = require('gulp') as { task: (name: string) => unknown };
    expect(gulp.task('service')).to.be.a('function');
  });

  it('refuses --sql with a clear message and writes no files', function () {
    this.timeout(60000);
    const probe = 'Sqlrefusalprobe';
    const outputs = [
      `src/models/${probe}s.ts`,
      `src/controllers/${probe}s.ts`,
      `src/routes/${probe.toLowerCase()}s.ts`,
      `test/models/${probe.toLowerCase()}s.test.ts`
    ].map((f) => path.join(root, f));

    const run = spawnSync(
      path.join(root, 'node_modules/.bin/gulp'),
      ['--gulpfile', 'gulpfile.cjs', 'service', '--sql', '-n', probe],
      { cwd: root, encoding: 'utf8' }
    );

    expect(run.status).to.not.equal(0);
    expect(run.stdout + run.stderr).to.include('The --sql option is not available in Fineract-Mod');
    for (const f of outputs) {
      expect(fs.existsSync(f), f).to.equal(false);
    }
  });

  it('never renders the SQL templates', function () {
    const gulpfile = fs.readFileSync(path.join(root, 'gulpfile.cjs'), 'utf8');
    expect(gulpfile).to.not.match(/_sql(_test)?\.tmpl/);
  });

  describe('G7: no bulk update or delete-by-query', function () {
    it('generated routes only update or delete a single record by id', function () {
      const route = render('route.tmpl');
      expect(route).to.not.match(/router\.put\(/);
      expect(route).to.not.match(/router\.delete\('\/' \+ service,/);
      expect(route).to.include("router.delete('/' + service + '/:id', controller.deleteOne);");
      expect(route).to.include("router.patch('/' + service + '/:id', controller.updateOne);");
    });

    it('generated controllers have no update or delete handler and no updateMany or deleteMany', function () {
      const controller = render('controller.tmpl');
      expect(controller).to.not.match(/^\s*(update|delete):/m);
      expect(controller).to.not.match(/updateMany|deleteMany/);
    });

    it('generated tests expect 404 for bulk PUT and DELETE', function () {
      for (const file of ['route_test.tmpl', 'route_api_test.tmpl']) {
        const test = render(file);
        expect(test, file).to.include('should not offer bulk update-by-query (G7)');
        expect(test, file).to.include('should not offer bulk delete-by-query (G7)');
      }
    });
  });

  describe('list filters: no query-operator injection', function () {
    it('generated controllers pass every list filter through toSafeFilter', function () {
      const controller = render('controller.tmpl');
      expect(controller).to.include("import { toSafeFilter, UnsafeFilterError } from '../services/query/filter.js';");
      expect(controller).to.match(/query = toSafeFilter\(requested\);/);
      expect(controller).to.not.match(/query = parsed;/);
      expect(controller).to.not.match(/query = \{ \.\.\.req\.query \};/);
    });

    it('generated tests expect 400 for operator filters', function () {
      for (const file of ['route_test.tmpl', 'route_api_test.tmpl', 'controller_test.tmpl', 'controller_api_test.tmpl']) {
        const test = render(file);
        expect(test, file).to.include('should refuse query operators in');
      }
    });
  });

  describe('G12: no search tags', function () {
    it('generated models have no tags field and no search-index hook', function () {
      const model = render('model.tmpl');
      expect(model).to.not.match(/schemaObject\.tags\b|\btags\?:/);
      expect(model).to.not.match(/searchIndex/);
      expect(model).to.not.match(/queue/);
    });

    it('generated models search through a text index on named fields', function () {
      const model = render('model.tmpl');
      expect(model).to.match(/SchemaDefinition\.index\(\s*\{ name: 'text', someOtherStringData: 'text' \}/);
      expect(model).to.include('$text: {$search: string}');
    });

    it('has no search-index queue or job', function () {
      expect(Object.keys(queues)).to.not.include('searchIndex');
      expect(jobs).to.not.have.property('createSearchTags');
    });
  });
});
