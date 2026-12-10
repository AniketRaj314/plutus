const test = require("node:test");
const assert = require("node:assert/strict");
const {
  fixture,
  bill,
  answer,
  incoming,
  owner,
} = require("./helpers/conversations.cjs");
const {
  sharedBills,
  visibleHistory,
  inspectConversation,
  correctTopic,
  replyToQuestion,
  ownerQuestionReference,
} = require("../src/conversations/store");
const {
  traceTurn,
  sanitizeTrace,
  pruneTraces,
} = require("../src/conversations/trace");
const { runMigrations } = require("../src/db/schema");
const {
  acceptSplitMessage,
  processSplitInbox,
} = require("../src/payments/split-conversation");
const { deliverSplitMessages } = require("../src/payments/split-outbox");
const { DeliveryError } = require("../src/payments/delivery");
const { handleTelegramUpdate } = require("../src/telegram/bot");

test("an authorized bill can be explained without sending or creating a payment request", async (t) => {
  const f = fixture(t),
    b = bill(f);
  let packet;
  await incoming(f, 1, "What was my share for the craft class?", async (p) => {
    packet = p;
    return answer({
      route: "bill",
      bill_id: b.bill_id,
      reply_kind: "answer",
      reply:
        "Your recorded share was INR 186.40, including materials and venue fees.",
    });
  });
  assert.equal(packet.sent_requests.length, 0);
  assert.equal(packet.shared_bills.length, 1);
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM payment_requests").get().n,
    0,
  );
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM conversation_questions").get().n,
    0,
  );
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /186.40/);
  assert.equal(
    f.db.prepare("SELECT route FROM split_inbox").get().route,
    "bill",
  );
});

test("owner correction, acknowledgement, follow-up and resolution use the same topic and delivered history", async (t) => {
  const f = fixture(t),
    b = bill(f);
  await incoming(f, 1, "What did the class cost me?", async () =>
    answer({
      route: "bill",
      intent: "question",
      reply_kind: "clarification",
      reply: "I need the class details to answer that.",
    }),
  );
  const q = f.db.prepare("SELECT * FROM conversation_questions").get();
  const ownerNotice = f.sent.find((s) => s.chat === "-4401");
  assert.equal(ownerQuestionReference(f.db, "-4401", 17, ownerNotice.id), q.id);
  correctTopic(f.db, q.id, b.id, owner());
  await replyToQuestion(
    f.db,
    {
      question_id: q.id,
      message: "The class means the Cedar workshop. I have that context now.",
      answers_question: false,
    },
    owner(),
    f.send,
  );
  assert.equal(
    inspectConversation(f.db, q.id, owner()).question.state,
    "waiting_owner",
  );
  await incoming(f, 2, "yes", async (p) => {
    assert.ok(p.visible_history.some((m) => m.text.includes("context now")));
    assert.equal(
      p.conversation.topics.find(
        (x) => x.id === p.conversation.focused_topic_id,
      ).bill_id,
      b.bill_id,
    );
    return answer({
      route: "bill",
      topic_id: p.conversation.focused_topic_id,
      reply: "Got it.",
      reply_kind: "acknowledgement",
    });
  });
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM conversation_questions").get().n,
    1,
  );
  await incoming(f, 3, "And how much was my share?", async (p) =>
    answer({
      route: "bill",
      topic_id: p.conversation.focused_topic_id,
      reply_kind: "answer",
      reply: "Your recorded share was INR 186.40.",
    }),
  );
  assert.match(f.sent.at(-1).text, /186.40/);
  await replyToQuestion(
    f.db,
    {
      question_id: q.id,
      message: "Your recorded workshop share was INR 186.40.",
      answers_question: true,
    },
    { ...owner(), request_id: "final-answer" },
    f.send,
  );
  assert.equal(
    inspectConversation(f.db, q.id, owner()).question.state,
    "answered",
  );
  assert.ok(
    visibleHistory(f.db, f.person.contact_id).some((m) =>
      m.text.includes("INR 186.40"),
    ),
  );
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM raw_transactions").get().n,
    0,
  );
});

