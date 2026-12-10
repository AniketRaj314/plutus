import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { billIds, billRevision } from "../payments/bill-context";
import { billLabel } from "../payments/bill-label";
import { requireOwner, type OwnerContext } from "../payments/requests";
import { getTelegramRecipient } from "../telegram/access";
import {
  queueSplitMessage,
  deliverSplitMessages,
} from "../payments/split-outbox";
import type { SendPaymentMessage } from "../payments/delivery";
import { traceTurn } from "./trace";

export interface Topic {
  id: string;
  contact_id: string;
  bill_id: string | null;
  label: string;
  revision: number;
}
export interface Question {
  id: string;
  contact_id: string;
  topic_id: string;
  question: string;
  kind: string;
  state: string;
  inbox_id: number | null;
  legacy_event_id: number | null;
}
export interface SharedBill {
  bill_id: string;
  label: string;
  revision: string;
  explanation: string | null;
  needs_review: boolean;
}

// A confirmed, recipient-specific explanation is the explicit sharing boundary.
// Ledger membership alone never exposes private owner notes or another person's share.
export function sharedBills(
  db: Database.Database,
  contact: string,
): SharedBill[] {
  const rows = db
    .prepare(
      "SELECT bill_id,explanation,revision FROM bill_explanations WHERE contact_id=? AND state='confirmed' ORDER BY updated_at DESC",
    )
    .all(contact) as {
    bill_id: string;
    explanation: string;
    revision: string;
  }[];
  return rows.flatMap((row) => {
    try {
      const revision = billRevision(db, row.bill_id);
      return [
        {
          bill_id: row.bill_id,
          label: billLabel(db, {
            source_ids: JSON.stringify([
              row.bill_id.slice(row.bill_id.indexOf(":") + 1),
            ]),
          }),
          revision,
          explanation: row.revision === revision ? row.explanation : null,
          needs_review: row.revision !== revision,
        },
      ];
    } catch {
      return [];
    }
  });
}
export function topic(
  db: Database.Database,
  id: string,
  contact?: string,
): Topic {
  const row = db
    .prepare(
      "SELECT * FROM conversation_topics WHERE id=? AND (? IS NULL OR contact_id=?)",
    )
    .get(id, contact ?? null, contact ?? null) as Topic | undefined;
  if (!row) throw new Error("Unknown conversation topic");
  return row;
}
export function ensureTopic(
  db: Database.Database,
  contact: string,
  billId: string | null,
  label = "Question about a shared expense",
): Topic {
  if (billId) {
    const shared = sharedBills(db, contact).find((b) => b.bill_id === billId);
    if (!shared)
      throw new Error(
        "This bill has no confirmed information shared with this contact",
      );
    label = shared.label;
    const existing = db
      .prepare(
        "SELECT * FROM conversation_topics WHERE contact_id=? AND bill_id=?",
      )
      .get(contact, billId) as Topic | undefined;
    if (existing) return existing;
  }
  const id = randomUUID(),
    at = new Date().toISOString();
  db.prepare(
    "INSERT INTO conversation_topics(id,contact_id,bill_id,label,created_at,updated_at) VALUES (?,?,?,?,?,?)",
  ).run(id, contact, billId, label, at, at);
  return topic(db, id, contact);
}
export function focusTopic(db: Database.Database, selected: Topic): void {
  db.prepare(
    "INSERT INTO conversation_focus(contact_id,topic_id,updated_at) VALUES (?,?,?) ON CONFLICT(contact_id) DO UPDATE SET topic_id=excluded.topic_id,updated_at=excluded.updated_at",
  ).run(selected.contact_id, selected.id, new Date().toISOString());
}

