import { createHash } from "node:crypto";
import { ownerQuestionReference } from "../conversations/store";
import TelegramBot from "node-telegram-bot-api";
import type Database from "better-sqlite3";
import { getContext, setContext, deleteContext } from "../db/queries";
import { runAgent } from "../agent/runner";
import type { runContributorAgent } from "../agent/contributor";
import {
  claimTelegramContributorInvite,
  getTelegramRecipient,
} from "./access";
import { handleRecipientMessage, processRecipientConversations } from "../payments/replies";
import { ownerReplyRequest } from "../payments/chat-delivery";
import type { AnswerRecipient } from "../payments/recipient-agent";
import type { SendPaymentMessage } from "../payments/delivery";
import { agentErrorLogLine, recordAgentError } from "../agent/diagnostics";
import { renderTelegramChunks, telegramHtmlToPlainText } from "./render";
import {
  loadTelegramImage,
  TelegramImageError,
  type TelegramImageDocument,
  type TelegramPhotoSize,
} from "./media";
import type { AgentImageInput } from "../agent/image-input";
import { acceptSplitMessage, processSplitInbox, SplitInputError, type AnswerSplit } from "../payments/split-conversation";
import { approveSplitReviewBatch, ownerSplitBatchReference } from "../payments/split-review-queue";
import { reviewSplit } from "../payments/split-drafts";
import { deliverSplitMessages, ownerSplitReference } from "../payments/split-outbox";

const MESSAGE_MAP_KEY = "telegram_message_map";
const PENDING_REBALANCE_KEY = "pending_rebalance_message";

let botInstance: TelegramBot | null = null;

export function isTelegramFormattingError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as {
    message?: string;
    response?: { statusCode?: number; body?: { description?: string } };
  };
  const message = [candidate.message, candidate.response?.body?.description]
    .filter(Boolean)
    .join(" ");
  return (
    candidate.response?.statusCode === 400 &&
    /(?:can(?:not|'t) parse entities|unsupported start tag|can't find end tag)/i.test(message)
  );
}

function getBot(): TelegramBot {
  if (!botInstance) {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    if (!token) throw new Error("Missing TELEGRAM_BOT_TOKEN");
    botInstance = new TelegramBot(token);
  }
  return botInstance;
}

function getChatId(): string {
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!chatId) throw new Error("Missing TELEGRAM_CHAT_ID");
  return chatId;
}

function getThreadId(): number {
  const threadId = process.env.TELEGRAM_THREAD_ID;
  if (!threadId) throw new Error("Missing TELEGRAM_THREAD_ID");
  return Number(threadId);
}

export interface TelegramAccessStatus {
  webhook_secret_configured: boolean;
  owner_identity_configured: boolean;
  valid: boolean;
}

export type TelegramActor =
  | { role: "owner"; telegram_user_id: string; name: "Aniket" }
  | { role: "contributor" | "recipient"; telegram_user_id: string; name: string; contact_id: string };

export function getTelegramAccessStatus(): TelegramAccessStatus {
  const ownerId = process.env.TELEGRAM_OWNER_USER_ID?.trim() ?? "";
  const webhookSecret = process.env.TELEGRAM_WEBHOOK_SECRET?.trim() ?? "";
  return {
    webhook_secret_configured: Boolean(webhookSecret),
    owner_identity_configured: Boolean(ownerId),
    valid: Boolean(webhookSecret) && Boolean(ownerId),
  };
}

export function createBot(): TelegramBot {
  return getBot();
}

export async function sendMessage(text: string, replyToMessageId?: number): Promise<number> {
  return sendMessageToChat(getChatId(), text, {
    thread_id: getThreadId(),
    reply_to_message_id: replyToMessageId,
  });
}

export async function sendMessageToChat(
  chatId: string | number,
  text: string,
  options: { thread_id?: number; reply_to_message_id?: number } = {}
): Promise<number> {
  const bot = getBot();
  const chunks = renderTelegramChunks(text);
  let firstMessageId: number | null = null;

  for (const [index, chunk] of chunks.entries()) {
    const sendOptions = {
      message_thread_id: options.thread_id,
      reply_to_message_id: index === 0 ? options.reply_to_message_id : undefined,
    };
    try {
      const message = await bot.sendMessage(chatId, chunk, {
        ...sendOptions,
        parse_mode: "HTML",
      });
      firstMessageId ??= message.message_id;
    } catch (err) {
      if (!isTelegramFormattingError(err)) throw err;
      console.warn(
        "[telegram] HTML formatting rejected; retrying as plain text:",
        err instanceof Error ? err.message : err
      );
      const message = await bot.sendMessage(chatId, telegramHtmlToPlainText(chunk), sendOptions);
      firstMessageId ??= message.message_id;
    }
  }

  if (firstMessageId === null) throw new Error("Telegram message was empty");
  return firstMessageId;
}

