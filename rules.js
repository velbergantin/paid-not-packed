(function () {
  'use strict';

  const orderColumns = 'order_number,created_at,financial_status,fulfillment_status,customer,email,zip,sku,qty,line_total';
  const shipmentColumns = 'shipment_id,order_number,shipped_at,carrier,tracking,zip,sku,qty';
  const hour = 3600000;
  const key = value => value.trim().toLowerCase();
  const orderKey = value => key(value.trim().replace(/^#/, ''));
  const zipKey = value => value.replace(/\s/g, '').toLowerCase().slice(0, 5);

  function* records(text) {
    text = text.replace(/^\uFEFF/, '');
    let fields = [], field = '', state = '', invalid = false, raw = '', row = 1;
    for (let i = 0; i <= text.length; i++) {
      const char = text[i];
      if (state === 'quoted' && char !== undefined) {
        raw += char;
        if (char !== '"') field += char;
        else if (text[i + 1] === '"') { field += '"'; i++; }
        else state = 'closed';
      } else if (char === undefined || char === '\r' || char === '\n') {
        if (raw.trim()) yield { row, fields: [...fields, field], invalid: invalid || state === 'quoted' };
        if (char === '\r' && text[i + 1] === '\n') i++;
        fields = [];
        field = state = raw = '';
        invalid = false;
        row++;
      } else {
        raw += char;
        if (char === ',') { fields.push(field); field = state = ''; }
        else if (char === '"' && !state) state = 'quoted';
        else {
          if (char === '"' || state === 'closed') invalid = true;
          field += char;
          state = 'plain';
        }
      }
    }
  }

  function parse(text, columns, read) {
    const errors = [];
    const input = records(text);
    const header = input.next().value;
    const names = header?.fields.map(key) ?? [];
    const required = columns.split(',');
    if (!header || header.invalid || required.some(name => !names.includes(name)) || new Set(names).size !== names.length) {
      return [{ row: 1, message: 'Missing or invalid required CSV headers.' }];
    }
    for (const { row, fields, invalid } of input) {
      if (invalid || fields.length !== names.length) {
        errors.push({ row, message: 'Invalid CSV record or column count.' });
        continue;
      }
      const values = Object.fromEntries(names.map((name, i) => [name, fields[i]]));
      const message = read(values, row);
      if (message) errors.push({ row, message });
    }
    return errors;
  }

  function date(value) {
    const iso = value.trim();
    const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i.exec(iso);
    if (!parts) return NaN;
    const [, y, m, d, h, min, sec = '0'] = parts;
    const calendar = new Date(0);
    calendar.setUTCFullYear(+y, +m - 1, +d);
    if (+m < 1 || +m > 12 || calendar.getUTCDate() !== +d || +h > 23 || +min > 59 || +sec > 59) return NaN;
    return Date.parse(iso);
  }

  function quantity(value) {
    const qty = Number(value);
    return /^\d+$/.test(value.trim()) && Number.isSafeInteger(qty) && qty > 0 ? qty : NaN;
  }

  function money(value) {
    const parts = /^(-?)(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?$/.exec(value.trim());
    if (!parts) return NaN;
    const [, sign, whole, fraction = ''] = parts;
    const cents = Number(sign + whole.replace(/,/g, '') + fraction.padEnd(2, '0'));
    return Number.isSafeInteger(cents) ? cents : NaN;
  }

  function parseOrders(text) {
    const byKey = new Map();
    const errors = parse(text, orderColumns, (v, row) => {
      const number = v.order_number.trim();
      const fields = {
        createdAt: date(v.created_at), financialStatus: key(v.financial_status),
        fulfillmentStatus: key(v.fulfillment_status), customer: v.customer, email: v.email, zip: v.zip
      };
      const qty = quantity(v.qty), lineTotal = money(v.line_total), id = orderKey(number);
      if (!id || !key(v.sku) || !Number.isFinite(fields.createdAt) || !Number.isFinite(qty) || !Number.isFinite(lineTotal) ||
          !['paid', 'partially_refunded', 'refunded', 'voided', 'pending'].includes(fields.financialStatus) ||
          !['unfulfilled', 'partial', 'fulfilled', 'cancelled'].includes(fields.fulfillmentStatus)) return 'Invalid order field.';
      let order = byKey.get(id);
      if (order && Object.keys(fields).some(name => fields[name] !== order[name])) return `Conflicting fields for order ${number}.`;
      if (!order) {
        order = { number, key: id, row, ...fields, lines: [], total: 0 };
        byKey.set(id, order);
      }
      order.lines.push({ sku: v.sku.trim(), qty, lineTotal });
      order.total += lineTotal;
    });
    return { orders: [...byKey.values()], errors };
  }

  function parseShipments(text) {
    const shipments = [];
    const errors = parse(text, shipmentColumns, (v, row) => {
      const id = v.shipment_id.trim(), qty = quantity(v.qty), shippedAt = date(v.shipped_at);
      if (!id || !key(v.sku) || !Number.isFinite(qty) || !Number.isFinite(shippedAt)) return 'Invalid shipment field.';
      shipments.push({ row, id, orderKey: orderKey(v.order_number), orderNumber: v.order_number.trim(),
        shippedAt, carrier: v.carrier, tracking: v.tracking, zip: v.zip, sku: v.sku.trim(), qty });
    });
    return { shipments, errors };
  }

  function reconcile(orders, shipments, { now, slaHours = 48 }) {
    const byOrder = new Map(orders.map(order => [order.key, []]));
    const orphanGroups = new Map();
    for (const line of shipments) {
      if (line.orderKey && byOrder.has(line.orderKey)) byOrder.get(line.orderKey).push(line);
      else {
        if (!orphanGroups.has(line.id)) orphanGroups.set(line.id, {
          shipmentId: line.id, orderNumber: line.orderNumber, lines: [],
          message: `Shipment ${line.id} has no matching order${line.orderNumber ? ` for ${line.orderNumber}` : ''}.`
        });
        orphanGroups.get(line.id).lines.push(line);
      }
    }
    const orphans = [...orphanGroups.values()];
    const summary = { orders: orders.length, flagged: 0, clean: 0, notShipped: 0, partial: 0,
      overShipped: 0, duplicates: 0, afterCancel: 0, drift: 0, orphans: orphans.length, atRisk: 0, oldestUnshippedHours: 0 };
    const counters = { NOT_SHIPPED: 'notShipped', PARTIAL_SHIPMENT: 'partial', OVER_SHIPPED: 'overShipped',
      DUPLICATE_SHIPMENT: 'duplicates', SHIPPED_AFTER_CANCEL: 'afterCancel', STATUS_DRIFT: 'drift' };
    const results = orders.map(order => {
      const age = (new Date(now).getTime() - order.createdAt) / hour;
      const ageHours = Math.floor(age);
      const lines = byOrder.get(order.key), perSku = new Map(), perShipment = new Map(), issues = [];
      function skuRecord(sku) {
        const id = key(sku);
        if (!perSku.has(id)) perSku.set(id, { sku, ordered: 0, shipped: 0, lines: [], total: 0 });
        return perSku.get(id);
      }
      for (const line of order.lines) {
        const item = skuRecord(line.sku);
        item.ordered += line.qty;
        item.total += line.lineTotal;
        item.lines.push(line);
      }
      for (const line of lines) {
        skuRecord(line.sku).shipped += line.qty;
        if (!perShipment.has(line.id)) perShipment.set(line.id, new Map());
        const counts = perShipment.get(line.id), id = key(line.sku);
        counts.set(id, (counts.get(id) ?? 0) + line.qty);
      }
      const items = [...perSku.values()];
      const missing = items.filter(item => item.shipped < item.ordered);
      const extra = items.filter(item => item.shipped > item.ordered);
      const sent = items.filter(item => item.shipped > 0);
      const value = (item, qty) => {
        let cents = 0;
        for (const line of item.lines) {
          const count = Math.min(qty, line.qty);
          cents += Math.floor(line.lineTotal / line.qty) * count;
          qty -= count;
        }
        return cents + qty * (item.ordered ? Math.floor(item.total / item.ordered) : 0);
      };
      function issue(code, severity, description, affected, amount = 0) {
        const detail = affected.map(item => `${item.sku} (${item.ordered} ordered, ${item.shipped} shipped)`).join(', ');
        issues.push({ code, severity, message: `Order ${order.number} is ${ageHours} hours old. ${description} ${detail}.`,
          amount, skus: affected.map(item => item.sku) });
        if (counters[code]) summary[counters[code]]++;
      }
      const cancelled = order.fulfillmentStatus === 'cancelled';
      if (!lines.length && ['paid', 'partially_refunded'].includes(order.financialStatus)) {
        summary.oldestUnshippedHours = Math.max(summary.oldestUnshippedHours, ageHours);
        if (!cancelled && age > slaHours) issue('NOT_SHIPPED', 'high', 'This paid order is overdue and has no shipment.', missing, order.total);
        else if (!cancelled && age < slaHours && age > slaHours / 2) issue('LATE_SOON', 'medium', 'This paid order is approaching its shipping deadline.', missing);
      }
      if (!cancelled && sent.some(item => item.ordered > 0) && missing.length && age > slaHours) {
        issue('PARTIAL_SHIPMENT', 'medium', 'Some ordered units are still missing.', missing,
          missing.reduce((sum, item) => sum + value(item, item.ordered) - value(item, item.shipped), 0));
      }
      if (extra.length) issue('OVER_SHIPPED', 'high', 'The warehouse shipped extra units.', extra,
        extra.reduce((sum, item) => sum + value(item, item.shipped) - value(item, item.ordered), 0));
      const ordered = items.filter(item => item.ordered > 0);
      const copies = [...perShipment.values()].filter(counts => ordered.every(item => (counts.get(key(item.sku)) ?? 0) >= item.ordered)).length;
      if (copies > 1) issue('DUPLICATE_SHIPMENT', 'high', `${copies} shipments each cover the entire order.`, ordered, (copies - 1) * order.total);
      if (lines.length && (['refunded', 'voided'].includes(order.financialStatus) || cancelled)) {
        issue('SHIPPED_AFTER_CANCEL', 'high', 'The warehouse shipped units on a refunded, voided, or cancelled order.', sent,
          Math.min(order.total, sent.reduce((sum, item) => sum + value(item, item.shipped), 0)));
      }
      if ((order.fulfillmentStatus === 'fulfilled' && missing.length) || (order.fulfillmentStatus === 'unfulfilled' && !missing.length)) {
        issue('STATUS_DRIFT', 'medium', 'Shopify’s fulfillment status differs from the warehouse shipments.', items);
      }
      const wrongZip = new Set(lines.filter(line => zipKey(line.zip) !== zipKey(order.zip)).map(line => key(line.sku)));
      if (wrongZip.size) issue('ZIP_MISMATCH', 'medium', 'A shipment ZIP differs from the order ZIP.', items.filter(item => wrongZip.has(key(item.sku))));
      const overShipped = issues.find(item => item.code === 'OVER_SHIPPED');
      const duplicate = issues.find(item => item.code === 'DUPLICATE_SHIPMENT');
      // When both issues cover extra units, use the larger amount to count those units once.
      const overlap = overShipped && duplicate
        ? Math.min(overShipped.amount, duplicate.amount) : 0;
      const atRisk = issues.reduce((sum, item) => sum + item.amount, 0) - overlap;
      summary[issues.length ? 'flagged' : 'clean']++;
      summary.atRisk += atRisk;
      return { order, shipped: items.map(({ sku, ordered, shipped }) => ({ sku, ordered, shipped })),
        shipments: [...perShipment.keys()], issues, atRisk, ageHours };
    });
    const high = result => result.issues.some(issue => issue.severity === 'high');
    results.sort((a, b) => high(b) - high(a) || b.atRisk - a.atRisk || a.order.createdAt - b.order.createdAt);
    return { results, orphans, summary };
  }

  function formatCents(cents) {
    const digits = String(Math.abs(cents)).padStart(3, '0');
    return `${cents < 0 ? '-' : ''}${digits.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${digits.slice(-2)}`;
  }

  function toReportCSV(results, orphans, decisions = {}) {
    function cell(value) {
      let text = String(value);
      if (/^[=+\-@\t\r]/.test(text)) text = "'" + text;
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    }
    const rows = ['order,customer,issues,at_risk,age_hours,decision,note'];
    function add(cells, id) {
      const decision = Object.hasOwn(decisions, id) ? decisions[id] : undefined;
      rows.push([...cells, decision?.status ?? 'pending', decision?.note ?? ''].map(cell).join(','));
    }
    for (const result of results) {
      if (result.issues.length) add([result.order.number, result.order.customer,
        result.issues.map(issue => issue.code).join('; '), formatCents(result.atRisk), result.ageHours], result.order.key);
    }
    for (const orphan of orphans) {
      const id = `orphan:${orphan.shipmentId}`;
      add([id, '', orphan.message, '0.00', ''], id);
    }
    return rows.join('\r\n');
  }

  const SAMPLE_NOW = '2026-12-01T09:00:00-05:00';
  const cedar = 'CNDL-CEDAR-8OZ', amber = 'CNDL-AMBER-8OZ', tray = 'TRAY-OAK-SM';
  const sample = [
    ['2026-11-26', 'paid', 'unfulfilled', 'Maya Chen', [[cedar, 2, '48.00'], [tray, 1, '32.00']], []],
    ['2026-11-28', 'partially_refunded', 'unfulfilled', 'Nora Patel', [[amber, 1, '26.00']], []],
    ['2026-11-30', 'paid', 'unfulfilled', 'Luis Rivera', [[cedar, 1, '24.00']], []],
    ['2026-11-28', 'paid', 'partial', 'Emma Brooks', [[cedar, 2, '48.00'], [tray, 1, '32.00']], [[cedar, 1]]],
    ['2026-11-29', 'paid', 'fulfilled', 'Noah Reed', [[amber, 1, '26.00']], [[amber, 2]]],
    ['2026-11-29', 'paid', 'fulfilled', 'Ava Stone', [[tray, 1, '32.00']], [[tray, 1], [tray, 1, 'B']]],
    ['2026-11-29', 'refunded', 'cancelled', 'Owen Park', [[cedar, 1, '24.00'], [tray, 1, '32.00']], [[cedar, 1]]],
    ['2026-11-30', 'paid', 'unfulfilled', 'Zoe Bell', [[amber, 1, '26.00']], [[amber, 1]]],
    ['2026-11-30', 'paid', 'fulfilled', 'Eli James', [[tray, 1, '32.00']], [[tray, 1, '', '10002']]],
    ['2026-11-25', 'pending', 'unfulfilled', 'Ivy Wilson', [[cedar, 1, '24.00']], []],
    ...['Liam Green', 'Mia Davis', 'Leo Scott', 'Ella King', 'Jack Wood', 'Aria Hill', 'Theo Adams', 'Isla Young'].map((name, i) => {
      const sku = i % 2 ? amber : cedar;
      const lines = [[sku, 1, i % 2 ? '26.00' : '24.00'], [tray, 1, '32.00']];
      return ['2026-11-29', 'paid', 'fulfilled', name, lines, [[sku, 1], [tray, 1]]];
    })
  ];
  const SAMPLE_ORDERS_CSV = [orderColumns, ...sample.flatMap(([day, financial, fulfillment, name, lines], i) =>
    lines.map(line => [`#${1042 + i}`, `${day}T06:00:00-05:00`, financial, fulfillment, name,
      `${name.toLowerCase().replace(' ', '.')}@example.com`, '10001', ...line].join(','))),
  '#1099,invalid,paid,unfulfilled,Sam Lane,sam.lane@example.com,10001,CNDL-CEDAR-8OZ,1,24.00'].join('\n');
  const SAMPLE_SHIPMENTS_CSV = [shipmentColumns, ...sample.flatMap(([, , , , , lines], i) =>
    lines.map(([sku, qty, suffix = '', zip = '10001']) => [`S${1042 + i}${suffix}`, 1042 + i,
      '2026-11-30T12:00:00-05:00', 'UPS', `1Z000000000000${1042 + i}${suffix}`, zip, sku, qty].join(','))),
  'S1100,,2026-11-30T12:00:00-05:00,UPS,1Z0000000000001100,10003,CNDL-AMBER-8OZ,1',
  'S1101,1042,2026-11-30T12:00:00-05:00,UPS,1Z0000000000001101,10001,CNDL-CEDAR-8OZ,0'].join('\n');

  const api = { parseOrders, parseShipments, reconcile, formatCents, toReportCSV,
    SAMPLE_NOW, SAMPLE_ORDERS_CSV, SAMPLE_SHIPMENTS_CSV };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else globalThis.PaidNotPacked = api;
})();