test("cross-contact, private and invalidated explanations do not enter recipient context", async (t) => {
  const f = fixture(t),
    b = bill(f);
  f.db.prepare("UPDATE bill_explanations SET state='private'").run();
  assert.deepEqual(sharedBills(f.db, f.person.contact_id), []);
  f.db
    .prepare(
      "UPDATE bill_explanations SET state='confirmed',revision='obsolete'",
    )
    .run();
  assert.equal(sharedBills(f.db, f.person.contact_id)[0].explanation, null);
  await incoming(f, 1, "Explain the workshop", async () =>
    answer({
      route: "bill",
      bill_id: b.bill_id,
      reply_kind: "answer",
      reply: "You owe a made-up amount.",
    }),
  );
  assert.doesNotMatch(f.sent.at(-1).text, /made-up/);
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM conversation_questions").get().n,
    1,
  );
  assert.throws(() => inspectConversation(f.db, "anything"), /owner/i);
});

test("a failed receipt does not block a later bill question and remains retained", async (t) => {
  const f = fixture(t),
    b = bill(f);
  acceptSplitMessage(f.db, {
    userId: "402",
    chatId: "402",
    messageId: 1,
    text: "Read the attached receipt",
  });
  for (let i = 0; i < 3; i++)
    await processSplitInbox(f.db, {
      answer: async () => {
        throw Error("synthetic model failure");
      },
      send: f.send,
    });
  assert.equal(
    f.db.prepare("SELECT status FROM split_inbox WHERE message_id=1").get()
      .status,
    "failed",
  );
  await incoming(
    f,
    2,
    "Separate question: what was my class share?",
    async (p) => {
      assert.equal(p.failed_inputs.length, 1);
      return answer({
        route: "bill",
        bill_id: b.bill_id,
        reply_kind: "answer",
        reply: "Your recorded share was INR 186.40.",
      });
    },
  );
  assert.equal(
    f.db.prepare("SELECT status FROM split_inbox WHERE message_id=2").get()
      .status,
    "done",
  );
  assert.equal(
    f.db.prepare("SELECT status FROM split_inbox WHERE message_id=1").get()
      .status,
    "failed",
  );
});

test("an owner correction during generation invalidates an obsolete response", async (t) => {
  const f = fixture(t),
    a = bill(f, "Cedar class"),
    b = bill(f, "Maple class");
  await incoming(f, 1, "Which class was this?", async () =>
    answer({
      route: "bill",
      intent: "question",
      reply_kind: "clarification",
      reply: "Let me check the class.",
    }),
  );
  const q = f.db.prepare("SELECT id FROM conversation_questions").get();
  correctTopic(f.db, q.id, a.id, owner());
  await incoming(f, 2, "How much?", async (p) => {
    correctTopic(f.db, q.id, b.id, owner());
    return answer({
      route: "bill",
      topic_id: p.conversation.focused_topic_id,
      reply_kind: "answer",
      reply: "OBSOLETE RESPONSE",
    });
  });
  assert.ok(!f.sent.some((s) => s.text.includes("OBSOLETE RESPONSE")));
  assert.equal(
    f.db.prepare("SELECT status FROM split_inbox WHERE message_id=2").get()
      .status,
    "pending",
  );
});

test("uncertain delivery does not resolve a question or retry and duplicate authorized replies deduplicate", async (t) => {
  const f = fixture(t);
  await incoming(f, 1, "Please ask the owner about this class", async () =>
    answer({
      route: "bill",
      intent: "relay",
      reply_kind: "clarification",
      reply: "I can pass that along.",
    }),
  );
  const q = f.db.prepare("SELECT id FROM conversation_questions").get();
  let calls = 0;
  const transport = async () => {
    calls++;
    throw new DeliveryError("synthetic_uncertain", "uncertain");
  };
  const args = {
    question_id: q.id,
    message: "The allocation is still being reviewed.",
    answers_question: true,
  };
  const first = await replyToQuestion(f.db, args, owner(), transport);
  assert.equal(first.status, "uncertain");
  await replyToQuestion(f.db, args, owner(), transport);
  assert.equal(calls, 1);
  assert.equal(
    inspectConversation(f.db, q.id, owner()).question.state,
    "reply_attention",
  );
});

