# Plutus backend context

This repository contains the backend deployed from `main`. Financial amounts,
balances, scheduler status, and deployed revisions must be checked live, never
inferred from this document or a pending pull request. Keep raw transaction
evidence immutable and separate personal impact, cash flow, flex impact, and
receivables. See [v2 ledger](v2-ledger.md) for the financial model.

## Publication safety

Follow the publication-safety rules in `AGENTS.md`. Treat repository artifacts,
PR text and CI output as public. Use fully synthetic examples and fixtures;
production evidence and reconciliation notes belong only in private,
access-controlled storage. Review every outgoing commit, the full diff and PR
text before publication. Report previously published leaks privately.

## Contact and payment-request rules (approved October 30, 2026)

- One canonical contact joins retained ledger-name aliases and a verified numeric
  Telegram identity. A username is a claim-time hint, not enduring identity.
- The same private invitation flow grants recipient access by default.
  Contributor adds access to their own bilateral history. Both roles can submit
  shared purchases in either direction for owner approval.
  Existing contributors retain their role. All non-owner financial chats are private.
- Send only after Aniket explicitly asks to inform the selected people. New debt,
  preparation, or joining alone does not authorize a payment request. No recurring
  reminders or automatic delayed sending after someone accepts an invite.
- Requests are communication records, never debt or settlements. A recipient's
  payment claim is evidence for owner review. Independent transfers remain
  standalone bilateral events, not arbitrary invoice allocations.
- Canonical snapshots are rechecked before dispatch. Repayment ambiguity requires
  owner resolution or explicit selection of the net-balance basis. AI writes
  warmth only; code supplies amounts and copyable UPI `9969596700@ptyes`, followed
  by "(click on the UPI ID to copy)" outside the inline-code formatting.
- Successful sends deduplicate; ambiguous outcomes require explicit review and
  retry approval. Opt-out and permission changes invalidate existing drafts.
- Delivery is disabled by default. See [payment requests](payment-requests.md)
  for rollout, owner-only canary, recovery, and the old-code rollback restriction.

Implementation on a branch is not evidence of deployment. Do not enable delivery
or send a live canary without the separately authorized rollout action.

## Bill conversations (approved October 30, 2026)

- Conversations have persistent contact-scoped topics independent of payment
  requests. Confirmed recipient-specific bill explanations can be discussed
  without first requesting payment. The shared history includes actual delivered
  replies and owner relays. Clarify ambiguous references without forcing a menu.
  Contributors retain access to their broader bilateral tab; recipients do not.
- Explain amounts only on request, from confirmed, recipient-specific bill
  explanations. Owner discussions are private source material, linked by exact
  bill identity, never loaded into the recipient assistant. Tentative/private
  notes and other contacts' explanations are excluded. Historical chat import
  requires an exact transaction marker; missing context must not be invented.
- Notify Aniket for disputes, payment claims, unresolved questions and explicit
  relay requests. Routine supported answers and small talk do not notify him.
  Acknowledgements reflect actual delivery, not just database persistence.
- Owner notification replies carry the question reference. Correcting the bill
  updates that question's persistent association and recipient-safe facts.
  Private owner discussion remains private. An explicit request to reply sends
  the authorized answer and reports its actual text and delivery status. A
  context acknowledgement does not resolve an unanswered financial question.
  A recorded share, a collection request and a ledger change are distinct actions.
- The conversational inbox and outbox survive restarts and deduplicate updates.
  Only explicit owner approval permits retry of uncertain Telegram outcomes.
  The existing delivery gate covers these messages. No historic replies are
  replayed as notifications during migration.

## Optional amount-prefilled QR (approved October 31, 2026)

- Every newly prepared payment request retains the original amount, copyable UPI
  ID and copy hint. An additional QR image uses the same authorized snapshot.
  Generate the PNG locally, without sending financial details to a QR service.
- Send the text first. Track the QR image separately so its failure never repeats
  the text request. Replies to either message retain the same bill context.
- Recheck amount, destination and contact permissions before dispatch. QR delivery
  does not settle a debt. A saved image cannot be revoked; if the amount changes,
  explicitly tell the recipient not to use the old QR and review the request.
- Keep the UPI ID fallback for app restrictions, including gallery QR limits.
  No automatic QR backfill for previously prepared or sent requests.

## AmEx foreign-currency alerts (approved October 31, 2026)

- Accept currency codes recognised by Node 22's ICU currency catalogue and
  explicit AmEx aliases, including RM/MYR, THB/baht and PHP/peso. The catalogue
  comes from the runtime, so code coverage can change with Node/ICU updates.
- Preserve original currency and amount. Foreign alerts remain pending FX
  resolution until settled INR evidence is available. Do not infer exchange rates.
- Preserve established Indian AmEx meanings for bare dollar and yen symbols;
  Rs/Rs. denotes INR in this issuer format. Other ambiguous symbols need an ISO
  code. Decimal-point amounts accept Western and Indian comma grouping;
  unsupported or malformed amounts remain retryable, never guessed.
