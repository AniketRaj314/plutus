require("ts-node/register");
const test = require("node:test");
const assert = require("node:assert/strict");
const Database = require("better-sqlite3");
const { runMigrations } = require("../src/db/schema");
const {
  createContactInvite,
  claimTelegramContributorInvite,
} = require("../src/telegram/access");
const {
  saveSplit,
  activeSplit,
  submitSplit,
  reviewSplit,
  inspectSplit,
  splitPreview,
} = require("../src/payments/split-drafts");
const {
  acceptSplitMessage,
  processSplitInbox,
} = require("../src/payments/split-conversation");
const {
  deliverSplitMessages,
  queueSplitMessage,
  ownerSplitReference,
} = require("../src/payments/split-outbox");
const {
  prepareSplitReviewBatch,
  inspectSplitReviewBatch,
  approveSplitReviewBatch,
  ownerSplitBatchReference,
} = require("../src/payments/split-review-queue");
const { handleTelegramUpdate } = require("../src/telegram/bot");
const { getCounterpartyBalance } = require("../src/db/v2-queries");
const owner = {
  role: "owner",
  actor: "telegram:111",
  source: "telegram",
  request_id: "synthetic-review",
};
const approval = { ...owner, request_id: "synthetic-approval" };
// Fully synthetic identities, amounts, dates, receipt bytes and descriptions.
const data = (n = 1) => ({
  title: `Workshop materials ${n}`,
  date: "2034-06-12",
  currency: "INR",
  payer: "aniket",
  amount_basis: "owed_share",
  total_paise: 17341 + n * 100,
  receipt_reference: null,
  items: [],
  adjustments: [],
  unresolved: [],
});
const photo = (n) => ({
  data_url: `data:image/png;base64,${Buffer.from(`synthetic receipt ${n}`).toString("base64")}`,
});
function fixture(t) {
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  runMigrations(db);
  const env = {
    PAYMENT_REQUEST_DELIVERY_ENABLED: "true",
    TELEGRAM_OWNER_USER_ID: "111",
    TELEGRAM_CHAT_ID: "-100",
    TELEGRAM_THREAD_ID: "7",
    TELEGRAM_WEBHOOK_SECRET: "synthetic-secret",
  };
  const prev = Object.fromEntries(
    Object.keys(env).map((k) => [k, process.env[k]]),
  );
  Object.assign(process.env, env);
  t.after(() => {
    db.close();
    for (const [k, v] of Object.entries(prev))
      v === undefined ? delete process.env[k] : (process.env[k] = v);
  });
  const connect = (name, user) =>
    claimTelegramContributorInvite(db, {
      claim_token: createContactInvite(db, {
        name,
        role: "contributor",
        created_by: "synthetic-owner",
      }).claim_token,
      telegram_user_id: user,
      owner_telegram_user_id: "111",
    }).contributor;
  const person = connect("Avery", "222"),
    other = connect("Blair", "333");
  let sequence = 900;
  const sent = [];
  const transport = {
    send: async (chat, text) => {
      const id = ++sequence;
      sent.push({ chat, text, id });
      return id;
    },
    sendMedia: async (row, media) => {
      const id = ++sequence;
      sent.push({ chat: row.chat_id, media, id });
      return id;
    },
  };
  return { db, person, other, sent, transport };
}
const row = (f, id) =>
  f.db.prepare("SELECT * FROM split_drafts WHERE id=?").get(id);
const noLedger = (f) =>
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM envelope_entries").get().n,
    0,
  );