test("private traces redact credentials and attachments, expire independently, and migrations preserve history", async (t) => {
  const f = fixture(t);
  traceTurn(f.db, "recipient:fixture", "context", {
    api_key: "sensitive",
    token: "sensitive",
    data_url: "data:image/png;base64,AAAA",
    reasoning: "hidden",
    text: "Bearer synthetic-secret sk-fixtureSecretValue12345",
  });
  const payload = f.db
    .prepare("SELECT payload FROM conversation_traces")
    .get().payload;
  assert.doesNotMatch(
    payload,
    /synthetic-secret|fixtureSecretValue|hidden|AAAA|sensitive/,
  );
  assert.deepEqual(sanitizeTrace({ encrypted_content: "hidden", safe: 1 }), {
    safe: 1,
  });
  await incoming(f, 1, "Hello", async () => answer({ reply: "Hello!" }));
  runMigrations(f.db);
  runMigrations(f.db);
  pruneTraces(f.db, new Date(Date.now() + 31 * 86400000));
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM conversation_traces").get().n,
    0,
  );
  assert.equal(f.db.prepare("SELECT count(*) n FROM split_inbox").get().n, 1);
});

test("question button authenticates chat and actor; owner follow-up replies retain the question", async (t) => {
  const f = fixture(t);
  await incoming(f, 1, "Ask the owner which class", async () =>
    answer({
      route: "bill",
      intent: "question",
      reply_kind: "clarification",
      reply: "I need the class name.",
    }),
  );
  const notice = f.sent.find((s) => s.chat === "-4401"),
    data = notice.options.inline_keyboard[0][0].callback_data;
  let runs = 0;
  const deps = {
    answerCallback: async () => {},
    sendTyping: async () => {},
    sendToIncomingChat: f.send,
    runOwnerAgent: async (db, p) => {
      runs++;
      assert.ok(p.replied_to_conversation_question);
      return "Here is the original question.";
    },
  };
  const message = {
    message_id: notice.id,
    chat: { id: "-4401", type: "supergroup" },
    message_thread_id: 17,
  };
  await handleTelegramUpdate(
    f.db,
    {
      update_id: 5,
      callback_query: { id: "fake", from: { id: "402" }, data, message },
    },
    deps,
  );
  assert.equal(runs, 0);
  await handleTelegramUpdate(
    f.db,
    {
      update_id: 6,
      callback_query: { id: "valid", from: { id: "401" }, data, message },
    },
    deps,
  );
  assert.equal(runs, 1);
  const response = f.sent.at(-1);
  assert.equal(response.options.reply_to_message_id, notice.id);
  await handleTelegramUpdate(
    f.db,
    {
      update_id: 7,
      message: {
        message_id: 70,
        chat: message.chat,
        message_thread_id: 17,
        from: { id: "401" },
        text: "That refers to the craft class",
        reply_to_message: { message_id: response.id },
      },
    },
    deps,
  );
  assert.equal(runs, 2);
});

test("context edits and permission revocation cancel queued answers before delivery", async (t) => {
  const f = fixture(t),
    b = bill(f);
  acceptSplitMessage(f.db, {
    userId: "402",
    chatId: "402",
    messageId: 1,
    text: "Explain my class share",
  });
  await processSplitInbox(f.db, {
    answer: async () =>
      answer({
        route: "bill",
        bill_id: b.bill_id,
        reply_kind: "answer",
        reply: "Old explanation.",
      }),
    send: f.send,
  });
  f.db.prepare("UPDATE bill_explanations SET state='private'").run();
  await deliverSplitMessages(f.db, { send: f.send });
  assert.equal(f.sent.length, 0);
  assert.equal(
    f.db.prepare("SELECT status FROM split_outbox").get().status,
    "cancelled",
  );
  f.db.prepare("UPDATE bill_explanations SET state='confirmed'").run();
  acceptSplitMessage(f.db, {
    userId: "402",
    chatId: "402",
    messageId: 2,
    text: "Explain it again",
  });
  await processSplitInbox(f.db, {
    answer: async () =>
      answer({
        route: "bill",
        bill_id: b.bill_id,
        reply_kind: "answer",
        reply: "Confirmed explanation.",
      }),
    send: f.send,
  });
  f.db
    .prepare(
      "UPDATE telegram_contributors SET status='revoked' WHERE telegram_user_id='402'",
    )
    .run();
  await deliverSplitMessages(f.db, { send: f.send });
  assert.equal(f.sent.length, 0);
});