export async function sendTypingAction(): Promise<void> {
  return sendTypingActionToChat(getChatId(), getThreadId());
}

export async function sendTypingActionToChat(
  chatId: string | number,
  threadId?: number
): Promise<void> {
  try {
    await getBot().sendChatAction(chatId, "typing", { message_thread_id: threadId });
  } catch (err) {
    console.error("[telegram] failed to send typing action:", err instanceof Error ? err.message : err);
  }
}

export async function editMessage(messageId: number, newText: string): Promise<void> {
  try {
    const bot = getBot();
    const chatId = getChatId();
    const [rendered] = renderTelegramChunks(newText);

    try {
      await bot.editMessageText(rendered, {
        chat_id: chatId,
        message_id: messageId,
        parse_mode: "HTML",
      });
    } catch (err) {
      if (!isTelegramFormattingError(err)) throw err;
      console.warn(
        "[telegram] HTML formatting rejected for edit; retrying as plain text:",
        err instanceof Error ? err.message : err
      );
      await bot.editMessageText(telegramHtmlToPlainText(rendered), {
        chat_id: chatId,
        message_id: messageId,
      });
    }
  } catch (err) {
    // Telegram rejects edits on messages older than 48h, and the original
    // message may have been deleted by the user — neither should crash the caller.
    console.error(`[telegram] failed to edit message ${messageId}:`, err instanceof Error ? err.message : err);
  }
}

export async function registerWebhook(): Promise<void> {
  const webhookUrl = process.env.WEBHOOK_URL;
  if (!webhookUrl) {
    console.log("[telegram] WEBHOOK_URL not set, skipping webhook registration (use ngrok for local testing)");
    return;
  }

  const secretToken = process.env.TELEGRAM_WEBHOOK_SECRET;
  if (!secretToken) {
    console.error(
      "[telegram] TELEGRAM_WEBHOOK_SECRET not set — refusing to register an unverifiable webhook"
    );
    return;
  }
  const accessStatus = getTelegramAccessStatus();
  if (!accessStatus.valid) {
    console.error(
      "[telegram] access control is not configured; incoming messages will fail closed until TELEGRAM_OWNER_USER_ID and TELEGRAM_WEBHOOK_SECRET are valid"
    );
  }

  try {
    const bot = getBot();
    const url = `${webhookUrl.replace(/\/$/, "")}/webhook/telegram`;
    await bot.setWebHook(url, secretToken ? { secret_token: secretToken } : undefined);
    console.log(`[telegram] webhook registered: ${url}${secretToken ? " (with secret_token)" : ""}`);
  } catch (err) {
    console.error("[telegram] failed to register webhook:", err);
  }
}

export async function flushPendingRebalanceMessage(db: Database.Database): Promise<void> {
  const row = getContext(db, PENDING_REBALANCE_KEY);
  if (!row?.value) return;

  try {
    await sendMessage(row.value);
    deleteContext(db, PENDING_REBALANCE_KEY);
    console.log("[telegram] flushed pending rebalance message from startup");
  } catch (err) {
    console.error("[telegram] failed to send pending rebalance message on startup:", err);
  }
}

// -- message <-> transaction mapping (for reply threading) --