async function submitted(f, n = 1, user = "222", value = data(n)) {
  const d = saveSplit(f.db, user, value, false, { id: null });
  queueSplitMessage(f.db, {
    userId: user,
    audience: "recipient",
    draft: d,
    key: `preview:synthetic:${d.id}:${d.revision}`,
    text: splitPreview(d),
  });
  await deliverSplitMessages(f.db, f.transport);
  submitSplit(f.db, d);
  await deliverSplitMessages(f.db, f.transport);
  return row(f, d.id);
}
function response(draftId, value = null, action = "status") {
  return {
    route: "draft",
    request_id: null,
    draft_id: draftId,
    reply: "Here is that expense.",
    draft_action: action,
    draft: value,
  };
}
async function incoming(f, id, text, answer, media = [], replyTo) {
  acceptSplitMessage(f.db, {
    userId: "222",
    chatId: "222",
    messageId: id,
    text,
    media,
    replyTo,
  });
  await processSplitInbox(f.db, { answer, send: f.transport.send });
  await deliverSplitMessages(f.db, f.transport);
}
async function batch(f, ds) {
  const b = prepareSplitReviewBatch(
    f.db,
    ds.map((d) => d.id),
    owner,
  );
  await deliverSplitMessages(f.db, f.transport);
  return b;
}

