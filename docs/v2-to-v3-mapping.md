# V2 to V3 data mapping

Based on the uploaded V2 HTML source:

| V2 field / collection | V3 destination |
|---|---|
| `D.cur` | `BusinessState.currency` |
| `D.items[]` | `products[]` |
| `D.inv[]` | `invoices[]` |
| invoice `lines[]` | `Invoice.lines[]` |
| invoice `pays[]` | normalized `payments[]` |
| `D.buys[]` | `purchases[]` |
| `D.adj[]` | `adjustments[]` |
| `D.next` | invoice numbering settings (to be added to business settings) |
| `D.biz`, `D.sub`, `D.uncle` | business profile / report-sharing settings |

## Migration safety

- Preserve original IDs where valid.
- Convert V2 major-unit currency values into integer minor units.
- Validate every date, amount, product reference, invoice line and payment.
- Do not silently convert malformed values to zero.
- Do not import a partial backup as if it were complete.
- Generate an import report and require confirmation before applying.
- Keep the V2 backup untouched for rollback.