function getMessageMap(db: Database.Database): Record<string, string> {
  const row = getContext(db, MESSAGE_MAP_KEY);
  if (!row?.value) return {};
  try {
    const parsed = JSON.parse(row.value);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function scopedMessageKey(chatId: string | number, messageId: number): string {
  return `${String(chatId)}:${messageId}`;
}

export function recordTransactionMessage(
  db: Database.Database,
  messageId: number,
  transactionId: string,
  chatId: string | number = getChatId()
): void {
  const map = getMessageMap(db);
  map[scopedMessageKey(chatId, messageId)] = transactionId;
  setContext(db, MESSAGE_MAP_KEY, JSON.stringify(map));
}

export function getTransactionIdForMessage(
  db: Database.Database,
  messageId: number,
  chatId: string | number = getChatId()
): string | undefined {
  const map = getMessageMap(db);
  return map[scopedMessageKey(chatId, messageId)] ?? map[String(messageId)];
}

export function getMessageIdForTransaction(db: Database.Database, transactionId: string): number | undefined {
  const map = getMessageMap(db);
  const entry = Object.entries(map).find(([, txId]) => txId === transactionId);
  if (!entry) return undefined;
  const messageId = entry[0].includes(":") ? entry[0].split(":").at(-1) : entry[0];
  return messageId ? Number(messageId) : undefined;
}

// -- incoming webhook updates --

export interface TelegramIncomingMessage {
  date?: number;
  message_id: number;
  chat: { id: number | string; type?: "private" | "group" | "supergroup" | "channel" };
  from?: {
    id: number | string;
    is_bot?: boolean;
    username?: string;
    first_name?: string;
    last_name?: string;
  };
  message_thread_id?: number;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  document?: TelegramImageDocument;
  reply_to_message?: { message_id: number };
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramIncomingMessage;
  callback_query?: { id:string; from:{id:number|string;is_bot?:boolean}; data?:string; message?:TelegramIncomingMessage };
}

export function resolveTelegramActor(
  db: Database.Database,
  message: TelegramIncomingMessage
): TelegramActor | null {
  const senderId = message.from?.id;
  if (senderId === undefined || message.from?.is_bot) return null;
  if (!getTelegramAccessStatus().valid) return null;
  const sender = String(senderId);
  const ownerId = process.env.TELEGRAM_OWNER_USER_ID?.trim();
  if (!ownerId) return null;

  if (sender === ownerId) {
    const isDirect = message.chat.type === "private" || String(message.chat.id) === sender;
    const isConfiguredOwnerTopic =
      String(message.chat.id) === String(process.env.TELEGRAM_CHAT_ID ?? "") &&
      message.message_thread_id === Number(process.env.TELEGRAM_THREAD_ID);
    return isDirect || isConfiguredOwnerTopic
      ? { role: "owner", telegram_user_id: sender, name: "Aniket" }
      : null;
  }

  const contributor = getTelegramRecipient(db, sender);
  if (contributor && message.chat.type === "private" && String(message.chat.id) === contributor.private_chat_id)
    return {
      role: contributor.role,
      telegram_user_id: sender,
      name: contributor.counterparty_name,
      contact_id: contributor.contact_id,
    };
  return null;
}

interface TelegramHandlerDependencies {
  answerSplit?: AnswerSplit;
  runOwnerAgent?: typeof runAgent;
  runContributorAgent?: typeof runContributorAgent;
  sendToIncomingChat?: typeof sendMessageToChat;
  sendOwnerMessage?: typeof sendMessage;
  sendTyping?: typeof sendTypingActionToChat;
  answerCallback?: (id:string)=>Promise<unknown>;
  loadImages?: (message: TelegramIncomingMessage) => Promise<AgentImageInput[]>;
  answerRecipient?: AnswerRecipient;
  sendConversationMessage?: SendPaymentMessage;
}

export function parseTelegramContributorClaim(text: string): string | null {
  const match = text
    .trim()
    .match(/^\/(?:join|start)(?:@[A-Za-z0-9_]+)?(?:\s+)(?:plutus_)?([A-Za-z0-9_-]{24,})$/i);
  return match?.[1] ?? null;
}

export async function handleTelegramUpdate(
  db: Database.Database,
  update: TelegramUpdate,
  dependencies: TelegramHandlerDependencies = {}
): Promise<void> {
  let message = update.message;
  if(update.callback_query) {
    const callback=update.callback_query, original=callback.message;
    const match=callback.data?.match(/^cv:(review|approve|reject|explain):([a-f0-9-]{36})$/);
    if(!original || !match)return;
    const candidate={...original,from:callback.from};
    const actor=resolveTelegramActor(db,candidate);
    if(!actor)return;
    const row=db.prepare("SELECT * FROM split_outbox WHERE id=? AND status='sent' AND chat_id=? AND thread_id IS ? AND telegram_message_id=?")
      .get(match[2],String(original.chat.id),original.message_thread_id??null,original.message_id) as
      {audience:string;user_id:string;question_id:string|null;topic_id:string|null;draft_id:string|null}|undefined;
    if(!row || (row.audience==='owner' ? actor.role!=='owner' : actor.telegram_user_id!==row.user_id))return;
    if(match[1]==='review' && (!row.question_id || actor.role!=='owner'))return;
    if(['approve','reject'].includes(match[1]) && (!row.draft_id || actor.role!=='owner'))return;
    if(match[1]==='explain' && (!row.topic_id || actor.role==='owner'))return;
    await (dependencies.answerCallback ?? (id=>getBot().answerCallbackQuery(id)))(callback.id);
    const callbackMessageId=-Number.parseInt(createHash('sha256').update(callback.id).digest('hex').slice(0,12),16);
    message={...candidate,message_id:callbackMessageId,date:Math.floor(Date.now()/1000),photo:undefined,document:undefined,caption:undefined,
      reply_to_message:{message_id:original.message_id},
      text:match[1]==='review' ? 'Review this question and suggest an answer. Do not send it yet.' :
        match[1]==='explain' ? 'Please explain my recorded share for this bill.' : match[1]};
  }
  if (!message) return;
  // Callback IDs deduplicate internal turns; replies must target a real Telegram message.
  const responseMessageId = update.callback_query?.message?.message_id ?? message.message_id;
  const hasImage = Boolean(message.photo?.length || message.document);
  if (!message.text && !message.caption && !hasImage) return;

  const claimToken = message.text ? parseTelegramContributorClaim(message.text) : null;
  if (claimToken) {
    const senderId = message.from?.id;
    const sendIncoming = dependencies.sendToIncomingChat ?? sendMessageToChat;
    if (senderId === undefined || message.from?.is_bot || !getTelegramAccessStatus().valid) return;
    if (message.chat.type !== "private" || String(message.chat.id) !== String(senderId)) return;
    try {
      const claim = claimTelegramContributorInvite(db, {
        claim_token: claimToken,
        telegram_user_id: String(senderId),
        owner_telegram_user_id: process.env.TELEGRAM_OWNER_USER_ID as string,
        username: message.from?.username,
      });
      await sendIncoming(
        message.chat.id,
        claim.contributor.role === "contributor"
          ? `Access confirmed as ${claim.contributor.counterparty_name}. You can discuss shared expenses in either direction, upload receipts for Aniket to approve, and see your shared tab with him. Use /stop_requests to pause payment requests.`
          : `Connected as ${claim.contributor.counterparty_name}. Violet can now send you payment requests from Aniket. You can ask about a request or describe a new shared expense in either direction, with receipts if you have them. Aniket approves balance changes. Use /stop_requests to pause requests.`,
        { thread_id: message.message_thread_id, reply_to_message_id: responseMessageId }
      );
      if (!claim.was_existing) {
        await (dependencies.sendOwnerMessage ?? sendMessage)(
          `🔐 ${claim.contributor.counterparty_name} accepted their Plutus invitation with ${claim.contributor.role} access. No pending payment request was sent automatically.`
        );
      }
    } catch {
      await sendIncoming(
        message.chat.id,
        "That invitation is invalid or expired. Ask Aniket for a new one.",
        { thread_id: message.message_thread_id, reply_to_message_id: responseMessageId }
      );
    }
    return;
  }

  const actor = resolveTelegramActor(db, message);
  if (!actor) {
    if (/^\/start(?:@[A-Za-z0-9_]+)?\s*$/i.test(message.text ?? "") &&
        message.chat.type === "private" && message.from && !message.from.is_bot &&
        String(message.chat.id) === String(message.from.id) && getTelegramAccessStatus().valid) {
      await (dependencies.sendToIncomingChat ?? sendMessageToChat)(message.chat.id,
        "Hi, I'm Violet, Aniket's assistant. Ask Aniket for your personal Start Violet invitation link to connect your split requests. Starting this chat alone doesn't link you to any financial records.",
        { reply_to_message_id: responseMessageId });
      return;
    }
    console.warn(
      `[telegram] ignored unauthorized message update_id=${update.update_id} sender=${String(message.from?.id ?? "missing")}`
    );
    return;
  }

  const userMessage =
    message.text?.trim() ||
    message.caption?.trim() ||
    "Please examine this image and help me with anything financially relevant. If the context is ambiguous, ask one concise question.";

  if (actor.role !== "owner" && /^\/(?:stop|stop_requests|resume_requests)$/i.test(userMessage)) {
    const result = handleRecipientMessage(db, {
      user_id:actor.telegram_user_id, chat_id:String(message.chat.id), message_id:message.message_id,
      text:message.text ?? message.caption ?? "[Attachment received; please describe the payment or question in text.]",
      reply_to_message_id:message.reply_to_message?.message_id,
    });
    if (result.text && !result.duplicate) await (dependencies.sendToIncomingChat ?? sendMessageToChat)(message.chat.id,result.text,{reply_to_message_id:responseMessageId});
    if (result.event_id) await processRecipientConversations(db, { answer: dependencies.answerRecipient, send: dependencies.sendConversationMessage });
    return;
  }

  let images: AgentImageInput[] = [];
  if (hasImage) {
    try {
      images = await (dependencies.loadImages ?? ((incoming) => loadTelegramImage(getBot(), incoming)))(
        message
      );
    } catch (error) {
      if (!(error instanceof TelegramImageError)) throw error;
      if (actor.role !== "owner" && message.caption && getTelegramRecipient(db,actor.telegram_user_id)?.delivery_status === "ready")
        acceptSplitMessage(db,{userId:actor.telegram_user_id,chatId:String(message.chat.id),messageId:message.message_id,
          text:`${message.caption}\n[Receipt download or validation failed; ask for a readable replacement.]`,sentAt:message.date});
      await (dependencies.sendToIncomingChat ?? sendMessageToChat)(
        message.chat.id,
        error.userMessage,
        {
          thread_id: message.message_thread_id,
          reply_to_message_id: responseMessageId,
        }
      );
      return;
    }
  }

  if (actor.role !== "owner") {
    const person = getTelegramRecipient(db,actor.telegram_user_id);
    if (person?.delivery_status !== "ready") {
      await (dependencies.sendToIncomingChat ?? sendMessageToChat)(message.chat.id,
        "Your split chat is paused. Use /resume_requests to continue.",{reply_to_message_id:responseMessageId});
      return;
    }
    try {
      acceptSplitMessage(db,{userId:actor.telegram_user_id,chatId:String(message.chat.id),messageId:message.message_id,
        text:message.text ?? message.caption ?? "Please read this receipt with my earlier instructions.",
        replyTo:message.reply_to_message?.message_id,media:images,sentAt:message.date});
    } catch (error) {
      if (!(error instanceof SplitInputError)) throw error;
      await (dependencies.sendToIncomingChat ?? sendMessageToChat)(message.chat.id,error.message,{reply_to_message_id:responseMessageId});
      return;
    }
    await processSplitInbox(db,{answer:dependencies.answerSplit,answerRecipient:dependencies.answerRecipient,send:dependencies.sendConversationMessage});
    await deliverSplitMessages(db,{send:dependencies.sendConversationMessage});
    return;
  }

  const batchReference = ownerSplitBatchReference(db,String(message.chat.id),message.message_thread_id,message.reply_to_message?.message_id);
  if (batchReference && /^approve all(?: shown)?[.!]?$/i.test(userMessage)) {
    let response: string;
    try {
      const result = approveSplitReviewBatch(db,batchReference,{role:"owner",actor:`telegram:${actor.telegram_user_id}`,source:"telegram",request_id:String(update.update_id),split_review_batch:batchReference});
      response = `Approved ${result.approved.length} reviewed expense(s). ${result.skipped.length} need separate review. New submissions were not included.`;
      if (result.skipped.length) response += "\n" + result.skipped.map(row => {
        const draft = db.prepare("SELECT data FROM split_drafts WHERE id=?").get(row.id) as {data:string}|undefined;
        return `${draft ? JSON.parse(draft.data).title : "Expense"}: ${row.reason}`;
      }).join("\n");
      await deliverSplitMessages(db,{send:dependencies.sendConversationMessage});
    } catch (error) {response = error instanceof Error ? error.message : "Could not approve this review summary.";}
    await (dependencies.sendToIncomingChat ?? sendMessageToChat)(message.chat.id,response,{thread_id:message.message_thread_id,reply_to_message_id:responseMessageId});
    return;
  }
  const splitReference = actor.role === "owner" ? ownerSplitReference(db,String(message.chat.id),message.message_thread_id,message.reply_to_message?.message_id) : undefined;
  if (actor.role === "owner" && splitReference && /^(approve|reject)[.!]?$/i.test(userMessage)) {
    let response: string;
    try {
      const result = reviewSplit(db,{id:splitReference.draft_id,revision:splitReference.revision,
        action:/^approve/i.test(userMessage)?"approve":"reject"},
        {role:"owner",actor:`telegram:${actor.telegram_user_id}`,source:"telegram",request_id:String(update.update_id),
          split_review:{id:splitReference.draft_id,revision:splitReference.revision}});
      response = result.status === "approved" ? "Approved and recorded once. The sender's confirmation is queued." : "Rejected. The balance is unchanged; the sender's update is queued.";
      await deliverSplitMessages(db,{send:dependencies.sendConversationMessage});
    } catch (error) { response = error instanceof Error ? error.message : "Could not review this draft."; }
    await (dependencies.sendToIncomingChat ?? sendMessageToChat)(message.chat.id,response,
      {thread_id:message.message_thread_id,reply_to_message_id:responseMessageId});
    return;
  }

  const replyToId = message.reply_to_message?.message_id;
  const linkedTransactionId =
    actor.role === "owner" && replyToId
      ? getTransactionIdForMessage(db, replyToId, message.chat.id)
      : undefined;

  if (linkedTransactionId) {
    console.log(`[telegram] authorized owner reply linked to transaction ${linkedTransactionId}`);
  } else {
    console.log(
      `[telegram] authorized ${actor.role} message update_id=${update.update_id} chat=${String(message.chat.id)}`
    );
  }

  // Telegram's "typing" indicator only lasts ~5s, so refresh it periodically
  // while the agent (o3 can take 10-30s) is still working.
  const sendTyping = dependencies.sendTyping ?? sendTypingActionToChat;
  void sendTyping(message.chat.id, message.message_thread_id);
  const typingInterval = setInterval(
    () => void sendTyping(message.chat.id, message.message_thread_id),
    4000
  );

  const conversationQuestion=ownerQuestionReference(db,String(message.chat.id),message.message_thread_id,message.reply_to_message?.message_id);
  if(conversationQuestion) db.prepare("INSERT OR REPLACE INTO owner_conversation_messages(chat_id,thread_id,message_id,question_id) VALUES (?,?,?,?)")
    .run(String(message.chat.id),message.message_thread_id??0,message.message_id,conversationQuestion);
  try {
    const reply = await (dependencies.runOwnerAgent ?? runAgent)(db, {
      user_message: userMessage,
      interface: "telegram",
      owner_context: { role:"owner", actor:`telegram:${actor.telegram_user_id}`, source:"telegram", request_id:String(update.update_id) },
      replied_to_transaction_id: linkedTransactionId,
      replied_to_conversation_question: conversationQuestion,
      replied_to_payment_request_id: ownerReplyRequest(db, String(message.chat.id), message.message_thread_id, message.reply_to_message?.message_id),
      replied_to_split_draft: splitReference,
      replied_to_split_review_batch: batchReference,
      images,
    });
    await deliverSplitMessages(db,{send:dependencies.sendConversationMessage});
    const responseId=await (dependencies.sendToIncomingChat ?? sendMessageToChat)(message.chat.id, reply, {
      thread_id: message.message_thread_id,
      reply_to_message_id: responseMessageId,
    });
    if(conversationQuestion) db.prepare("INSERT OR REPLACE INTO owner_conversation_messages(chat_id,thread_id,message_id,question_id) VALUES (?,?,?,?)")
      .run(String(message.chat.id),message.message_thread_id??0,responseId,conversationQuestion);
  } catch (err) {
    const diagnostic = recordAgentError(db, {
      interface: "telegram",
      actor_role: "owner",
      stage: "owner_agent",
      error: err,
    });
    console.error(`[telegram] agent run failed: ${agentErrorLogLine(diagnostic)}`);
    await (dependencies.sendToIncomingChat ?? sendMessageToChat)(
      message.chat.id,
      `Something went wrong. Error ID: ${diagnostic.error_ref}\nSend me this ID and I can inspect it.`,
      {
        thread_id: message.message_thread_id,
        reply_to_message_id: responseMessageId,
      }
    );
  } finally {
    clearInterval(typingInterval);
  }
}
