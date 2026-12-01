'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const rules = require('./rules');
const { parseOrders, parseShipments, reconcile, formatCents, toReportCSV,
  SAMPLE_NOW, SAMPLE_ORDERS_CSV, SAMPLE_SHIPMENTS_CSV } = rules;
const oh = SAMPLE_ORDERS_CSV.split('\n')[0];
const sh = SAMPLE_SHIPMENTS_CSV.split('\n')[0];

function run(orderRows, shipmentRows = [], options = {}) {
  const orders = parseOrders([oh, ...orderRows].join('\n'));
  const shipments = parseShipments([sh, ...shipmentRows].join('\n'));
  assert.deepEqual(orders.errors, []);
  assert.deepEqual(shipments.errors, []);
  return reconcile(orders.orders, shipments.shipments, { now: SAMPLE_NOW, ...options });
}

test('the samples exercise every issue and produce the expected totals', () => {
  const orders = parseOrders(SAMPLE_ORDERS_CSV);
  const shipments = parseShipments(SAMPLE_SHIPMENTS_CSV);
  assert.equal(orders.errors.length, 1);
  assert.equal(shipments.errors.length, 1);
  const { summary, results, orphans } = reconcile(orders.orders, shipments.shipments, { now: SAMPLE_NOW });
  assert.deepEqual(summary, { orders: 18, flagged: 9, clean: 9, notShipped: 2, partial: 1, overShipped: 2,
    duplicates: 1, afterCancel: 1, drift: 1, orphans: 1, atRisk: 24400, oldestUnshippedHours: 123 });
  const byOrder = Object.fromEntries(results.map(result => [result.order.key,
    result.issues.map(({ code, severity, amount }) => [code, severity, amount])]));
  assert.deepEqual(byOrder['1042'], [['NOT_SHIPPED', 'high', 8000]]);
  assert.deepEqual(byOrder['1043'], [['NOT_SHIPPED', 'high', 2600]]);
  assert.deepEqual(byOrder['1044'], [['LATE_SOON', 'medium', 0]]);
  assert.deepEqual(byOrder['1045'], [['PARTIAL_SHIPMENT', 'medium', 5600]]);
  assert.deepEqual(byOrder['1046'], [['OVER_SHIPPED', 'high', 2600]]);
  assert.deepEqual(byOrder['1047'], [['OVER_SHIPPED', 'high', 3200], ['DUPLICATE_SHIPMENT', 'high', 3200]]);
  assert.deepEqual(byOrder['1048'], [['SHIPPED_AFTER_CANCEL', 'high', 2400]]);
  assert.deepEqual(byOrder['1049'], [['STATUS_DRIFT', 'medium', 0]]);
  assert.deepEqual(byOrder['1050'], [['ZIP_MISMATCH', 'medium', 0]]);
  assert.deepEqual(byOrder['1051'], []);
  assert.equal(orphans[0].shipmentId, 'S1100');
});

test('SLA boundaries use elapsed time and strict inequalities', () => {
  const now = Date.parse(SAMPLE_NOW);
  const rows = [24, 24.01, 48, 48.01, 90].map((age, i) =>
    `#${i},${new Date(now - age * 3600000).toISOString()},${i === 4 ? 'pending' : 'paid'},unfulfilled,A,a@example.com,10001,X,1,1`);
  const { results } = run(rows);
  const codes = Object.fromEntries(results.map(({ order, issues }) => [order.key, issues.map(issue => issue.code)]));
  assert.deepEqual(codes, { 0: [], 1: ['LATE_SOON'], 2: [], 3: ['NOT_SHIPPED'], 4: [] });
  assert.equal(results[0].ageHours, 48);
  assert.equal(run(rows, [], { slaHours: 24 }).summary.notShipped, 3);
});