- Explicit Gmail evidence links to an existing raw transaction suppress duplicate
  ingestion even for statement-only records. Do not fuzzy-match statement charges
  by merchant/date/amount or overwrite their settled values.
- Before deploying this fix, reconcile the reviewed pending MYR alert to its
  existing statement charge. See [currency rollout](amex-currency-rollout.md).

## Recipient-submitted splits (approved November 11, 2026)

- Connected recipients and contributors can start a new expense in either direction,
  including during a conversation about an old request. Text, photo/image files
  and PDFs belong to a durable draft with retained evidence and version history.
- Each expense is a separate proposal. Submitted or rejected proposals never
  prevent a friend from starting another; unfinished proposals can also coexist.
  A separate conversational focus and exact reply references select the bill.
  Preserve earlier payer/date/item instructions when a receipt arrives later.
  Ask only missing questions. Split fees/discounts proportionally, using exact
  integer/rational arithmetic and showing the final paise allocation.
- Sender confirmation submits an already delivered calculation preview. Only
  explicit Aniket approval of that exact revision can change the ledger or
  bilateral balance. New evidence/edits invalidate the previous approval request.
  Neither role has direct ledger-writing privileges. The legacy contributor
  agent is read-only; all private friend messages use the same durable inbox.
- Approval records the economic expense once, with Aniket's personal share and
  zero cash flow when the sender paid. When Aniket paid, approval records the
  friend's receivable and Aniket's own share. Owner review can link an existing
  unsplit debit by ID, preserving raw evidence and replacing only its interpretation.
  A reported share with unknown full bill total creates dated economic evidence
  without a raw bank transaction or invented cash flow. It must be reconciled if
  fuller bank evidence arrives later. Repayment remains a separate event.
  Check possible duplicate purchases before approval. Foreign receipts require
  settled INR evidence; never invent conversion rates.
- Owner review includes itemisation and receipt copies. Approval/rejection and
  shared rejection notes return through a durable outbox. Do not claim delivery
  from queue persistence. Ambiguous sends need explicit duplicate-risk approval.
- Bill labels use actual expense dates and a short merchant/title, never old
  today/yesterday wording or sent_at masquerading as the purchase date. Missing
  expense dates are explicit. Resolve relative dates against the sender's message
  time in Asia/Kolkata.
- Owners can review a fixed summary of up to 25 submitted proposals, then approve
  all shown in a later turn. Every summary part must be delivered. Approval covers
  only the saved versions, skips changed/blocked/duplicate-flagged entries, and
  never includes arrivals after the summary. Summaries expire after 24 hours;
  repeat approval returns the original outcome without writing again.
- Receipts are associated only after selecting their expense. An ambiguous
  attachment stays unassigned; an explicitly targeted unresolved receipt blocks
  approval of that bill. Ignoring an unassigned receipt requires the sender's
  explicit instruction and retains the original evidence.
- See [recipient split drafts](recipient-split-drafts.md) for rollout and limits.

## AmEx email templates

- Polling, parsing and diagnostics share the exact legacy and new issuer sender
  addresses. Accept both paragraph/named-month and nested-table/DD-MM-YYYY
  transaction-update layouts. Invalid dates or conflicting fields remain retryable.
- Preserve original currencies and issuer dates. Declined-payment notices and
  security emails are not transaction events. Sender matching alone is not proof
  of email authenticity.
- A parser revision replays the existing bounded 48-hour window. Reconcile known
  manual entries through explicit Gmail evidence links first, preserving their raw
  records, interpretations and splits. Do not fuzzy-match or clear poll state.
- See [template rollout](amex-template-rollout.md) for the rollout checklist.

## Railway build dependencies (approved November 16, 2026)

- Keep runtime `NODE_ENV=production`. The Nixpacks install phase explicitly runs
  `npm ci --include=dev` so TypeScript and its declarations exist before compiling.
  Do not rely on builder defaults to install development dependencies.
- The v1.17.1 GitHub deployment failed before startup with `tsc: not found`.
  Version 1.17.2 includes the build configuration fix and the merged AmEx fix.
  Check Railway and live health before claiming either is deployed.
- Validate a clean Node 22 install and build with `NODE_ENV=production`, then run
  the tests. After merge, confirm the build logs use the explicit install command,
  the live version is correct, and enabled schedulers complete successful cycles.

## Conversation coordination and diagnostics

- New approved proposals expose the submitting contact's original allocation as
  confirmed bill context. Financial changes invalidate earlier explanations.
- Queued topic replies recheck their context and permissions at delivery. Failed
  receipt processing does not block unrelated conversations; unresolved evidence
  still blocks approval where necessary. Natural replies and optional Telegram
  controls use the same authorization and version checks.
- Private per-turn diagnostics retain supplied context, routing output, tool
  activity and delivery references for 30 days. They exclude credentials,
  attachment bytes and model private reasoning. Existing conversation evidence
  remains separate. Never publish real traces or use them as fixtures.
- See [conversation design and rollout](conversations.md) for migrations, recovery,
  owner-only debugging and opt-in synthetic model evaluations. This documents
  intended behavior; verify deployment before claiming it is live.