test("owner traces retain tools and results without model reasoning", async (t) => {
  const f = fixture(t);
  const { runAgent } = require("../src/agent/runner");
  let turn = 0;
  await runAgent(
    f.db,
    {
      user_message: "List unanswered questions",
      interface: "telegram",
      owner_context: owner(),
    },
    {
      createResponse: async () =>
        ++turn === 1
          ? {
              output: [
                {
                  type: "function_call",
                  name: "list_conversation_questions",
                  arguments: "{}",
                  call_id: "synthetic-call",
                },
                {
                  type: "reasoning",
                  encrypted_content: "NEVER_STORE_THIS",
                  summary: [],
                },
              ],
              output_text: "",
            }
          : { output: [], output_text: "No unanswered questions." },
    },
  );
  const rows = f.db
    .prepare(
      "SELECT stage,payload FROM conversation_traces WHERE turn_key=? ORDER BY id",
    )
    .all("owner:telegram:synthetic-turn");
  assert.deepEqual(
    rows.map((r) => r.stage),
    ["context", "tool", "answer"],
  );
  assert.match(rows[1].payload, /list_conversation_questions/);
  assert.doesNotMatch(JSON.stringify(rows), /NEVER_STORE_THIS/);
});

test("another contact cannot select a topic or see its explanation", async (t) => {
  const f = fixture(t),
    b = bill(f);
  const { ensureTopic } = require("../src/conversations/store");
  const {
    createContactInvite,
    claimTelegramContributorInvite,
  } = require("../src/telegram/access");
  const invite = createContactInvite(f.db, {
    name: "Jordan Example",
    role: "recipient",
    created_by: "fixture-owner",
  });
  const other = claimTelegramContributorInvite(f.db, {
    claim_token: invite.claim_token,
    telegram_user_id: "403",
    owner_telegram_user_id: "401",
  }).contributor;
  const original = ensureTopic(f.db, f.person.contact_id, b.bill_id);
  assert.deepEqual(sharedBills(f.db, other.contact_id), []);
  acceptSplitMessage(f.db, {
    userId: "403",
    chatId: "403",
    messageId: 1,
    text: "Show the other person’s class",
  });
  await processSplitInbox(f.db, {
    answer: async (p) => {
      assert.equal(p.shared_bills.length, 0);
      return answer({
        route: "bill",
        topic_id: original.id,
        reply_kind: "answer",
        reply: "PRIVATE FACT",
      });
    },
    send: f.send,
  });
  await deliverSplitMessages(f.db, { send: f.send });
  assert.equal(f.sent.length, 0);
});

test("new approved proposals become explainable bills without payment requests", async (t) => {
  const f = fixture(t);
  const {
    saveSplit,
    splitPreview,
    submitSplit,
    reviewSplit,
  } = require("../src/payments/split-drafts");
  const { queueSplitMessage } = require("../src/payments/split-outbox");
  const draft = saveSplit(
    f.db,
    "402",
    {
      title: "Harbor sketch supplies",
      date: "2032-03-08",
      currency: "INR",
      payer: "aniket",
      amount_basis: "owed_share",
      total_paise: 27850,
      receipt_reference: null,
      items: [],
      adjustments: [],
      unresolved: [],
    },
    false,
    { id: null },
  );
  queueSplitMessage(f.db, {
    userId: "402",
    audience: "recipient",
    draft,
    key: `preview:fixture:${draft.id}`,
    text: splitPreview(draft),
  });
  await deliverSplitMessages(f.db, { send: f.send });
  submitSplit(f.db, draft);
  await deliverSplitMessages(f.db, { send: f.send });
  const review = f.sent.find((r) =>
    r.options?.inline_keyboard?.some((line) =>
      line.some((b) => b.text === "Approve"),
    ),
  );
  assert.ok(review, "owner review has an explicit approval control");
  await handleTelegramUpdate(
    f.db,
    {
      update_id: 88,
      callback_query: {
        id: "approve-fixture",
        from: { id: "401" },
        data: review.options.inline_keyboard[0][0].callback_data,
        message: {
          message_id: review.id,
          chat: { id: "-4401", type: "supergroup" },
          message_thread_id: 17,
        },
      },
    },
    {
      answerCallback: async () => {},
      sendConversationMessage: f.send,
      sendToIncomingChat: f.send,
    },
  );
  assert.equal(f.sent.at(-1).options.reply_to_message_id, review.id);
  const facts = sharedBills(f.db, f.person.contact_id);
  assert.equal(facts.length, 1);
  assert.match(facts[0].explanation, /278.50/);
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM payment_requests").get().n,
    0,
  );
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM raw_transactions").get().n,
    0,
  );
});

