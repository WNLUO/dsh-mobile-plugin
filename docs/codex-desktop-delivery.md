# Optional desktop delivery receipts

The existing authenticated send and delivery routes accept an optional desktop host capability exported by `dsh-mobile-plugin/host/codex-delivery`. Installing this module alone does not start a listener or enable writes.

A host that already owns an authenticated connection provides `current`, an account-scoped `authorize`, and `submit` to `createDesktopDelivery`, and assigns the result to its context under `DESKTOP_DELIVERY`. Use a private ledger directory. Submit against the authorized peer only. Report acceptance with a native turn or queue receipt, not with a locally generated ID or an optimistic UI row. Command dispatch and hosts without this capability retain their existing routes.

Clients should keep the same client message ID across retries. The ledger reserves an ID before submission and persists the native receipt independently of later output. After an ambiguous result, a host may reconcile using positive native evidence; absence from history is not grounds to resubmit. Mark a failure as unambiguous only when no side effect occurred. Retain the ledger across host restarts. An old host acceptance record is evidence of an attempt, not a native ACK. Do not use a local chat bubble to reconcile it. No production transport is included.