// One chronological view of what this person actually said and actually received.
// Read legacy stores too; migrations do not replay messages or duplicate evidence.
export function visibleHistory(
  db: Database.Database,
  contact: string,
  before = Number.MAX_SAFE_INTEGER,
) {
  return db
    .prepare(
      `SELECT * FROM (
    SELECT 'recipient' AS speaker,text,created_at AS at,message_id,topic_id,'input' AS source
      FROM split_inbox WHERE contact_id=@contact AND id<@before
    UNION ALL SELECT 'violet',text,COALESCE(sent_at,created_at),telegram_message_id,topic_id,'split_delivery'
      FROM split_outbox WHERE contact_id=@contact AND audience='recipient' AND status='sent'
    UNION ALL SELECT CASE WHEN kind='owner_relay' THEN 'owner_relay' ELSE 'violet' END,text,sent_at,telegram_message_id,NULL,'bill_delivery'
      FROM payment_chat_outbox WHERE contact_id=@contact AND kind!='owner_alert' AND status='sent'
    UNION ALL SELECT 'violet',message,sent_at,telegram_message_id,NULL,'payment_request'
      FROM payment_requests WHERE contact_id=@contact AND status='sent'
    UNION ALL SELECT 'recipient',e.text,e.created_at,e.message_id,NULL,'legacy_input'
      FROM payment_chat_events e WHERE e.contact_id=@contact AND NOT EXISTS
      (SELECT 1 FROM split_inbox i WHERE i.contact_id=e.contact_id AND i.message_id=e.message_id)
  ) ORDER BY at DESC,message_id DESC LIMIT 60`,
    )
    .all({ contact, before })
    .reverse();
}
export function topicPacket(
  db: Database.Database,
  contact: string,
  replyTo?: number | null,
) {
  const topics = db
    .prepare(
      "SELECT * FROM conversation_topics WHERE contact_id=? ORDER BY updated_at DESC LIMIT 50",
    )
    .all(contact) as Topic[];
  const focus = db
    .prepare("SELECT topic_id FROM conversation_focus WHERE contact_id=?")
    .get(contact) as { topic_id: string } | undefined;
  const reply = replyTo
    ? (db
        .prepare(
          `SELECT topic_id FROM split_outbox WHERE contact_id=? AND audience='recipient' AND status='sent' AND telegram_message_id=? AND topic_id IS NOT NULL
    UNION ALL SELECT topic_id FROM split_inbox WHERE contact_id=? AND message_id=? AND topic_id IS NOT NULL LIMIT 1`,
        )
        .get(contact, replyTo, contact, replyTo) as
        | { topic_id: string }
        | undefined)
    : undefined;
  const replyMessage = replyTo
    ? db
        .prepare(
          `SELECT text FROM split_outbox WHERE contact_id=@contact AND audience='recipient' AND status='sent' AND telegram_message_id=@message
    UNION ALL SELECT text FROM split_inbox WHERE contact_id=@contact AND message_id=@message
    UNION ALL SELECT text FROM payment_chat_outbox WHERE contact_id=@contact AND kind!='owner_alert' AND status='sent' AND telegram_message_id=@message
    UNION ALL SELECT message FROM payment_requests WHERE contact_id=@contact AND status='sent' AND telegram_message_id=@message LIMIT 1`,
        )
        .get({ contact, message: replyTo })
    : null;
  return {
    topics,
    reply_message: replyMessage ?? null,
    focused_topic_id: focus?.topic_id ?? null,
    reply_topic_id: reply?.topic_id ?? null,
    questions: db
      .prepare(
        "SELECT id,topic_id,question,state FROM conversation_questions WHERE contact_id=? ORDER BY created_at DESC LIMIT 30",
      )
      .all(contact),
  };
}
export function openQuestion(
  db: Database.Database,
  input: {
    contact: string;
    topic: Topic;
    inbox: number;
    text: string;
    kind: string;
    user: string;
  },
): Question {
  const existing = db
    .prepare("SELECT * FROM conversation_questions WHERE inbox_id=?")
    .get(input.inbox) as Question | undefined;
  if (existing) return existing;
  const id = randomUUID(),
    at = new Date().toISOString();
  db.prepare(
    "INSERT INTO conversation_questions(id,contact_id,topic_id,inbox_id,question,kind,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    id,
    input.contact,
    input.topic.id,
    input.inbox,
    input.text,
    input.kind,
    at,
    at,
  );
  const person = getTelegramRecipient(db, input.user)!;
  queueSplitMessage(db, {
    userId: input.user,
    audience: "owner",
    key: `question:${id}`,
    topicId: input.topic.id,
    questionId: id,
    text: `${person.counterparty_name} asked about ${input.topic.label}\n\n${input.text}\n\nReply here to clarify with Violet. Ask me to reply when you want your answer sent.`,
  });
  return db
    .prepare("SELECT * FROM conversation_questions WHERE id=?")
    .get(id) as Question;
}
export function getQuestion(db: Database.Database, id: string): Question {
  const q = db
    .prepare("SELECT * FROM conversation_questions WHERE id=?")
    .get(id) as Question | undefined;
  if (!q) throw new Error("Unknown conversation question");
  return q;
}
export function inspectConversation(
  db: Database.Database,
  id: string,
  owner?: OwnerContext,
) {
  requireOwner(owner);
  const q = getQuestion(db, id),
    t = topic(db, q.topic_id, q.contact_id);
  return {
    question: q,
    topic: t,
    trace_keys: db
      .prepare(
        "SELECT DISTINCT turn_key FROM conversation_traces WHERE expires_at>? AND (instr(payload,?)>0 OR turn_key=?)",
      )
      .all(new Date().toISOString(), q.id, `recipient:${q.inbox_id}`),
    shared_bills: sharedBills(db, q.contact_id),
    history: visibleHistory(db, q.contact_id),
    deliveries: db
      .prepare(
        "SELECT id,audience,text,status,error_code,answers_question FROM split_outbox WHERE question_id=? ORDER BY rowid",
      )
      .all(id),
  };
}
export function correctTopic(
  db: Database.Database,
  id: string,
  reference: string,
  owner?: OwnerContext,
) {
  requireOwner(owner);
  const q = getQuestion(db, id),
    bills = sharedBills(db, q.contact_id).some((b) => b.bill_id === reference)
      ? [reference]
      : billIds(db, reference);
  if (bills.length !== 1)
    throw new Error("Select one exact bill, not a bundled payment request");
  const shared = sharedBills(db, q.contact_id).find(
    (b) => b.bill_id === bills[0],
  );
  if (!shared)
    throw new Error(
      "Save a confirmed recipient-specific bill explanation before linking this conversation",
    );
  return db.transaction(() => {
    const old = topic(db, q.topic_id, q.contact_id);
    let target = old;
    // Reassign this question. Do not rename an established, different bill for every old turn.
    if (old.bill_id && old.bill_id !== shared.bill_id)
      target = ensureTopic(db, q.contact_id, shared.bill_id);
    else {
      const same = db
        .prepare(
          "SELECT * FROM conversation_topics WHERE contact_id=? AND bill_id=?",
        )
        .get(q.contact_id, shared.bill_id) as Topic | undefined;
      target = same ?? old;
      if (!same)
        db.prepare(
          "UPDATE conversation_topics SET bill_id=?,label=?,revision=revision+1,updated_at=? WHERE id=?",
        ).run(shared.bill_id, shared.label, new Date().toISOString(), old.id);
    }
    db.prepare(
      "UPDATE conversation_questions SET topic_id=?,updated_at=? WHERE id=?",
    ).run(target.id, new Date().toISOString(), q.id);
    if (q.inbox_id)
      db.prepare("UPDATE split_inbox SET topic_id=? WHERE id=?").run(
        target.id,
        q.inbox_id,
      );
    focusTopic(db, topic(db, target.id));
    traceTurn(
      db,
      `owner:${owner!.source}:${owner!.request_id}`,
      "topic_correction",
      { question_id: id, from: old.id, to: target.id, bill_id: shared.bill_id },
    );
    return inspectConversation(db, id, owner);
  })();
}
export async function replyToQuestion(
  db: Database.Database,
  input: { question_id: string; message: string; answers_question: boolean },
  owner?: OwnerContext,
  send?: SendPaymentMessage,
) {
  const actor = requireOwner(owner),
    q = getQuestion(db, input.question_id),
    t = topic(db, q.topic_id, q.contact_id);
  if (!input.message.trim() || input.message.length > 1800)
    throw new Error("Reply must contain 1-1800 characters");
  const connection = db
    .prepare(
      "SELECT telegram_user_id FROM telegram_contributors WHERE contact_id=? AND status='active'",
    )
    .get(q.contact_id) as { telegram_user_id: string } | undefined;
  if (!connection) throw new Error("Recipient is no longer connected");
  const key = `conversation-reply:${actor.source}:${actor.request_id}:${q.id}`;
  const existing = db
    .prepare(
      "SELECT text,answers_question FROM split_outbox WHERE dedupe_key=?",
    )
    .get(key) as { text: string; answers_question: number } | undefined;
  const text = `About ${t.label}:\n\n${input.message.replace(/\u2014/g, ", ")}`;
  if (
    existing &&
    (existing.text !== text ||
      Boolean(existing.answers_question) !== input.answers_question)
  )
    throw new Error(
      "This turn already queued a different reply; inspect delivery first",
    );
  db.transaction(() => {
    queueSplitMessage(db, {
      userId: connection.telegram_user_id,
      audience: "recipient",
      key,
      text,
      topicId: t.id,
      questionId: q.id,
      answersQuestion: input.answers_question,
    });
    if (input.answers_question)
      db.prepare(
        "UPDATE conversation_questions SET state='reply_queued',updated_at=? WHERE id=? AND state!='answered'",
      ).run(new Date().toISOString(), q.id);
  })();
  await deliverSplitMessages(db, { send });
  return {
    question_id: q.id,
    ...(db
      .prepare(
        "SELECT text,status,error_code FROM split_outbox WHERE dedupe_key=?",
      )
      .get(key) as object),
  };
}