test("private diagnostic failure cannot turn a successful send into an uncertain retry", async (t) => {
  const f = fixture(t),
    b = bill(f);
  acceptSplitMessage(f.db, {
    userId: "402",
    chatId: "402",
    messageId: 1,
    text: "What was my share?",
  });
  await processSplitInbox(f.db, {
    answer: async () =>
      answer({
        route: "bill",
        bill_id: b.bill_id,
        reply_kind: "answer",
        reply: "Your recorded share was INR 186.40.",
      }),
    send: f.send,
  });
  f.db.exec("DROP TABLE conversation_traces");
  await deliverSplitMessages(f.db, { send: f.send });
  assert.equal(
    f.db.prepare("SELECT status FROM split_outbox").get().status,
    "sent",
  );
  assert.equal(f.sent.length, 1);
});

test("legacy pending questions migrate once without relabeling evidence or sending messages", (t) => {
  const f = fixture(t),
    at = "2032-04-09T10:00:00Z";
  f.db
    .prepare(
      "INSERT INTO payment_batches(id,created_by,created_at) VALUES (?,?,?)",
    )
    .run("legacy-batch", "fixture-owner", at);
  f.db
    .prepare(
      `INSERT INTO payment_requests(id,batch_id,contact_id,dedupe_key,basis,source_ids,context,amount_paise,snapshot,fingerprint,message,status,expires_at,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      "legacy-request",
      "legacy-batch",
      f.person.contact_id,
      "legacy-request",
      "split",
      "[]",
      "Synthetic earlier bill",
      16475,
      "{}",
      "fixture-hash",
      "Earlier request",
      "sent",
      at,
      at,
    );
  f.db
    .prepare(
      `INSERT INTO payment_chat_events(contact_id,request_id,telegram_user_id,chat_id,message_id,text,status,review_status,created_at)
    VALUES (?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      f.person.contact_id,
      "legacy-request",
      "402",
      "402",
      101,
      "Which class was this?",
      "done",
      "pending_owner",
      at,
    );
  runMigrations(f.db);
  runMigrations(f.db);
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM conversation_questions").get().n,
    1,
  );
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM conversation_topics").get().n,
    1,
  );
  assert.equal(
    f.db.prepare("SELECT bill_id FROM conversation_topics").get().bill_id,
    null,
  );
  assert.equal(f.db.prepare("SELECT count(*) n FROM split_outbox").get().n, 0);
  assert.equal(
    f.db.prepare("SELECT context FROM payment_requests").get().context,
    "Synthetic earlier bill",
  );
});

test("ambiguous yes can clarify without choosing a bill or notifying the owner", async (t) => {
  const f = fixture(t);
  bill(f, "Cedar class");
  bill(f, "Maple class");
  await incoming(f, 1, "Which class are we discussing?", async () =>
    answer({
      reply_kind: "clarification",
      reply: "Do you mean the Cedar class or the Maple class?",
    }),
  );
  await incoming(f, 2, "yes", async (p) => {
    assert.ok(
      p.visible_history.some((row) =>
        row.text.includes("Cedar class or the Maple class"),
      ),
    );
    return answer({
      reply_kind: "clarification",
      reply: "Which one, Cedar or Maple?",
    });
  });
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM conversation_questions").get().n,
    0,
  );
  assert.equal(
    f.db.prepare("SELECT count(*) n FROM conversation_focus").get().n,
    0,
  );
});

