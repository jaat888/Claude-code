// Old chats in tgstore. One write per finished reply, text only, nothing is deleted.
const BASE = "https://tgstore.jaatbhai56204.workers.dev";

async function sql(env, query, params = []) {
  const r = await fetch(`${env.TGSTORE_URL || BASE}/p/${env.TGSTORE_KEY}/sql`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ sql: query, params }),
  });
  const d = await r.json().catch(() => null);
  if (!r.ok || !d || d.error) throw new Error(`Storage error ${r.status}: ${String(d?.error?.message || d?.error || "no reply").slice(0, 200)}`);
  const rows = d.results || d.rows || d.result?.results || d.result?.rows || d.data || d[0]?.results || [];
  const cols = d.columns || d.result?.columns;
  return rows.map((row) => Array.isArray(row) && cols ? Object.fromEntries(cols.map((c, i) => [c, row[i]])) : row);
}

const table = (env) => sql(env, "CREATE TABLE IF NOT EXISTS chats (id TEXT PRIMARY KEY, title TEXT, body TEXT, updated INTEGER)");

export async function saveChat(env, id, messages) {
  if (!env.TGSTORE_KEY) return;
  const lines = messages.flatMap((m) => m.parts.filter((p) => p.type === "text" && p.text)
    .map((p) => ({ role: m.info.role, text: p.text })));
  if (!lines.some((l) => l.role === "assistant")) return;
  const body = JSON.stringify(lines.slice(-100).map((l) => ({ ...l, text: l.text.slice(0, 4000) })));
  const mark = `${id}:${lines.length}:${body.length}`;
  if ((await env.AGENT_KV.get("saved")) === mark) return;
  try {
    await table(env);
    await sql(env, "INSERT OR REPLACE INTO chats (id, title, body, updated) VALUES (?, ?, ?, ?)",
      [id, lines[0].text.slice(0, 60), body, Date.now()]);
    await env.AGENT_KV.put("saved", mark);
  } catch (e) {
    return e.message; // Shown to the user, but never breaks the chat.
  }
}

export async function oldChats(env, id) {
  if (!env.TGSTORE_KEY) throw new Error("Add the TGSTORE_KEY secret in Cloudflare first.");
  await table(env);
  if (id) return { chat: (await sql(env, "SELECT body FROM chats WHERE id = ?", [id]))[0]?.body || "[]" };
  return { chats: await sql(env, "SELECT id, title, updated FROM chats ORDER BY updated DESC LIMIT 50") };
}

export async function deleteSaved(env, id) {
  if (env.TGSTORE_KEY) await sql(env, "DELETE FROM chats WHERE id = ?", [id]);
}