// Resolve old owner notifications without rewriting legacy evidence or sending anything.
export function ownerQuestionReference(
  db: Database.Database,
  chat: string,
  thread?: number,
  message?: number,
): string | undefined {
  if (!message) return undefined;
  const remembered = db
    .prepare(
      "SELECT question_id FROM owner_conversation_messages WHERE chat_id=? AND thread_id=? AND message_id=?",
    )
    .get(chat, thread ?? 0, message) as { question_id: string } | undefined;
  if (remembered) return remembered.question_id;
  const direct = db
    .prepare(
      "SELECT question_id FROM split_outbox WHERE audience='owner' AND status='sent' AND chat_id=? AND thread_id IS ? AND telegram_message_id=? AND question_id IS NOT NULL",
    )
    .get(chat, thread ?? null, message) as { question_id: string } | undefined;
  if (direct) return direct.question_id;
  const old = db
    .prepare(
      `SELECT e.* FROM payment_chat_events e JOIN payment_chat_outbox o ON o.event_id=e.id
    WHERE o.kind='owner_alert' AND o.status='sent' AND o.chat_id=? AND o.thread_id IS ? AND o.telegram_message_id=?`,
    )
    .get(chat, thread ?? null, message) as
    | {
        id: number;
        contact_id: string;
        text: string;
        intent: string;
        created_at: string;
      }
    | undefined;
  if (!old) return undefined;
  const prior = db
    .prepare("SELECT id FROM conversation_questions WHERE legacy_event_id=?")
    .get(old.id) as { id: string } | undefined;
  if (prior) return prior.id;
  const t = ensureTopic(db, old.contact_id, null),
    id = randomUUID();
  db.prepare(
    "INSERT INTO conversation_questions(id,contact_id,topic_id,legacy_event_id,question,kind,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)",
  ).run(
    id,
    old.contact_id,
    t.id,
    old.id,
    old.text,
    old.intent,
    old.created_at,
    new Date().toISOString(),
  );
  return id;
}