test("recipient explain controls reply to the visible message and deduplicate callback delivery", async (t) => {
  const f = fixture(t),
    b = bill(f);
  await incoming(f, 1, "Ask about my class", async () =>
    answer({
      route: "bill",
      intent: "question",
      reply_kind: "clarification",
      reply: "I need the class details.",
    }),
  );
  const q = f.db.prepare("SELECT id FROM conversation_questions").get();
  correctTopic(f.db, q.id, b.id, owner());
  await replyToQuestion(
    f.db,
    {
      question_id: q.id,
      message: "Your workshop share was INR 186.40.",
      answers_question: true,
    },
    owner(),
    f.send,
  );
  const notice = f.sent.at(-1);
  let runs = 0;
  const update = {
    update_id: 93,
    callback_query: {
      id: "explain-fixture",
      from: { id: "402" },
      data: notice.options.inline_keyboard[0][0].callback_data,
      message: {
        message_id: notice.id,
        chat: { id: "402", type: "private" },
        date: 1000,
      },
    },
  };
  const deps = {
    answerCallback: async () => {},
    sendConversationMessage: f.send,
    answerSplit: async (p) => {
      runs++;
      assert.equal(
        p.conversation.reply_topic_id,
        f.db.prepare("SELECT topic_id FROM conversation_questions").get()
          .topic_id,
      );
      assert.ok(Date.parse(p.message.sent_at) > Date.now() - 60000);
      return answer({
        route: "bill",
        bill_id: b.bill_id,
        reply_kind: "answer",
        reply: "Materials and venue fees made up your recorded share.",
      });
    },
  };
  await handleTelegramUpdate(f.db, update, deps);
  assert.equal(f.sent.at(-1).options.reply_to_message_id, notice.id);
  await handleTelegramUpdate(f.db, update, deps);
  assert.equal(runs, 1);
});

test("cancelled owner answers return to waiting and changed resolution intent is not silently deduplicated", async (t) => {
  const f = fixture(t);
  await incoming(f, 1, "Ask about the class", async () =>
    answer({
      route: "bill",
      intent: "question",
      reply_kind: "clarification",
      reply: "I need the class details.",
    }),
  );
  const q = f.db.prepare("SELECT id FROM conversation_questions").get();
  process.env.PAYMENT_REQUEST_DELIVERY_ENABLED = "false";
  await replyToQuestion(
    f.db,
    {
      question_id: q.id,
      message: "The class was shared equally.",
      answers_question: true,
    },
    owner(),
    f.send,
  );
  const delivery = f.db
    .prepare("SELECT id FROM split_outbox WHERE answers_question=1")
    .get();
  assert.equal(
    inspectConversation(f.db, q.id, owner()).question.state,
    "reply_queued",
  );
  const { conversationTools } = require("../src/conversations/tools");
  await conversationTools
    .find((t) => t.name === "manage_conversation_delivery")
    .handler(f.db, { delivery_id: delivery.id, action: "cancel" }, owner());
  assert.equal(
    inspectConversation(f.db, q.id, owner()).question.state,
    "waiting_owner",
  );
  await assert.rejects(
    replyToQuestion(
      f.db,
      {
        question_id: q.id,
        message: "The class was shared equally.",
        answers_question: false,
      },
      owner(),
      f.send,
    ),
    /different reply/,
  );
});

test("undelivered generated answers never appear as recipient-visible history", async (t) => {
  const f = fixture(t);
  f.send = async () => {
    throw new DeliveryError("synthetic_failure", "failed");
  };
  await incoming(f, 1, "Hello", async () =>
    answer({ reply: "UNDELIVERED_SYNTHETIC_ANSWER" }),
  );
  await incoming(f, 2, "What happened?", async (p) => {
    assert.doesNotMatch(
      JSON.stringify({ history: p.history, visible: p.visible_history }),
      /UNDELIVERED_SYNTHETIC_ANSWER/,
    );
    return answer({ reply: "Hello there." });
  });
  const traces = f.db
    .prepare(
      "SELECT stage,payload FROM conversation_traces WHERE turn_key='recipient:2'",
    )
    .all();
  assert.ok(traces.some((r) => r.stage === "context"));
  assert.ok(traces.some((r) => r.stage === "model_decision"));
});
