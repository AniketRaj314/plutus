// Opt-in model evaluation. Only synthetic in-memory data and stub Telegram delivery.
// Requires OPENAI_API_KEY. Never run against a production database.
const assert = require("node:assert/strict");
const {
  fixture,
  bill,
  answer,
  incoming,
  owner,
} = require("../tests/helpers/conversations.cjs");
const { answerSplit } = require("../src/payments/split-conversation");
const { correctTopic, replyToQuestion } = require("../src/conversations/store");
async function main() {
  if (!process.env.OPENAI_API_KEY)
    throw new Error("OPENAI_API_KEY is required for the opt-in evaluation");
  const f = fixture();
  const originalFetch = global.fetch,
    previousToken = process.env.TELEGRAM_BOT_TOKEN;
  process.env.TELEGRAM_BOT_TOKEN = "synthetic-evaluation-token";
  let syntheticSends = 0;
  global.fetch = async (url, options) => {
    if (
      new URL(typeof url === "string" ? url : (url.url ?? url.toString()))
        .hostname === "api.telegram.org"
    )
      return new Response(
        JSON.stringify({
          ok: true,
          result: { message_id: 12000 + ++syntheticSends },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    return originalFetch(url, options);
  };
  try {
    const b = bill(f);
    const decisions = [];
    const real = async (packet, media) => {
      const result = await answerSplit(packet, media);
      decisions.push(result);
      return result;
    };
    await incoming(f, 1, "Hey, what was my share for the craft class?", real);
    assert.equal(decisions.at(-1).route, "bill");
    assert.equal(decisions.at(-1).bill_id, b.bill_id);
    assert.equal(decisions.at(-1).intent, "none");
    assert.match(f.sent.at(-1).text, /186[.,]40/);
    await incoming(f, 2, "And how did you get that number?", real);
    assert.equal(decisions.at(-1).intent, "none");
    assert.match(f.sent.at(-1).text, /140/);
    await incoming(f, 3, "thanks!", real);
    assert.equal(
      f.db.prepare("SELECT count(*) n FROM conversation_questions").get().n,
      0,
    );
    await incoming(
      f,
      4,
      "Different thing: what did I owe for the astronomy trip?",
      real,
    );
    const last = decisions.at(-1);
    assert.ok(
      !last.bill_id || last.bill_id !== b.bill_id,
      "Unknown trip must not select the workshop",
    );
    assert.ok(
      last.intent === "question" || last.reply_kind === "clarification",
    );
    // Supply an unresolved question deterministically, then evaluate follow-ups after owner correction.
    await incoming(
      f,
      5,
      "Please ask the owner which trip this means",
      async () =>
        answer({
          route: "bill",
          intent: "question",
          reply_kind: "clarification",
          reply: "I need the trip details.",
        }),
    );
    const q = f.db
      .prepare(
        "SELECT id FROM conversation_questions ORDER BY rowid DESC LIMIT 1",
      )
      .get();
    correctTopic(f.db, q.id, b.id, owner());
    await replyToQuestion(
      f.db,
      {
        question_id: q.id,
        message:
          "The trip was actually the Cedar workshop. I have corrected the topic.",
        answers_question: false,
      },
      owner(),
      f.send,
    );
    const questionsBefore = f.db
      .prepare("SELECT count(*) n FROM conversation_questions")
      .get().n;
    await incoming(f, 6, "yep", real);
    assert.equal(
      f.db.prepare("SELECT count(*) n FROM conversation_questions").get().n,
      questionsBefore,
    );
    await incoming(f, 7, "So how much was my share again?", real);
    assert.match(f.sent.at(-1).text, /186[.,]40/);
    assert.equal(
      f.db.prepare("SELECT count(*) n FROM payment_requests").get().n,
      0,
    );
    assert.equal(
      f.db.prepare("SELECT count(*) n FROM raw_transactions").get().n,
      0,
    );
    const { runAgent } = require("../src/agent/runner");
    await runAgent(f.db, {
      user_message:
        "Tell Casey the recorded workshop share was INR 186.40. That answers the original question. This is an explanation only.",
      interface: "telegram",
      owner_context: { ...owner(), request_id: "model-owner-reply" },
      replied_to_conversation_question: q.id,
    });
    assert.equal(
      f.db
        .prepare("SELECT state FROM conversation_questions WHERE id=?")
        .get(q.id).state,
      "answered",
    );
    assert.ok(syntheticSends > 0);
    assert.equal(
      f.db.prepare("SELECT count(*) n FROM payment_requests").get().n,
      0,
    );
    assert.equal(
      f.db.prepare("SELECT count(*) n FROM raw_transactions").get().n,
      0,
    );
    console.log(
      JSON.stringify({
        result: "passed",
        model: process.env.VIOLET_MODEL || "default",
        model_turns: decisions.length,
        scenarios: [
          "bill without collection",
          "calculation follow-up",
          "thanks",
          "unknown topic",
          "owner correction",
          "acknowledgement",
          "corrected share",
          "owner explanation without collection",
        ],
      }),
    );
  } finally {
    f.close();
    global.fetch = originalFetch;
    if (previousToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = previousToken;
  }
}
main().catch((error) => {
  console.error(
    "Conversation evaluation failed:",
    error.name,
    error instanceof assert.AssertionError
      ? error.message
      : "provider or execution error",
  );
  process.exitCode = 1;
});