test("migration removes the old one-open-entry index and preserves pending evidence", async (t) => {
  const f = fixture(t);
  const a = await submitted(f);
  f.db.exec(
    "CREATE UNIQUE INDEX split_draft_active ON split_drafts(contact_id) WHERE status IN ('draft','submitted','rejected')",
  );
  f.db.exec("ALTER TABLE split_inbox DROP COLUMN target_draft_id");
  runMigrations(f.db);
  runMigrations(f.db);
  const b = await submitted(f, 2);
  assert.equal(row(f, a.id).status, "submitted");
  assert.equal(row(f, b.id).status, "submitted");
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM split_draft_versions").get().n,
    2,
  );
  noLedger(f);
});
test("friends queue several bills, keep receipts separate and correct an earlier proposal", async (t) => {
  const f = fixture(t);
  await incoming(
    f,
    1,
    "A new expense",
    async () => response(null, data(1), "edit"),
    [photo(1)],
  );
  const a = activeSplit(f.db, f.person.contact_id);
  await incoming(f, 2, "Yes, send it", async () =>
    response(a.id, null, "submit"),
  );
  assert.equal(row(f, a.id).status, "submitted");
  await incoming(
    f,
    3,
    "Another expense",
    async (packet, media) => {
      assert.equal(media.length, 1);
      assert.equal(media[0].data_url, photo(2).data_url);
      assert.ok(packet.open_drafts.some((d) => d.id === a.id));
      return response(null, data(2), "edit");
    },
    [photo(2)],
  );
  const b = activeSplit(f.db, f.person.contact_id);
  assert.notEqual(a.id, b.id);
  await incoming(f, 4, "That is right", async () =>
    response(b.id, null, "submit"),
  );
  const preview = f.db
    .prepare(
      "SELECT telegram_message_id FROM split_outbox WHERE draft_id=? AND dedupe_key LIKE 'preview:%' AND status='sent'",
    )
    .get(a.id).telegram_message_id;
  let loaded = 0;
  await incoming(
    f,
    5,
    "Correct this earlier expense",
    async (packet, media) => {
      assert.equal(packet.reply_draft_id, a.id);
      if (packet.receipt_context_loaded) {
        loaded++;
        assert.deepEqual(media, [photo(1)]);
        assert.ok(packet.draft_history.every((h) => h.message_id !== 3));
      } else assert.equal(media.length, 0);
      return response(
        a.id,
        { ...data(1), title: "Corrected workshop materials" },
        "edit",
      );
    },
    [],
    preview,
  );
  assert.equal(loaded, 1);
  assert.equal(row(f, a.id).revision, 2);
  assert.equal(row(f, a.id).status, "draft");
  assert.equal(row(f, b.id).status, "submitted");
  assert.equal(inspectSplit(f.db, b.id, owner).receipt_count, 1);
  assert.ok(
    f.sent.some((m) => m.chat === "-100" && m.text?.includes("withdrawn")),
  );
  assert.throws(
    () =>
      reviewSplit(f.db, { id: a.id, revision: 1, action: "approve" }, approval),
    /no longer current/,
  );
  noLedger(f);
});
test("rejection or an unfinished draft does not block a new expense", async (t) => {
  const f = fixture(t);
  const a = await submitted(f);
  reviewSplit(
    f.db,
    {
      id: a.id,
      revision: a.revision,
      action: "reject",
      note: "Please clarify the allocation.",
    },
    approval,
  );
  await incoming(f, 1, "Start a different expense", async () =>
    response(null, { ...data(2), date: null }, "edit"),
  );
  const b = activeSplit(f.db, f.person.contact_id);
  assert.notEqual(b.id, a.id);
  await incoming(f, 2, "Here is another complete expense", async () =>
    response(null, data(3), "edit"),
  );
  const c = activeSplit(f.db, f.person.contact_id);
  assert.notEqual(c.id, b.id);
  assert.equal(row(f, a.id).status, "rejected");
  assert.equal(row(f, b.id).status, "draft");
  noLedger(f);
});
test("ambiguous receipts require explicit selection when several expenses exist", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    b = await submitted(f, 2);
  await incoming(
    f,
    1,
    "A receipt",
    async () => ({
      route: "chat",
      request_id: null,
      reply: "Which expense is this for?",
      draft_action: "status",
      draft: null,
    }),
    [photo(3)],
  );
  await incoming(f, 2, "Discuss another new expense", async () =>
    response(null, data(3), "edit"),
  );
  assert.equal(
    f.db.prepare("SELECT draft_id FROM split_inbox WHERE message_id=1").get()
      .draft_id,
    null,
  );
  await incoming(
    f,
    3,
    "The unattached receipt is for the first expense",
    async (packet, media) => {
      if (packet.receipt_context_loaded) assert.deepEqual(media, [photo(3)]);
      return { ...response(a.id, data(1), "edit"), receipt_message_ids: [1] };
    },
  );
  assert.equal(
    f.db.prepare("SELECT draft_id FROM split_inbox WHERE message_id=1").get()
      .draft_id,
    a.id,
  );
  assert.equal(inspectSplit(f.db, b.id, owner).receipt_count, 0);
  noLedger(f);
});
test("receipt limits are per selected expense, not the contact's approval queue", async (t) => {
  const f = fixture(t);
  await incoming(
    f,
    1,
    "First expense",
    async () => response(null, data(), "edit"),
    [1, 2, 3, 4].map(photo),
  );
  const a = activeSplit(f.db, f.person.contact_id);
  await incoming(
    f,
    2,
    "Different expense receipt",
    async () => response(null, data(2), "edit"),
    [photo(5)],
  );
  const b = activeSplit(f.db, f.person.contact_id);
  assert.equal(inspectSplit(f.db, b.id, owner).receipt_count, 1);
  await incoming(
    f,
    3,
    "An extra receipt for the first bill",
    async () => response(a.id, data(), "edit"),
    [photo(6)],
  );
  assert.equal(row(f, a.id).revision, 1);
  assert.equal(inspectSplit(f.db, a.id, owner).receipt_count, 4);
  assert.match(
    f.db.prepare("SELECT response FROM split_inbox WHERE message_id=3").get()
      .response,
    /four receipts/,
  );
  noLedger(f);
});
test("a model cannot target another contact's draft or reroute loaded receipt evidence", async (t) => {
  const f = fixture(t);
  const foreign = await submitted(f, 1, "333");
  await incoming(f, 1, "Try another contact", async () =>
    response(foreign.id, data(8), "edit"),
  );
  assert.equal(row(f, foreign.id).revision, 1);
  noLedger(f);
  f.db
    .prepare("UPDATE split_inbox SET status='cancelled' WHERE message_id=1")
    .run();
  await incoming(
    f,
    2,
    "Own expense",
    async () => response(null, data(), "edit"),
    [photo(1)],
  );
  const a = activeSplit(f.db, f.person.contact_id);
  await incoming(f, 3, "Correct it", async (packet) =>
    response(packet.receipt_context_loaded ? null : a.id, data(9), "edit"),
  );
  assert.equal(row(f, a.id).revision, 1);
  assert.equal(
    f.db
      .prepare("SELECT count(*) n FROM split_drafts WHERE contact_id=?")
      .get(f.person.contact_id).n,
    1,
  );
});
test("canceling a queued bill withdraws only that review and informs the owner", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    b = await submitted(f, 2);
  await incoming(f, 1, "Cancel the first expense", async () =>
    response(a.id, null, "cancel"),
  );
  assert.equal(row(f, a.id).status, "cancelled");
  assert.equal(row(f, b.id).status, "submitted");
  assert.ok(
    f.sent.some((m) => m.chat === "-100" && m.text?.includes("withdrew")),
  );
  noLedger(f);
});
test("an explicitly scoped update to one draft does not block review of another", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    b = await submitted(f, 2);
  const preview = f.db
    .prepare(
      "SELECT telegram_message_id FROM split_outbox WHERE draft_id=? AND audience='recipient' AND status='sent'",
    )
    .get(b.id).telegram_message_id;
  acceptSplitMessage(f.db, {
    userId: "222",
    chatId: "222",
    messageId: 1,
    text: "Correction",
    replyTo: preview,
  });
  reviewSplit(
    f.db,
    { id: a.id, revision: a.revision, action: "approve" },
    approval,
  );
  assert.equal(row(f, a.id).status, "approved");
  assert.throws(
    () =>
      reviewSplit(
        f.db,
        { id: b.id, revision: b.revision, action: "approve" },
        approval,
      ),
    /still being processed/,
  );
});
test("batch approval uses only delivered reviewed versions, skips changes and leaves new arrivals alone", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    b = await submitted(f, 2),
    c = await submitted(f, 3);
  const review = await batch(f, [a, b, c]);
  noLedger(f);
  saveSplit(f.db, "222", { ...data(2), title: "Revised supplies" }, false, {
    id: b.id,
    revision: b.revision,
  });
  const inspected = inspectSplitReviewBatch(f.db, review.id, owner);
  assert.equal(inspected.summary, review.summary);
  assert.equal(
    inspected.entries.find((item) => item.id === b.id).reviewed_revision,
    b.revision,
  );
  assert.equal(
    inspected.entries.find((item) => item.id === b.id).current.revision,
    b.revision + 1,
  );
  assert.throws(() => inspectSplitReviewBatch(f.db, review.id), /owner/);
  const later = await submitted(f, 4);
  const result = approveSplitReviewBatch(f.db, review.id, approval);
  assert.deepEqual(result.approved, [a.id, c.id]);
  assert.equal(result.skipped[0].id, b.id);
  assert.equal(row(f, later.id).status, "submitted");
  assert.equal(row(f, b.id).status, "draft");
  assert.deepEqual(
    approveSplitReviewBatch(f.db, review.id, {
      ...approval,
      request_id: "retry",
    }),
    result,
  );
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM envelope_entries").get().n,
    2,
  );
  assert.equal(
    getCounterpartyBalance(f.db, "Avery").net_balance_inr,
    (data(1).total_paise + data(3).total_paise) / 100,
  );
});
test("batch guard requires owner, a separate turn, full delivery and correct reply scope", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    review = prepareSplitReviewBatch(f.db, [a.id], owner);
  assert.throws(() => approveSplitReviewBatch(f.db, review.id), /owner/);
  assert.throws(
    () => approveSplitReviewBatch(f.db, review.id, owner),
    /separate message/,
  );
  assert.throws(
    () => approveSplitReviewBatch(f.db, review.id, approval),
    /not been delivered/,
  );
  await deliverSplitMessages(f.db, f.transport);
  assert.throws(
    () =>
      approveSplitReviewBatch(f.db, review.id, {
        ...approval,
        split_review_batch: "different",
      }),
    /exact reviewed/,
  );
  assert.throws(
    () =>
      approveSplitReviewBatch(f.db, review.id, {
        ...approval,
        split_review: { id: a.id, revision: a.revision },
      }),
    /exact reviewed/,
  );
  assert.throws(
    () =>
      reviewSplit(
        f.db,
        { id: a.id, revision: a.revision, action: "approve" },
        { ...approval, split_review_batch: review.id },
      ),
    /batch approval/,
  );
  noLedger(f);
});
test("partial and uncertain multipart summary delivery cannot authorize a batch", async (t) => {
  const f = fixture(t);
  const drafts = [];
  for (let i = 1; i <= 25; i++)
    drafts.push(
      await submitted(f, i, "222", {
        ...data(i),
        title: `Synthetic workshop materials and equipment for the evening ceramics class, group ${i}`,
      }),
    );
  const review = prepareSplitReviewBatch(
    f.db,
    drafts.map((d) => d.id),
    owner,
  );
  const rows = f.db
    .prepare("SELECT id FROM split_outbox WHERE dedupe_key LIKE ?")
    .all(`batch-review:${review.id}%`);
  assert.ok(rows.length > 1);
  f.db
    .prepare("UPDATE split_outbox SET status='sent' WHERE id=?")
    .run(rows[0].id);
  f.db
    .prepare("UPDATE split_outbox SET status='uncertain' WHERE id=?")
    .run(rows[1].id);
  assert.throws(
    () => approveSplitReviewBatch(f.db, review.id, approval),
    /complete review summary/,
  );
  noLedger(f);
});
test("duplicate-flagged and newly duplicated proposals require separate review", async (t) => {
  const f = fixture(t);
  const original = await submitted(f);
  reviewSplit(
    f.db,
    { id: original.id, revision: original.revision, action: "approve" },
    approval,
  );
  const duplicate = await submitted(f),
    clean = await submitted(f, 2);
  const review = await batch(f, [duplicate, clean]);
  assert.equal(review.entries[0].separate_review, true);
  const result = approveSplitReviewBatch(f.db, review.id, approval);
  assert.deepEqual(result.approved, [clean.id]);
  assert.equal(result.skipped[0].id, duplicate.id);
  const same1 = await submitted(f, 3),
    same2 = await submitted(f, 3);
  const fresh = await batch(f, [same1, same2]);
  const checked = approveSplitReviewBatch(f.db, fresh.id, approval);
  assert.deepEqual(checked.approved, [same1.id]);
  assert.equal(checked.skipped[0].id, same2.id);
});
test("contact changes and expired summaries leave balances unchanged", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    review = await batch(f, [a]);
  f.db
    .prepare("UPDATE contacts SET version=version+1 WHERE id=?")
    .run(f.person.contact_id);
  assert.equal(
    approveSplitReviewBatch(f.db, review.id, approval).skipped.length,
    1,
  );
  noLedger(f);
  const fresh = await batch(f, [a]);
  f.db
    .prepare(
      "UPDATE split_review_batches SET expires_at='2000-01-01T00:00:00Z' WHERE id=?",
    )
    .run(fresh.id);
  assert.throws(
    () => approveSplitReviewBatch(f.db, fresh.id, approval),
    /expired/,
  );
  noLedger(f);
});
test("owner Telegram reply approves the referenced summary and routes batch and individual messages separately", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    review = await batch(f, [a]);
  const msg = f.sent.find((m) => m.text?.startsWith("Pending expense review"));
  assert.equal(ownerSplitBatchReference(f.db, "-100", 7, msg.id), review.id);
  assert.equal(ownerSplitBatchReference(f.db, "-100", 8, msg.id), undefined);
  assert.equal(ownerSplitReference(f.db, "-100", 7, msg.id), undefined);
  const replies = [];
  await handleTelegramUpdate(
    f.db,
    {
      update_id: 801,
      message: {
        message_id: 801,
        from: { id: 111 },
        chat: { id: -100, type: "supergroup" },
        message_thread_id: 7,
        text: "Approve all shown",
        reply_to_message: { message_id: msg.id },
      },
    },
    {
      runOwnerAgent: async () => assert.fail("Exact approval is deterministic"),
      sendConversationMessage: f.transport.send,
      sendToIncomingChat: async (chat, text) => {
        replies.push(text);
        return 802;
      },
    },
  );
  assert.equal(row(f, a.id).status, "approved");
  assert.match(replies[0], /Approved 1 reviewed/);
});

