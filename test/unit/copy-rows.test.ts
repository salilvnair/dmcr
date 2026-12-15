import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { parseCopyRequest, tablesNamed } from '../../src/services/assistant/copy-rows-request';
import { copyRowsSql, deployPath, type CopySpec } from '../../src/services/schema/copy-rows-sql';

const envs = ['dev', 'test', 'uat', 'prod'];
const p = (t: string) => { const r = parseCopyRequest(t, envs); return r && `${r.source}>${r.target}${r.conditions ? '?' : ''}`; };

test('copy rows requests: which way, in the words people use', () => {
  assert.equal(p('Copy the products rows from test to prod that prod does not have'), 'test>prod');
  assert.equal(p('create dml from test to prod for products'), 'test>prod');
  assert.equal(p('sync products test -> prod'), 'test>prod');
  assert.equal(p('bring the customers data to prod from test'), 'test>prod');
  assert.equal(p('insert the rows that are in TEST but not in prod for orders'), 'test>prod');
  assert.equal(p('copy products from the uat database to prod'), 'uat>prod');
  assert.equal(p('copy products from test to prod where price > 10'), 'test>prod?');
});

test('everything else stays with the AI', () => {
  for (const t of ['how do I copy rows from test to prod?', 'compare products on test and prod', 'copy the function award_points from test to prod', 'create test data for prod', 'add a column note to products',
    'insert 3 rows into products', 'what rows does test have that prod does not', 'copy products from test to test', 'deploy the latest change to prod'])
    assert.equal(p(t), null, t);
  assert.equal(parseCopyRequest('copy rows from test to prod', ['test']), null);
});

test('the tables a question names', () => {
  const t = ['products', 'product_tags', 'orders', 'order_items'];
  assert.deepEqual(tablesNamed('copy the products rows', t), ['products']);
  assert.deepEqual(tablesNamed('copy product rows', t), ['products']);
  assert.deepEqual(tablesNamed('copy product tags from test', t), ['product_tags']);
  assert.deepEqual(tablesNamed('copy orders and order_items', t).sort(), ['order_items', 'orders']);
  assert.deepEqual(tablesNamed('copy everything', t), []);
});

test('where the change is deployed: every environment on the way', () => {
  assert.deepEqual(deployPath('test', 'prod', { prod: 'uat', uat: 'test' }), ['uat', 'prod']);
  assert.deepEqual(deployPath('test', 'prod', { prod: 'test' }), ['prod']);
  assert.deepEqual(deployPath('prod', 'test', { prod: 'test' }), ['test']);
  assert.deepEqual(deployPath('dev', 'prod', { prod: 'test' }), ['test', 'prod'], 'prod takes only what test has');
  assert.deepEqual(deployPath('a', 'b', { b: 'c', c: 'b' }), ['c', 'b'], 'a loop ends');
});

const spec: CopySpec = {
  table: 'products', source: 'test', target: 'prod', keyColumns: ['sku'], columns: ['sku', 'title', 'price'],
  added: [{ sku: 'A', title: "it's", price: '1.00' }, { sku: 'B', title: null, price: '2.00' }],
  changed: [{ key: { sku: 'C' }, source: { sku: 'C', title: 'new', price: '3' }, target: { sku: 'C', title: 'old', price: '3' }, columns: ['title'] }],
};

test('the SQL: only the rows picked, undone exactly, and nothing deleted', () => {
  const s = copyRowsSql(spec);
  assert.match(s.deploySql, /INSERT INTO "products" \("sku", "title", "price"\) VALUES\n {2}\('A', 'it''s', '1.00'\),\n {2}\('B', NULL, '2.00'\);/);
  assert.match(s.deploySql, /UPDATE "products" SET "title" = 'new' WHERE "sku" = 'C';/);
  assert.doesNotMatch(s.deploySql, /DELETE|setval/);
  assert.match(s.revertSql, /"title" = 'old' WHERE "sku" = 'C'/);
  assert.match(s.revertSql, /DELETE FROM "products" WHERE "sku" = 'A';\nDELETE FROM "products" WHERE "sku" = 'B';/);
});

test('ids copied into a counted column move its counter past them', () => {
  assert.match(copyRowsSql({ ...spec, countedKey: 'sku' }).deploySql, /setval\(pg_get_serial_sequence\('"products"', 'sku'\), GREATEST\(\(SELECT max\("sku"\) FROM "products"\), nextval\(pg_get_serial_sequence\('"products"', 'sku'\)\)\)\)/);
});

test('the check on the source runs it backwards: the rows out, then back in', () => {
  const s = copyRowsSql(spec, 'out-and-back');
  assert.match(s.deploySql, /DELETE FROM "products" WHERE "sku" = 'A';/);
  assert.match(s.deploySql, /SET "title" = 'old' WHERE "sku" = 'C'/);
  assert.match(s.revertSql, /INSERT INTO "products"[\s\S]*'A', 'it''s'/);
  assert.match(s.revertSql, /SET "title" = 'new' WHERE "sku" = 'C'/);
});
