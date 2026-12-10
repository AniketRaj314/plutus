# Violet conversations

Violet discusses shared bills independently of payment collection. A topic belongs
to one contact and may be linked to one bill. A question belongs to that topic;
a payment request is a separate, explicitly authorized action. A proposal still
needs sender confirmation and owner approval of its exact version.

## User experience

- Friends can explain a new expense, send a receipt separately, ask about an
  authorized bill, switch topics and return to earlier questions. A short reply
  is interpreted against the actual delivered conversation. Ambiguous choices
  get a focused clarification rather than a forced bill menu.
- A confirmed recipient-specific explanation makes a bill available for questions
  even without a payment request. New approved proposals publish their original
  allocation for the submitting contact. No other contacts' finances, private
  owner chat or tentative explanations enter the recipient context.
- The recorded allocation and the current balance are different facts. Answering
  a share question does not authorize collection or change a balance.
- The owner receives the original question and topic, with a Review question
  button. Owner replies retain the question reference. A confirmed bill correction
  updates that question's topic and future conversational focus. It does not
  rewrite the original messages or silently move every conversation on an old bill.
- Explicit instructions to reply send only the authorized answer. The owner sees
  the actual outbound text and delivery result. Context acknowledgements leave
  the question open. Failed or uncertain answers visibly need attention; cancelled
  answers return to waiting for the owner. A substantive answer is marked answered only after delivery.
- Existing proposal reviews gain Approve and Reject controls. They use the same
  exact-version checks as typed approval. Owner answers delivered to recipients offer an
  Explain this bill control. Natural language remains available throughout.
- Failed receipt processing no longer blocks unrelated chat turns. Failed
  evidence remains visible and retryable. Unresolved evidence can still block
  financial approval when its scope is uncertain; it is never silently discarded.

## Storage and execution

`conversation_topics`, `conversation_focus` and `conversation_questions` hold
persistent associations and open questions. Input and delivery stores remain the
message evidence. A combined chronological view includes recipient inputs,
actually delivered replies, owner relays and payment requests. Drafts keep their
existing evidence and revision history. Legacy request conversations remain
readable, and their worker can finish previously accepted events.

The recipient conversation engine selects a bill from authorized shared facts,
not merely from sent requests. It validates topic/contact scope and rechecks
concurrent corrections before saving a response. Queued topic messages retain a
context signature, which is rechecked along with contact permissions at dispatch.
Changed context cancels stale delivery instead of sending an obsolete answer.

Owner tools list and inspect questions, correct associations, send authorized
answers and inspect delivery. Delivery recovery requires an explicit instruction;
uncertain retries also require acceptance of duplicate risk. Viewing or resolving
communication does not settle a receivable.

## Private diagnostics

`conversation_traces` connects recipient inbox turns and owner turns to context,
structured routing outputs, tool arguments/results and replies. Delivery traces
identify actual outcomes. Owner-only inspection exposes these records. Question
inspection lists related trace keys. Model name, prompt version and deployment
revision accompany trace entries. Old conversations cannot retroactively acquire
missing model context or tool traces.

Detailed traces expire after 30 days and are pruned by the existing worker.
Original messages, receipts and financial evidence retain their existing lifecycle.
Payloads are bounded and redact credential fields, recognizable credentials and
attachment bytes. Model private reasoning is never recorded. Trace persistence
failure does not turn a successful action into a retry. Do not export real traces
to public logs, fixtures, commits, issues or PRs. Use fully synthetic reproductions.

## Verification and rollout

Run the Node 22 build and unit/integration suite. `node scripts/eval-conversations.cjs`
is an opt-in model evaluation requiring `OPENAI_API_KEY`. It creates synthetic
in-memory records and stubs Telegram delivery. It uses paid model calls but sends
no real messages and never opens a production database. Model evaluations are
behavior checks, not a guarantee for every possible phrasing.

The additive migration imports unresolved legacy questions without guessing their
correct bill and without sending notifications or changing financial records.
Existing evidence and pending proposals remain intact. There is no automatic
history relabeling, explanation backfill or replay of old messages. Older bills
without confirmed recipient-specific explanations need owner clarification.

After an authorized deployment, verify the new tables, worker health and version,
then use an explicitly approved owner-only canary for rendered Telegram controls
and end-to-end delivery. The delivery gate and startup workers retain their
existing behavior. No live canary is part of the offline test suite.

Rollback requires stopping the new workers before changing the deployed version.
An older binary does not understand topic questions or their context signatures;
it must not dispatch queued topic deliveries. Preserve the new tables and evidence,
and use a compatible forward fix or a reviewed recovery procedure. Never drop
conversation or financial data to make an older binary start.