test("an unassigned reply receipt blocks only its target until explicitly discarded", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    b = await submitted(f, 2);
  const reply = f.db
    .prepare(
      "SELECT telegram_message_id FROM split_outbox WHERE draft_id=? AND audience='recipient' AND status='sent'",
    )
    .get(a.id).telegram_message_id;
  await incoming(
    f,
    1,
    "Here is more evidence for this bill",
    async () => ({
      route: "chat",
      request_id: null,
      reply: "Should this replace the earlier receipt?",
      draft_action: "status",
      draft: null,
    }),
    [photo(7)],
    reply,
  );
  assert.equal(inspectSplit(f.db, a.id, owner).receipt_count, 0);
  assert.throws(
    () =>
      reviewSplit(
        f.db,
        { id: a.id, revision: a.revision, action: "approve" },
        approval,
      ),
    /receipt needs clarification/,
  );
  reviewSplit(
    f.db,
    { id: b.id, revision: b.revision, action: "approve" },
    approval,
  );
  await incoming(f, 2, "Ignore that last photo", async () => ({
    route: "chat",
    request_id: null,
    reply: "I will keep that photo out of the proposal.",
    draft_action: "status",
    draft: null,
    discard_receipt_message_ids: [1],
  }));
  const evidence = f.db
    .prepare("SELECT media,route FROM split_inbox WHERE message_id=1")
    .get();
  assert.equal(evidence.route, "discarded");
  assert.deepEqual(JSON.parse(evidence.media), [photo(7)]);
  reviewSplit(
    f.db,
    { id: a.id, revision: a.revision, action: "approve" },
    approval,
  );
  assert.equal(row(f, a.id).status, "approved");
});
test("an async answer cannot overwrite a proposal that was approved in the meantime", async (t) => {
  const f = fixture(t);
  const a = await submitted(f);
  await incoming(f, 1, "Discuss this bill", async () => {
    // Simulate an independently committed review while a model response is in flight.
    f.db
      .prepare("UPDATE split_drafts SET status='approved' WHERE id=?")
      .run(a.id);
    return response(a.id, data(9), "edit");
  });
  assert.equal(row(f, a.id).data, a.data);
  assert.equal(row(f, a.id).revision, a.revision);
  assert.equal(
    f.db.prepare("SELECT status FROM split_inbox WHERE message_id=1").get()
      .status,
    "pending",
  );
});

