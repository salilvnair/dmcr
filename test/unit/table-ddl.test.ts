import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { columnLine, tableDdlText } from '../../src/services/schema/table-ddl';
import { tablesChangedBy } from '../../src/services/schema/sql-tables';
import { namedInText } from '../../src/forms/llm/generation/live-schema-context';

const col = (over: object) => ({ name: 'a', type: 'integer', notNull: false, def: null, identity: null, generated: false, ...over });

test('a column: default, identity, generated', () => {
  assert.equal(columnLine(col({ def: '1', notNull: true })), 'a integer DEFAULT 1 NOT NULL');
  assert.equal(columnLine(col({ identity: 'ALWAYS', notNull: true })), 'a integer GENERATED ALWAYS AS IDENTITY NOT NULL');
  assert.equal(columnLine(col({ def: '(b * 2)', generated: true })), 'a integer GENERATED ALWAYS AS (b * 2) STORED');
  // brackets that are not one pair around all of it stay
  assert.equal(columnLine(col({ def: '(b)::int * (c)', generated: true })), 'a integer GENERATED ALWAYS AS ((b)::int * (c)) STORED');
});

test('a table: columns, constraints, then indexes; nothing for a table that is not there', () => {
  assert.equal(tableDdlText('t', [col({})], [{ name: 't_pkey', def: 'PRIMARY KEY (a)' }], ['CREATE INDEX i ON t (a)']),
    'CREATE TABLE t (\n    a integer,\n    CONSTRAINT t_pkey PRIMARY KEY (a)\n);\n\nCREATE INDEX i ON t (a);\n');
  assert.equal(tableDdlText('t', [], [], []), '');
});

test('the tables a SQL changes: its rows too, not words that only look like a name', () => {
  assert.deepEqual(tablesChangedBy('UPDATE orders SET x = 1; DELETE FROM ONLY customers; INSERT INTO ${schema}.coupons VALUES (1); ALTER TABLE "Odd Names" ADD b int; TRUNCATE logs;'),
    ['orders', 'customers', 'coupons', 'Odd Names', 'logs']);
  assert.deepEqual(tablesChangedBy('INSERT INTO t VALUES (1) ON CONFLICT (a) DO UPDATE SET b = 2; SELECT * FROM q FOR UPDATE SKIP LOCKED;'), ['t']);
  assert.deepEqual(tablesChangedBy("CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ UPDATE hidden SET a = 1 $$; SELECT 'DELETE FROM quoted';"), []);
  assert.deepEqual(tablesChangedBy('WITH x AS (UPDATE orders SET a = 1 RETURNING *) SELECT 1'), ['orders']);
});

test('a word of the request is the name of something: whole, and not behind another schema', () => {
  assert.deepEqual(namedInText('Add a note to Orders', ['orders', 'order', 'notes']), ['orders']);
  assert.deepEqual(namedInText('only public.orders', ['orders']), []);
});

test('triggers come after the indexes', () => {
  assert.match(tableDdlText('t', [col({})], [], ['CREATE INDEX i ON t (a)'], ['CREATE TRIGGER g BEFORE UPDATE ON t']), /CREATE INDEX i ON t \(a\);\n\nCREATE TRIGGER g BEFORE UPDATE ON t;\n$/);
});
