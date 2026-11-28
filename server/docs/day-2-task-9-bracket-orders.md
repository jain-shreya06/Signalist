# Day 2 — Task 9: Bracket Orders

## Supported structure

A bracket is a paper-only group with one BUY LIMIT entry, one SELL LIMIT take-profit child, and one SELL STOP_LOSS child. The three persisted orders share a stable `bracketId`; the entry stores both child IDs, and each child stores the entry ID and the other child as its OCO peer. A unique `{ bracketId, bracketRole }` index and model validation constrain the role-specific relationships. All records use the authenticated session owner and canonical NSE/BSE instrument identity.

The entry and both children use the same positive whole-share quantity. The entry and take-profit prices are integer paise, the stop price is an integer-paise trigger threshold, and the request requires `stopPricePaise < entryLimitPricePaise < takeProfitPricePaise`. BigInt-backed notional validation rejects unsafe arithmetic. A valid symbol is not proof of official listing or eligibility.

## Lifecycle and API

- `POST /api/orders/brackets` creates the parent, both linked children, the entry cash reservation, and the completed idempotency record within the existing transaction architecture.
- `GET /api/orders/brackets/:bracketId` returns the three user-scoped orders; `GET /api/orders` includes the individual orders and their relationship metadata.
- `DELETE /api/orders/:orderId` on a pending entry conditionally cancels the entry and both inactive children. Children cannot be cancelled independently.
- On lazy expiry processing, expiry of the pending entry conditionally expires both inactive children in the same transaction. A mismatch or concurrent state change fails closed and aborts the transaction.
- Parent cancellation and expiry are the supported terminal paths for this milestone. Model validation rejects `FILLED` and `REJECTED` bracket entries; no parent rejection cascade or execution workflow is supported.
- The entry's idempotency key fingerprints the canonical instrument, side, quantity, all three prices, and expiry. Same-request replays return the original group; changed terms conflict. Known aborts are made retryable; uncertain commits remain fail-closed and are not automatically retried.

The entry reserves cash at its LIMIT price only. The child orders reserve no cash or shares, so their creation cannot double-reserve the entry quantity. Parent cancellation/expiry releases the entry reservation only after its conditional transition succeeds. No share reservation is made for inactive exits.

## Explicit limitations

Parent fills and rejection are not supported yet. The shared order lifecycle does not execute LIMIT orders or activate bracket children after a genuine parent fill, and model validation prevents a bracket entry from being represented as `FILLED` or `REJECTED`. Children therefore remain `PENDING` and inactive; they are not trigger-eligible and cannot fill through the supported lifecycle. Parent cancellation and expiry are the supported terminal paths. No price monitoring, execution, fill fabrication, or automatic state transition is performed.

Automatic execution, child activation, and operational OCO are **not implemented**: there is no child activation workflow, no conditional winner/loser transition, and no competing-exit concurrency guarantee. Since children stay inactive, the application does not permit either exit to execute. The model also rejects fill/partial-fill states for inactive bracket children.

Partial-fill adjustment and remaining-quantity management are not implemented. Both exits are recorded at the full requested quantity and stay inactive; there is no claim that their quantities are reconciled to a partial parent fill. SELL-entry brackets are rejected because safe short-position exposure and BUY-exit reservations are unsupported.

## Tests and verification

Focused Task 9 coverage is in `tests/limit-order-domain.test.ts`, `tests/limit-order-service.test.ts`, `tests/limit-order-route.test.ts`, and `tests/limit-orders-client.test.ts`. Tests cover canonical request validation, relationship consistency, owner scoping, linked order creation, entry-only reservation, idempotent replay/conflict, known abort and uncertain-commit behavior, cancellation/expiry of both children, unsupported variants, and client display/relationship parsing.

Verification results: focused domain/service/route/client tests **76 passed, 0 failed**; full `npm test` **580 passed, 0 failed**; integration guard **35 passed, 0 failed**; `npm run typecheck`, `npm run lint`, `npm run build`, and the requested read-only `git diff --check` all succeeded. The build emitted Node.js `DEP0205` (`module.register()` deprecation); diff check reported existing LF-to-CRLF working-copy notices and no whitespace errors.

The code uses the existing MongoDB transaction/session and idempotency mechanisms, but the tests use injected persistence and do not establish real MongoDB transaction behavior. No production database or live provider was used. No state-changing Git operations were performed.