test("a receipt never silently attaches to a submitted revision even if the model returns status", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    b = await submitted(f, 2);
  await incoming(
    f,
    1,
    "Here is the receipt for the first bill",
    async () => response(a.id, null, "status"),
    [photo(1)],
  );
  assert.equal(row(f, a.id).status, "draft");
  assert.equal(row(f, a.id).revision, a.revision + 1);
  assert.equal(inspectSplit(f.db, a.id, owner).receipt_count, 1);
  assert.equal(row(f, b.id).status, "submitted");
  assert.throws(
    () =>
      reviewSplit(
        f.db,
        { id: a.id, revision: a.revision, action: "approve" },
        approval,
      ),
    /no longer current/,
  );
  noLedger(f);
});
test("ambiguous model selection cannot edit the most recently focused pending bill", async (t) => {
  const f = fixture(t);
  const a = await submitted(f),
    b = await submitted(f, 2);
  await incoming(f, 1, "Change the expense", async () => ({
    route: "draft",
    request_id: null,
    reply: "Okay",
    draft_action: "edit",
    draft: data(9),
  }));
  assert.equal(row(f, a.id).revision, 1);
  assert.equal(row(f, b.id).revision, 1);
  assert.match(
    f.db.prepare("SELECT response FROM split_inbox WHERE message_id=1").get()
      .response,
    /Which expense/,
  );
  noLedger(f);
});