test('CSV handles BOM, case-insensitive reordered headers, quoting, blank lines and record numbers', () => {
  const input = '\uFEFFLINE_TOTAL,qTy,sku,zip,email,customer,fulfillment_status,financial_status,created_at,ORDER_NUMBER\r\n' +
    '"1,234.50",2,X,00123,a@example.com,"A, ""B""\r\nC",PARTIAL,PAID,2026-11-28T12:00:00Z, #AbC \r\n\r\n' +
    '1.20,1,Y,00123,a@example.com,"A, ""B""\r\nC",partial,paid,2026-11-28T07:00:00-05:00,abc\r\n' +
    '1.00,1,Z,00123,a@example.com,D,partial,paid,2026-11-28T12:00:00Z,ABC\r\n' +
    '1.011,1,Z,00123,a@example.com,D,partial,paid,2026-11-28T12:00:00Z,Z\r\n' +
    '1.00,1,Z,00123,a@example.com,D,partial,paid,2026-02-30T12:00:00Z,Z\r\nwrong,count';
  const { orders, errors } = parseOrders(input);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].number, '#AbC');
  assert.equal(orders[0].key, 'abc');
  assert.equal(orders[0].row, 2);
  assert.equal(orders[0].total, 123570);
  assert.equal(orders[0].customer, 'A, "B"\r\nC');
  assert.deepEqual(errors.map(error => error.row), [5, 6, 7, 8]);
  assert.match(errors[0].message, /Conflicting/);
  assert.deepEqual(parseShipments('shipment_id,sku\nx,y'), { shipments: [], errors: [
    { row: 1, message: 'Missing or invalid required CSV headers.' }
  ] });
  assert.deepEqual(parseShipments(`${sh}\nS,,2026-11-30T12:00:00,UPS,T,Z,X,1\nS,,2026-11-30T12:00:00Z,UPS,T,Z,X,1.5`).errors.map(e => e.row), [2, 3]);
  assert.equal(parseOrders(`${oh}\nA,2026-11-29T00:00Z,unknown,partial,A,E,Z,X,1,2`).errors.length, 1);
});

test('SKU and order normalization, quantity valuation, ZIP comparison and orphan grouping', () => {
  const t = '2026-11-29T00:00:00Z', ship = '2026-11-30T12:00:00Z';
  const { results: [result], orphans } = run([
    `#1042,${t},voided,partial,A,a@example.com,A1B 2C3,X,3,10.00`,
    `1042,${t},voided,partial,A,a@example.com,A1B 2C3,Y,1,2.00`
  ], [
    `S1, 1042 ,${ship},UPS,T,a1b2c9, x ,2`,
    `S1,#1042,${ship},UPS,T,A1B2C9,Z,1`,
    `O1,unknown,${ship},UPS,T,10001,Y,1`, `O1,,${ship},UPS,T,10001,Z,1`
  ]);
  assert.deepEqual(result.shipped, [{ sku: 'X', ordered: 3, shipped: 2 }, { sku: 'Y', ordered: 1, shipped: 0 },
    { sku: 'Z', ordered: 0, shipped: 1 }]);
  assert.deepEqual(result.shipments, ['S1']);
  assert.deepEqual(result.issues.map(({ code, amount, skus }) => [code, amount, skus]), [
    ['PARTIAL_SHIPMENT', 533, ['X', 'Y']], ['OVER_SHIPPED', 0, ['Z']], ['SHIPPED_AFTER_CANCEL', 666, ['X', 'Z']]
  ]);
  assert.equal(orphans.length, 1);
  assert.equal(orphans[0].orderNumber, 'unknown');
  assert.equal(orphans[0].lines.length, 2);
});

