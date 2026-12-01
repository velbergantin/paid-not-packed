# Paid, Not Packed

**Find the Shopify orders your warehouse never shipped.**

A portfolio demo for Shopify stores that use a 3PL or warehouse app. Every morning an n8n workflow compares Shopify orders with 3PL shipments, SKU by SKU, and lists paid orders that never shipped, partial and duplicate shipments, parcels sent after a refund, and the dollars at risk.

**Live demo:** https://velbergantin.github.io/paid-not-packed/ · The store, customers and orders are all fictional.

![Paid, Not Packed demo](portfolio/02_demo_desktop.png)

## Why this exists
Order connectors fail without telling anyone. An order gets filtered out by payment status or by the sync's start date. Products may be unlinked, or a fraud hold stops the order before it reaches the warehouse. Fulfillment status can also drift between Shopify and the 3PL. Store owners usually find out from a "where is my order?" email or a chargeback.

## The eight checks
| Flag | Means | Money at risk |
|---|---|---|
| Not shipped | Paid more than 48h ago, nothing shipped | Order total |
| Late soon | Paid 24-48h ago, nothing shipped | – |
| Partial | Some units still missing after 48h | Missing units |
| Over-shipped | More units than ordered, or a SKU that wasn't ordered | Extra units |
| Duplicate | Two shipments each cover the full order | Order total per extra |
| After cancel | Refunded, voided or cancelled, but it shipped | Shipped units |
| Status drift | Shopify's fulfillment status disagrees with the warehouse | – |
| ZIP mismatch | Shipped to a different ZIP than the order | – |

Shipments that match no order are listed separately. Pending orders are never flagged as not shipped.

## How it runs in production
[`n8n/paid-not-packed-workflow.json`](n8n/paid-not-packed-workflow.json) has 9 nodes and passes n8n-mcp validation: Schedule (8 AM) → Set window (14 days) → Shopify orders + 3PL shipments (HTTP) → Merge → Code → IF flagged → Slack digest + Google Sheets order log.

The Code node embeds this repo's `rules.js` without changes, so the workflow and the demo give the same answers. Before you import it, replace every `REPLACE_ME` credential and `REPLACE_WITH_SHEET_ID`, then point the HTTP node at your 3PL. The workflow only reads data. It never cancels, refunds or re-ships an order. The Sheet's decision column belongs to you, and the workflow never writes to it.

## Files
- `index.html`: the page and demo. It has no build step.
- `rules.js`: parses the CSVs, reconciles orders and shipments, and exports the list. It works in the browser and in Node.
- `rules.test.js`: run with `node --test`.
- `n8n/paid-not-packed-workflow.json`: the workflow, ready to import.

## Sources
- [Celigo: Shopify order flow errors and fixes](https://docs.celigo.com/hc/en-us/articles/49643831781531)
- [Pipe17: why orders don't reach your 3PL](https://pipe17.com/blog/orders-not-reaching-3pl/)
- [Shopify Community: tracking unfulfilled orders](https://community.shopify.com/t/how-do-you-keep-track-of-unfulfilled-orders-and-failed-payments/630899)
