Lapco V3 — Acceptance Tests //to be removed once app is built.

A. One business, one source of truth

Requirement: Departments share the same authoritative business records, while access is controlled by role.

Acceptance tests:

- A saved cashier order appears in the appropriate manager/worker queue.
- A change to an order is visible to authorized users without creating a duplicate.
- Every important change records who performed it, when, and why.
- Unauthorized staff cannot change prices, invoice totals, or refunds.
- Conflicting edits are detected rather than silently overwriting one another.

Pass condition: All authorized departments see consistent records, and unauthorized changes are rejected.

B. Separate role-based dashboards

Requirement: Each role sees the work it is responsible for.

Acceptance tests:

- CEO can oversee business activity and exceptional decisions.
- Manager can supervise orders, staff responsibilities, price changes, and refund approvals.
- Cashier can create orders, record payments, view disputes, and settle authorized resolutions.
- Workers can accept or reject assigned work and report fulfilment.
- Customers, agents, and distributors can access their permitted catalogue, prices, orders, and messages.
- A worker cannot access manager-only financial controls.

Pass condition: Each role can complete its permitted tasks without receiving unauthorized controls.

C. Reliable offline operation

Requirement: Orders and drafts must survive app closure, device restart, and loss of connectivity.

Acceptance tests:

- An offline draft remains after closing and reopening the app.
- An offline order is visibly marked as awaiting synchronization.
- Reconnecting sends queued events without duplicating orders.
- The system rejects duplicate idempotency keys.
- Device sequence numbers are validated.
- Revision conflicts are detected and handled.
- The customer can distinguish locally saved, awaiting sync, and received by Lapco.

Pass condition: No acknowledged server transaction is silently lost or duplicated.

D. Refund visibility and accountability

Requirement: Refunds must be separate, authorized payment reversals.

Acceptance tests:

- Original payment and receipt remain unchanged.
- Cashier records the complaint and proposes a refund amount.
- The refund screen shows original payment, requested amount, approved amount, actual refunded amount, and remaining refundable balance.
- Manager approves or rejects the request.
- A refund cannot exceed the remaining refundable balance.
- Every refund records the actor, approver, reason, time, and payment reference.
- Partial refunds and full refunds are supported.
- Rejected refund requests remain in the audit history.

Pass condition: Refunds are traceable, authorized, and financially correct.

E. Complete order lifecycle

Requirement: An order is not complete merely because a worker or manager accepts it.

Acceptance tests:

- Cashier creates an order as paid or credit.
- The order enters the appropriate fulfilment queue.
- Manager or assigned worker accepts or rejects it.
- Rejection returns the order to the cashier for correction.
- Fulfilment is recorded.
- Customer satisfaction is requested after supply.
- Survey status can be satisfied, dissatisfied, or awaiting response.
- Dissatisfaction creates a dispute linked to the original order and receipt.
- Staff recording a customer's response must identify themselves; they cannot impersonate the customer.

Pass condition: Every order has a traceable lifecycle from creation through fulfilment and customer feedback.

F. Real stock and customer-specific pricing

Requirement: The catalogue must reflect actual business availability and applicable prices.

Acceptance tests:

- Catalogue stock reflects recorded purchases, sales, and adjustments.
- Unavailable goods cannot be sold as available.
- Customer-specific price lists are applied correctly.
- Price changes record old price, new price, responsible manager, reason, time, and authorization source.
- Price movement is visibly classified as increased, decreased, or stable.
- Historical invoice line prices remain unchanged after later price changes.

Pass condition: Customers and staff see accurate availability and applicable prices.

G. Navigation to Lapco and inside the compound

Requirement: Customers can find the business and navigate from its entrance to the correct store.

Acceptance tests:

- Customer can request directions from their current location.
- Walking and public transport options are presented when supported.
- Arrival at the compound is distinguishable from arrival at the store.
- Internal directions identify the entrance and store.
- Navigation handles permission denial, poor connectivity, and unavailable location signals.

Pass condition: External and internal navigation work against a verified Lapco location and compound layout.

H. Permission-based location and activity tracking

Requirement: Tracking is transparent and controlled by the user.

Acceptance tests:

- Tracking begins only after the user chooses the feature and grants the required permissions.
- Walking steps, distance, and duration are recorded when supported.
- Bus movement is tracked as a journey, not counted as walking steps.
- User can pause and stop tracking.
- User can review and delete their activity history.
- Location is not exposed to staff or other customers by default.
- The app explains permission requirements and battery implications.

Pass condition: Tracking is useful, accurate within device limitations, and under user control.

I. Surveys, complaints and business replies

Requirement: Customer feedback remains connected to the relevant transaction.

Acceptance tests:

- Every survey references the original order and receipt.
- No response is recorded as awaiting response, not satisfied.
- Dissatisfaction opens a dispute for cashier investigation.
- Complaint details and proposed resolutions remain available.
- Manager can approve or reject refunds.
- Replacement, correction, partial refund, full refund, and rejected request can be recorded.
- Customers can send letters or messages and receive business replies.
- Relevant staff receive notifications without losing the permanent dispute record.

Pass condition: Complaints cannot disappear into ordinary chat or become disconnected from their orders.

---

2. Mandatory SyncEvent contract

Every synchronized business event must contain:

- id
- deviceId
- sequenceNumber
- idempotencyKey
- entityType
- entityId
- operation: create, update, or void
- payload
- createdAt
- expectedRevision

The server must enforce authentication, authorization, idempotency, device sequence validation, and revision conflict checks. Client-side validation alone is insufficient.

3. Five Lapco design principles

1. One business, one source of truth.
2. Simple outside, powerful inside.
3. Never lose a transaction.
4. Every action has accountability.
5. Customer trust comes first.

4. Release gate

A feature is not complete until:

- Its acceptance tests pass.
- Its permissions and authorization are tested.
- Its failure and offline cases are tested where relevant.
- Its audit history is verified.
- Its data survives restart and synchronization.
- Its user experience is tested on the actual supported devices.

Target: Build toward a 9/10 product standard. Do not claim that score until implementation, security review, and real-world testing justify it.