test('sorts by severity, risk, then creation time', () => {
  const rows = [
    ['A', '2026-11-28', 'paid', 5], ['B', '2026-11-27', 'paid', 5],
    ['C', '2026-11-27', 'paid', 6], ['D', '2026-11-27', 'pending', 20]
  ].map(([id, day, status, price]) => `${id},${day}T00:00:00Z,${status},unfulfilled,A,a@example.com,00123,X,2,${price}`);
  const shipments = ['D'].map(id => `s${id},${id},2026-11-30T00:00:00Z,UPS,T,00123,X,1`);
  assert.deepEqual(run(rows, shipments).results.map(result => result.order.key), ['c', 'b', 'a', 'd']);
});

test('report escapes strings and neutralizes spreadsheet formulas', () => {
  const { results, orphans } = run([
    '+X,2026-11-20T00:00:00Z,paid,unfulfilled,"=Name, ""quoted""",e@example.com,10001,X,1,"1,234.50"'
  ], ['O,,2026-11-30T00:00:00Z,UPS,T,10001,X,1']);
  assert.equal(formatCents(123450), '1,234.50');
  assert.equal(formatCents(-5), '-0.05');
  assert.equal(toReportCSV(results, orphans, { '+x': { status: 'resolved', note: '@note' } }),
    'order,customer,issues,at_risk,age_hours,decision,note\r\n' +
    '\'+X,"\'=Name, ""quoted""",NOT_SHIPPED,"1,234.50",278,resolved,\'@note\r\n' +
    'orphan:O,,Shipment O has no matching order.,0.00,,pending,');
  for (const prefix of ['=', '+', '-', '@', '\t', '\r']) {
    assert.ok(toReportCSV(results, [], { '+x': { note: `${prefix}note` } }).includes(`'${prefix}note`));
  }
});

test('loads as a classic script with the same API as CommonJS', () => {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(require.resolve('./rules'), 'utf8'), context);
  assert.deepEqual(Object.keys(context.PaidNotPacked), Object.keys(rules));
  assert.equal(context.PaidNotPacked.formatCents(12), '0.12');
});

test('cancelled orders skip missing shipment issues for both paid statuses', () => {
  for (const status of ['paid', 'partially_refunded']) {
    const { results, summary } = run([
      `overdue,2026-11-28T00:00Z,${status},cancelled,A,a@example.com,10001,X,2,20`,
      `soon,2026-11-30T00:00Z,${status},cancelled,A,a@example.com,10001,X,2,20`,
      `partial,2026-11-28T00:00Z,${status},cancelled,A,a@example.com,10001,X,2,20`
    ], ['S1,partial,2026-11-30T12:00Z,UPS,T,10001,X,1']);
    const issues = Object.fromEntries(results.map(({ order, issues }) =>
      [order.key, issues.map(({ code, amount }) => [code, amount])]));
    assert.deepEqual(issues, { overdue: [], soon: [], partial: [['SHIPPED_AFTER_CANCEL', 1000]] });
    assert.equal(summary.atRisk, 1000);
  }
});

test('overlapping shipment issues keep their amounts and contribute only the larger one to risk', () => {
  for (const { total, qty, over, duplicate, atRisk } of [
    { total: '12.00', qty: 3, over: 1200, duplicate: 1200, atRisk: 1200 },
    { total: '12.00', qty: 4, over: 1600, duplicate: 1200, atRisk: 1600 },
    { total: '10.00', qty: 3, over: 999, duplicate: 1000, atRisk: 1000 }
  ]) {
    const { results: [result], summary } = run([
      `A,2026-11-28T00:00Z,paid,fulfilled,A,a@example.com,10001,X,3,${total}`
    ], [
      'S1,A,2026-11-30T12:00Z,UPS,T1,10001,X,3',
      `S2,A,2026-11-30T12:00Z,UPS,T2,10001,X,${qty}`
    ]);
    assert.deepEqual(result.issues.map(({ code, amount }) => [code, amount]),
      [['OVER_SHIPPED', over], ['DUPLICATE_SHIPMENT', duplicate]]);
    assert.equal(result.atRisk, atRisk);
    assert.equal(summary.atRisk, atRisk);
  }
});
