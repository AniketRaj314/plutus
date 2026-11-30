import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { requireOwner, type OwnerContext } from "./requests";
import {
  calculateSplit,
  inspectSplit,
  reviewSplit,
  splitDataSchema,
  type SplitDraft,
} from "./split-drafts";
import { queueSplitMessage, ownerDestination } from "./split-outbox";
import { getTelegramRecipient } from "../telegram/access";

interface ReviewItem {
  id: string;
  revision: number;
  data: string;
  contact_id: string;
  user_id: string;
  contact_version: number;
  separate_review: boolean;
}
interface ReviewBatch {
  id: string;
  created_by: string;
  request_id: string;
  items: string;
  summary: string;
  expires_at: string;
  result: string | null;
}
export interface ReviewResult {
  approved: string[];
  skipped: Array<{ id: string; reason: string }>;
}

export function prepareSplitReviewBatch(
  db: Database.Database,
  ids: string[],
  context?: OwnerContext,
) {
  const owner = requireOwner(context);
  if (ids.length < 1 || ids.length > 25 || new Set(ids).size !== ids.length)
    throw new Error("Select between one and 25 distinct submitted proposals.");
  return db.transaction(() => {
    const batchId = randomUUID();
    const lines: string[] = [];
    const items: ReviewItem[] = ids.map((id, index) => {
      const d = db.prepare("SELECT * FROM split_drafts WHERE id=?").get(id) as
        | SplitDraft
        | undefined;
      if (!d || d.status !== "submitted")
        throw new Error("Only submitted proposals can enter a review summary.");
      const person = getTelegramRecipient(db, d.user_id);
      if (
        !person ||
        person.contact_id !== d.contact_id ||
        person.delivery_status !== "ready"
      )
        throw new Error(
          "A selected sender is no longer connected. Review that entry separately.",
        );
      const version = (
        db
          .prepare("SELECT version FROM contacts WHERE id=?")
          .get(d.contact_id) as { version: number }
      ).version;
      const data = splitDataSchema.parse(JSON.parse(d.data));
      const sums = calculateSplit(data);
      const inspection = inspectSplit(db, id, owner);
      const duplicate = inspection.possible_duplicates.length > 0;
      const amount =
        (data.payer === "aniket" ? sums.sender_paise : sums.owner_paise) / 100;
      lines.push(
        `${index + 1}. ${person.counterparty_name}: ${data.title} (${data.date})\n` +
          `${data.payer === "aniket" ? "Owes you" : "You owe them"} ₹${amount.toFixed(2)} · ${data.amount_basis === "owed_share" ? "reported share only" : `bill total ₹${(sums.total_paise / 100).toFixed(2)}`} · ${inspection.receipt_count} receipt(s)` +
          (duplicate ? "\nPossible duplicate: separate review required." : ""),
      );
      return {
        id: d.id,
        revision: d.revision,
        data: d.data,
        contact_id: d.contact_id,
        user_id: d.user_id,
        contact_version: version,
        separate_review: duplicate,
      };
    });
    const summary = `Pending expense review (${items.length} entries)\n\n${lines.join("\n\n")}\n\nReply “Approve all shown” to approve only these reviewed versions. Changed, duplicate-flagged or otherwise blocked entries stay pending for separate review. Newly submitted expenses are not included. No balances have changed.`;
    const now = new Date();
    db.prepare(
      "INSERT INTO split_review_batches(id,created_by,request_id,items,summary,created_at,expires_at) VALUES (?,?,?,?,?,?,?)",
    ).run(
      batchId,
      owner.actor,
      owner.request_id,
      JSON.stringify(items),
      summary,
      now.toISOString(),
      new Date(now.getTime() + 86400000).toISOString(),
    );
    queueSplitMessage(db, {
      userId: items[0].user_id,
      audience: "owner",
      key: `batch-review:${batchId}`,
      text: summary,
    });
    return {
      id: batchId,
      status: "queued",
      summary,
      entries: items.map((i) => ({
        id: i.id,
        revision: i.revision,
        separate_review: i.separate_review,
      })),
    };
  })();
}

