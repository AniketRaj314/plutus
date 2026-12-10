import { refreshQuestionDeliveryStates } from "../payments/split-outbox";
import { z } from "zod";
import type { V2ToolDefinition } from "../agent/v2-tools";
import { requireOwner } from "../payments/requests";
import { inspectConversation, correctTopic, replyToQuestion } from "./store";

const id = z.string().min(1).max(120),
  text = { type: "string" };
const object = (
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({ type: "object", properties, required, additionalProperties: false });
export const conversationTools: V2ToolDefinition[] = [
  {
    name: "list_conversation_questions",
    requiresOwner: true,
    description:
      "List private conversation questions and their reply/delivery state. These are questions, not payment requests. No message is sent. Use the question ID for inspection, topic correction and authorized replies.",
    parameters: object({
      contact_id: text,
      offset: { type: "integer", minimum: 0 },
    }),
    handler: (db, args, owner) => {
      requireOwner(owner);
      const a = z
        .object({
          contact_id: id.optional(),
          offset: z.number().int().min(0).default(0),
        })
        .strict()
        .parse(args);
      return db
        .prepare(
          `SELECT q.*,t.label,c.display_name FROM conversation_questions q JOIN conversation_topics t ON t.id=q.topic_id JOIN contacts c ON c.id=q.contact_id
        WHERE (? IS NULL OR q.contact_id=?) ORDER BY q.created_at DESC LIMIT 30 OFFSET ?`,
        )
        .all(a.contact_id ?? null, a.contact_id ?? null, a.offset);
    },
  },
  {
    name: "inspect_conversation",
    requiresOwner: true,
    description:
      "Read the actual question, selected bill, confirmed shareable facts, delivered conversation and reply statuses. Owner-only. Inspect before answering or correcting. A historical bill share is distinct from a current net balance.",
    parameters: object({ question_id: text }, ["question_id"]),
    handler: (db, args, owner) => {
      requireOwner(owner);
      return inspectConversation(db, id.parse(args.question_id), owner);
    },
  },
  {
    name: "correct_conversation_topic",
    requiresOwner: true,
    description:
      "After the owner identifies the intended bill, persist that question's corrected bill association and conversational focus. First save a confirmed recipient-specific explanation for that bill. This does not send a message or change the ledger. Do not leave corrections only in chat prose.",
    parameters: object({ question_id: text, reference_id: text }, [
      "question_id",
      "reference_id",
    ]),
    handler: (db, args, owner) => {
      requireOwner(owner);
      return correctTopic(
        db,
        id.parse(args.question_id),
        id.parse(args.reference_id),
        owner,
      );
    },
  },
  {
    name: "reply_to_conversation",
    requiresOwner: true,
    description:
      "Send the owner's explicitly authorized answer to this exact question and person. Preserve their intended meaning. answers_question=true only when the authorized reply actually answers the original question, never for an acknowledgement or context-update notice. Report the returned actual text and delivery status. This never requests payment or changes a balance.",
    parameters: object(
      {
        question_id: text,
        message: text,
        answers_question: { type: "boolean" },
      },
      ["question_id", "message", "answers_question"],
    ),
    handler: (db, args, owner) => {
      requireOwner(owner);
      return replyToQuestion(
        db,
        z
          .object({
            question_id: id,
            message: z.string().min(1).max(1800),
            answers_question: z.boolean(),
          })
          .strict()
          .parse(args),
        owner,
      );
    },
  },
  {
    name: "manage_conversation_delivery",
    requiresOwner: true,
    description:
      "Cancel a queued topic reply or explicitly retry a failed/uncertain delivery. An uncertain retry can duplicate a message: require the owner's explicit acceptance of that risk. Inspect the question and its delivery first. Recheck current context and permissions before sending. Never retry automatically.",
    parameters: object(
      {
        delivery_id: text,
        action: { type: "string", enum: ["cancel", "retry"] },
        accept_duplicate_risk: { type: "boolean" },
      },
      ["delivery_id", "action"],
    ),
    handler: (db, args, owner) => {
      requireOwner(owner);
      const a = z
        .object({
          delivery_id: id,
          action: z.enum(["cancel", "retry"]),
          accept_duplicate_risk: z.boolean().default(false),
        })
        .strict()
        .parse(args);
      const row = db
        .prepare(
          "SELECT id,status,question_id FROM split_outbox WHERE id=? AND question_id IS NOT NULL",
        )
        .get(a.delivery_id) as
        | { id: string; status: string; question_id: string }
        | undefined;
      if (!row) throw new Error("Unknown conversation delivery");
      if (
        a.action === "retry" &&
        row.status === "uncertain" &&
        !a.accept_duplicate_risk
      )
        throw new Error("Explicit duplicate-risk approval is required");
      if (a.action === "cancel")
        db.prepare(
          "UPDATE split_outbox SET status='cancelled' WHERE id=? AND status='queued'",
        ).run(row.id);
      else
        db.prepare(
          "UPDATE split_outbox SET status='queued',next_attempt_at=?,lease_until=NULL WHERE id=? AND status IN ('failed','uncertain')",
        ).run(new Date().toISOString(), row.id);
      refreshQuestionDeliveryStates(db);
      return inspectConversation(db, row.question_id, owner);
    },
  },
  {
    name: "inspect_conversation_trace",
    requiresOwner: true,
    description:
      "Read private diagnostic events for one recipient or owner turn (recipient:inbox_id or owner:source:request_id). Includes supplied context and tool activity. Diagnostics expire after 30 days, conversation evidence does not. Never copy real data into public issues or logs.",
    parameters: object({ turn_key: text }, ["turn_key"]),
    handler: (db, args, owner) => {
      requireOwner(owner);
      return db
        .prepare(
          "SELECT stage,payload,created_at FROM conversation_traces WHERE turn_key=? AND expires_at>? ORDER BY id",
        )
        .all(id.parse(args.turn_key), new Date().toISOString());
    },
  },
];
