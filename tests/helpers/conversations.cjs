require("ts-node/register");
const Database = require("better-sqlite3");
const { runMigrations } = require("../../src/db/schema");
const { createEnvelopeEntry } = require("../../src/db/v2-queries");
const {
  createContactInvite,
  claimTelegramContributorInvite,
} = require("../../src/telegram/access");
const { insertAgentMessage } = require("../../src/db/queries");
const {
  getBillContext,
  saveBillExplanation,
} = require("../../src/payments/bill-context");
const owner = () => ({
  role: "owner",
  actor: "fixture-owner",
  source: "telegram",
  request_id: "synthetic-turn",
});
function fixture(t) {
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  runMigrations(db);
  const env = {
    PAYMENT_REQUEST_DELIVERY_ENABLED: "true",
    TELEGRAM_OWNER_USER_ID: "401",
    TELEGRAM_CHAT_ID: "-4401",
    TELEGRAM_THREAD_ID: "17",
    TELEGRAM_WEBHOOK_SECRET: "synthetic-webhook",
    PAYMENT_REQUEST_UPI_ID: "sample.fixture@bank",
  };
  const previous = Object.fromEntries(
    Object.keys(env).map((k) => [k, process.env[k]]),
  );
  Object.assign(process.env, env);
  const close = () => {
    db.close();
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  if (t) t.after(close);
  const invite = createContactInvite(db, {
    name: "Casey Example",
    role: "recipient",
    created_by: "fixture-owner",
  });
  const person = claimTelegramContributorInvite(db, {
    claim_token: invite.claim_token,
    telegram_user_id: "402",
    owner_telegram_user_id: "401",
  }).contributor;
  let msg = 9000;
  const sent = [];
  const send = async (chat, text, options) => {
    sent.push({ chat, text, options, id: ++msg });
    return msg;
  };
  return { db, person, sent, send, close };
}
function bill(
  f,
  label = "Cedar workshop",
  explanation = "Your recorded workshop share was INR 186.40. Materials were INR 140.00 and venue fees INR 46.40. This is the original allocation, not a current outstanding balance.",
) {
  const entry = createEnvelopeEntry(f.db, {
    funding_month: "2032-02",
    spend_month: "2032-02",
    treatment: "split",
    gross_amount_inr: 372.8,
    personal_impact: 186.4,
    cashflow_impact: 372.8,
    receivable_amount: 186.4,
    state: "actual",
    merchant_clean: label,
    occurred_at: "2032-02-13",
    created_by: "fixture-owner",
  });
  const saved = insertAgentMessage(f.db, {
    role: "user",
    content:
      "The workshop was a shared craft class. Publish only this participant allocation.",
    interface: "telegram",
  });
  const context = { ...owner(), owner_message_id: saved.id };
  getBillContext(f.db, entry.id, context);
  saveBillExplanation(
    f.db,
    {
      reference_id: entry.id,
      contact_id: f.person.contact_id,
      explanation,
      state: "confirmed",
      source_message_ids: [saved.id],
    },
    context,
  );
  return { id: entry.id, bill_id: `entry:${entry.id}` };
}
const answer = (overrides = {}) => ({
  route: "chat",
  request_id: null,
  topic_id: null,
  bill_id: null,
  intent: "none",
  reply_kind: "acknowledgement",
  reply: "You are welcome.",
  draft_action: "status",
  draft: null,
  ...overrides,
});
async function incoming(f, id, text, respond, extra = {}) {
  const {
    acceptSplitMessage,
    processSplitInbox,
  } = require("../../src/payments/split-conversation");
  const { deliverSplitMessages } = require("../../src/payments/split-outbox");
  acceptSplitMessage(f.db, {
    userId: "402",
    chatId: "402",
    messageId: id,
    text,
    ...extra,
  });
  await processSplitInbox(f.db, { answer: respond, send: f.send });
  await deliverSplitMessages(f.db, { send: f.send });
}
module.exports = { fixture, bill, answer, incoming, owner };