export function inspectSplitReviewBatch(
  db: Database.Database,
  id: string,
  context?: OwnerContext,
) {
  requireOwner(context);
  const batch = db
    .prepare("SELECT * FROM split_review_batches WHERE id=?")
    .get(id) as ReviewBatch | undefined;
  if (!batch) throw new Error("Unknown owner review summary.");
  return {
    id: batch.id,
    summary: batch.summary,
    expires_at: batch.expires_at,
    result: batch.result ? (JSON.parse(batch.result) as ReviewResult) : null,
    entries: (JSON.parse(batch.items) as ReviewItem[]).map((item) => ({
      id: item.id,
      reviewed_revision: item.revision,
      separate_review: item.separate_review,
      current: db
        .prepare("SELECT revision,status FROM split_drafts WHERE id=?")
        .get(item.id),
    })),
    deliveries: db
      .prepare(
        "SELECT id,status,error_code FROM split_outbox WHERE dedupe_key=? OR dedupe_key LIKE ?",
      )
      .all(`batch-review:${id}`, `batch-review:${id}:part:%`),
  };
}

export function approveSplitReviewBatch(
  db: Database.Database,
  id: string,
  context?: OwnerContext,
): ReviewResult {
  const owner = requireOwner(context);
  if (
    owner.split_review ||
    (owner.split_review_batch && owner.split_review_batch !== id)
  )
    throw new Error("Approval must refer to the exact reviewed queue summary.");
  return db.transaction(() => {
    const batch = db
      .prepare("SELECT * FROM split_review_batches WHERE id=?")
      .get(id) as ReviewBatch | undefined;
    if (!batch) throw new Error("Unknown owner review summary.");
    if (batch.request_id === owner.request_id)
      throw new Error(
        "Review the summary first, then approve it in a separate message.",
      );
    if (batch.result) return JSON.parse(batch.result) as ReviewResult;
    if (Date.parse(batch.expires_at) <= Date.now())
      throw new Error("This review summary expired. Request a fresh one.");
    const deliveries = db
      .prepare(
        "SELECT status,chat_id,thread_id FROM split_outbox WHERE audience='owner' AND (dedupe_key=? OR dedupe_key LIKE ?)",
      )
      .all(`batch-review:${id}`, `batch-review:${id}:part:%`) as Array<{
      status: string;
      chat_id: string;
      thread_id: number | null;
    }>;
    const destination = ownerDestination();
    if (
      !deliveries.length ||
      deliveries.some(
        (row) =>
          row.status !== "sent" ||
          row.chat_id !== destination.chat ||
          row.thread_id !== destination.thread,
      )
    )
      throw new Error(
        "The complete review summary has not been delivered to the current owner destination.",
      );
    const result: ReviewResult = { approved: [], skipped: [] };
    for (const item of JSON.parse(batch.items) as ReviewItem[]) {
      const current = db
        .prepare("SELECT * FROM split_drafts WHERE id=?")
        .get(item.id) as SplitDraft | undefined;
      const contact = db
        .prepare("SELECT version FROM contacts WHERE id=?")
        .get(item.contact_id) as { version: number } | undefined;
      let reason: string | undefined;
      if (
        !current ||
        current.status !== "submitted" ||
        current.revision !== item.revision ||
        current.data !== item.data
      )
        reason = "The proposal changed or was already reviewed.";
      else if (contact?.version !== item.contact_version)
        reason = "The contact's permissions changed.";
      else if (item.separate_review)
        reason =
          "The summary flagged a possible duplicate; review it separately.";
      if (!reason) {
        try {
          reviewSplit(
            db,
            { id: item.id, revision: item.revision, action: "approve" },
            { ...owner, split_review_batch: undefined },
          );
          result.approved.push(item.id);
        } catch (error) {
          reason =
            error instanceof Error
              ? error.message
              : "Separate review is required.";
        }
      }
      if (reason) result.skipped.push({ id: item.id, reason });
    }
    db.prepare("UPDATE split_review_batches SET result=? WHERE id=?").run(
      JSON.stringify(result),
      id,
    );
    return result;
  })();
}

export function ownerSplitBatchReference(
  db: Database.Database,
  chat: string,
  thread: number | undefined,
  messageId?: number,
): string | undefined {
  if (!messageId) return undefined;
  const row = db
    .prepare(
      `SELECT b.id FROM split_review_batches b JOIN split_outbox o
    ON o.dedupe_key='batch-review:'||b.id OR o.dedupe_key LIKE 'batch-review:'||b.id||':part:%'
    WHERE o.audience='owner' AND o.status='sent' AND o.chat_id=? AND o.thread_id IS ? AND o.telegram_message_id=?`,
    )
    .get(chat, thread ?? null, messageId) as { id: string } | undefined;
  return row?.id;
}
