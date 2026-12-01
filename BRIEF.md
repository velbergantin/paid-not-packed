# Back-end brief: order vs fulfillment reconciliation rules

Goal: a pure rules engine for a static, offline browser demo called **Paid, Not Packed**. It compares a Shopify order export with a 3PL/warehouse shipment export and finds paid orders that never shipped, shipments that should not have happened, and partial or duplicate shipments, with the money at risk.

Write `rules.js` and `rules.test.js` in this folder. Nothing else (the UI is written separately). No dependencies, no build step, no network. Do not read `.env` or credential files. Do not read outside this folder. Do not commit.

`rules.js` must load as a classic `<script>` from file:// (sets `globalThis.PaidNotPacked`) and via `require` in Node (`module.exports`). Take the smallest code that is correct. Deterministic: no `Date.now()`; time comes from the `now` argument. All money in integer cents; never compare floats.

## Inputs (two CSVs)
Shared CSV rules: header order- and case-insensitive; quoted fields (commas, doubled quotes, newlines), CRLF, BOM, blank lines. Wrong column count, invalid date, invalid money or bad enum = row error, excluded, never guessed. Missing required header: one error with row 1, nothing parsed. `row` is the 1-based CSV record number (header = 1). Money accepts `1,234.50` when quoted, max 2 decimals.

1. Orders: `order_number,created_at,financial_status,fulfillment_status,customer,email,zip,sku,qty,line_total`
   - One row per order line. `order_number` like `#1042` (normalize: trim, drop leading `#`, case-insensitive).
   - `financial_status`: `paid, partially_refunded, refunded, voided, pending` (case-insensitive).
   - `fulfillment_status`: `unfulfilled, partial, fulfilled, cancelled`.
   - `created_at` ISO 8601 with offset or `Z`. `qty` positive integer.
2. Shipments: `shipment_id,order_number,shipped_at,carrier,tracking,zip,sku,qty`
   - One row per shipped line. `order_number` may be empty or unknown (orphan).

## API
- `parseOrders(text)` -> `{ orders, errors }`. Groups lines by normalized order number into `{ number (as displayed, e.g. "#1042"), key, row (first row), createdAt (ms), financialStatus, fulfillmentStatus, customer, email, zip, lines: [{ sku, qty, lineTotal }], total (cents) }`. Rows of the same order with conflicting header fields (created_at, statuses, customer, email, zip) = row error on the later row.
- `parseShipments(text)` -> `{ shipments, errors }`. Shipment line: `{ row, id, orderKey, orderNumber, shippedAt, carrier, tracking, zip, sku, qty }`.
- `reconcile(orders, shipments, { now, slaHours = 48 })` -> `{ results, orphans, summary }`.
  - Compare per order, per SKU: ordered qty vs shipped qty (sum over shipment lines for that order key and SKU). SKU compare is case-insensitive and trimmed.
  - Issue codes (each `{ code, severity: 'high'|'medium', message, amount (cents at risk), skus }`); messages are plain English for a store owner and include order number, SKUs, quantities, hours:
    - `NOT_SHIPPED` (high): order `paid` or `partially_refunded`, nothing shipped, older than `slaHours`. Amount = order total.
    - `LATE_SOON` (medium): same but younger than `slaHours` and older than `slaHours / 2`. Amount 0.
    - `PARTIAL_SHIPMENT` (medium): some SKUs/qty shipped, some missing, order older than `slaHours`. Amount = value of missing units (line_total / qty per unit, integer division rounding down is fine but must be consistent).
    - `OVER_SHIPPED` (high): shipped qty for a SKU above ordered qty, or a SKU shipped that was not ordered. Amount = value of the extra units (0 for SKUs not on the order, but list them).
    - `DUPLICATE_SHIPMENT` (high): two or more distinct `shipment_id`s fully cover the same order (each one alone ships every ordered unit). Amount = order total for each extra copy.
    - `SHIPPED_AFTER_CANCEL` (high): order `refunded`, `voided` or fulfillment `cancelled`, but has any shipment. Amount = value of shipped units (capped at order total).
    - `STATUS_DRIFT` (medium): Shopify says `fulfilled` but nothing or only part shipped, or says `unfulfilled` but everything shipped. Amount 0.
    - `ZIP_MISMATCH` (medium): a shipment zip differs from the order zip (compare first 5 characters, ignore spaces and case). Amount 0.
  - Pending orders (`financial_status = pending`) are never flagged NOT_SHIPPED.
  - `results`: one per order, sorted by: has a high issue first, then amount at risk desc, then createdAt asc. Each `{ order, shipped: [{ sku, ordered, shipped }], shipments: [ids], issues, atRisk (cents), ageHours (integer) }`.
  - `orphans`: shipments whose order key matches no order (or is empty), grouped by shipment_id: `{ shipmentId, orderNumber, lines, message }`.
  - `summary`: `{ orders, flagged, clean, notShipped, partial, overShipped, duplicates, afterCancel, drift, orphans, atRisk (cents total), oldestUnshippedHours }`.
- `formatCents(cents)` -> `"1,234.50"`.
- `toReportCSV(results, orphans, decisions)` -> CSV of flagged orders then orphans: `order,customer,issues,at_risk,age_hours,decision,note`. Orphans use `order` = shipment id prefixed `orphan:`. `decisions` is `{ [key]: { status: 'resent'|'refunded'|'resolved'|'ignored', note } }`, default `pending`. Escape correctly and neutralise spreadsheet formula injection (cells starting with = + - @ tab or CR get a leading `'`).
- `SAMPLE_NOW` = `2026-12-01T09:00:00-05:00`.
- `SAMPLE_ORDERS_CSV` and `SAMPLE_SHIPMENTS_CSV`: a fictional DTC candle and home-goods store "Ember & Oak" (`@example.com` emails, realistic SKUs like `CNDL-CEDAR-8OZ`, USD). About 18 orders (about 30 lines). Must produce at least: 2 NOT_SHIPPED (one 4+ days old), 1 LATE_SOON, 1 PARTIAL_SHIPMENT, 1 OVER_SHIPPED, 1 DUPLICATE_SHIPMENT, 1 SHIPPED_AFTER_CANCEL, 1 STATUS_DRIFT, 1 ZIP_MISMATCH, 1 orphan shipment, 1 pending order that is not flagged, 8 or more clean orders, and 1 bad row in each file so the error path shows.

## Verify
`node --test` passes. Cover: every issue code and its amount, SLA edges, pending exclusion, order-number normalization (`#1042` vs `1042`), SKU case, conflicting order rows, orphans, CSV edge cases, injection escaping, deterministic sort, and the exact `summary` for the samples with `SAMPLE_NOW`.
