import type Database from "better-sqlite3";
import { getVioletModelConfig } from "../agent/model-config";

// Stored only in the private application database. Never log these payloads.
export function sanitizeTrace(value: unknown, depth = 0): unknown {
  if (depth > 12) return "[depth limit]";
  if (typeof value === "string")
    return value
      .replace(/data:[^;]+;base64,[A-Za-z0-9+/=]+/g, "[attachment omitted]")
      .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, "[secret omitted]")
      .replace(/\bBearer\s+\S+/gi, "Bearer [omitted]")
      .replace(/\bbot\d+:[A-Za-z0-9_-]+/g, "bot[omitted]")
      .slice(0, 16000);
  if (Array.isArray(value))
    return value.slice(0, 100).map((v) => sanitizeTrace(v, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            !/secret|token|password|authorization|api.?key|data_url|encrypted_content|reasoning|chain.of.thought/i.test(
              key,
            ),
        )
        .map(([key, v]) => [key, sanitizeTrace(v, depth + 1)]),
    );
  return value;
}
export function traceTurn(
  db: Database.Database,
  turn: string,
  stage: string,
  payload: unknown,
): void {
  try {
    const at = new Date();
    const config = getVioletModelConfig();
    const encoded = JSON.stringify(
      sanitizeTrace({
        model: config.model,
        prompt_version: "conversations-v1",
        deployment: process.env.RAILWAY_GIT_COMMIT_SHA ?? "local",
        data: payload,
      }),
    );
    db.prepare(
      "INSERT INTO conversation_traces(turn_key,stage,payload,created_at,expires_at) VALUES (?,?,?,?,?)",
    ).run(
      turn,
      stage,
      encoded.length <= 128000
        ? encoded
        : JSON.stringify({
            truncated: true,
            preview: encoded.slice(0, 120000),
          }),
      at.toISOString(),
      new Date(at.getTime() + 30 * 86400000).toISOString(),
    );
  } catch {
    // Diagnostics must never turn a successful mutation or send into a retry.
    console.warn("[conversations] diagnostic persistence unavailable");
  }
}
export function pruneTraces(db: Database.Database, now = new Date()): void {
  db.prepare("DELETE FROM conversation_traces WHERE expires_at<=?").run(
    now.toISOString(),
  );
}
