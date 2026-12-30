// Backup chain: try providers in order. A failed one is skipped for the next few requests.
import { convert } from "./converter.js";

const fail = (message, status = 502) =>
  new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } });

// Small models often send slightly broken tool arguments. Fix only safe mistakes: code fences,
// real line breaks inside strings and trailing commas. Anything else is left for OpenCode to report.
export function repairArgs(raw) {
  try { JSON.parse(raw); return raw; } catch {}
  const text = String(raw).trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  let out = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") out += c + (text[++i] ?? "");
      else if (c === "\n" || c === "\r" || c === "\t") out += JSON.stringify(c).slice(1, -1);
      else { if (c === '"') quoted = false; out += c; }
    } else if (!(c === "," && /^\s*[}\]]/.test(text.slice(i + 1)))) {
      if (c === '"') quoted = true;
      out += c;
    }
  }
  try { JSON.parse(out); return out; } catch { return raw; }
}

// MiniMax M3.1 always thinks and uses "max" effort if none is given, which is slow.
// This setup runs MiniMax M3.1 Flash whatever name the provider gives it
// ("auto", "vireonix" and so on), so its settings always apply.
export const isM31 = () => true;
export const wantsEffort = () => true;

async function send(p, body) {
  const data = { ...body, model: p.model };
  if (wantsEffort(p.model)) data.reasoning_effort = p.effort || "high";
  // M3.1 has its own tool calls. Prompt mode would also throw away its reasoning.
  if (p.toolMode === "prompt" && !isM31(p.model)) {
    return convert(p, new Request("https://local", { method: "POST", body: JSON.stringify(data) }));
  }
  delete data.stream_options;
  const headers = { "content-type": "application/json", ...p.headers };
  if (p.key !== "none") headers.authorization = `Bearer ${p.key}`;
  const call = () => fetch(p.baseUrl + "/chat/completions",
    { method: "POST", headers, redirect: "manual", body: JSON.stringify({ ...data, stream: false }) });
  let r = await call();
  // Some providers do not accept the effort setting: try once without it.
  if ((r.status === 400 || r.status === 422) && data.reasoning_effort) {
    delete data.reasoning_effort;
    r = await call();
  }
  if (!r.ok) return fail(`${r.status}: ${(await r.text()).slice(0, 300)}`, r.status);
  const raw = await r.text();
  // Some servers stream even when asked not to.
  if (/^\s*(data|event):/.test(raw)) {
    if (/"error"\s*:\s*[{"]/.test(raw.slice(0, 500))) return fail(raw.slice(0, 300));
    return new Response(raw, { headers: { "content-type": "text/event-stream" } });
  }
  let d;
  try { d = JSON.parse(raw); } catch { d = null; }
  const choice = d?.choices?.[0];
  if (!choice?.message) return fail(`Unexpected reply: ${raw.slice(0, 300)}`);
  // Routers such as vireonix say which model really answered: keep it for the Models tab.
  const used = String(d.vireonix?.upstream_model || "").replace(/[^\w./-]/g, "").slice(0, 60);
  const extra = used ? { "x-upstream": used } : {};
  if (!body.stream) return new Response(raw, { headers: { "content-type": "application/json", ...extra } });
  const message = { ...choice.message, role: "assistant" };
  if (message.tool_calls) message.tool_calls = message.tool_calls.map((c, index) => ({ index, ...c,
    function: { ...c.function, arguments: repairArgs(c.function?.arguments || "{}") } }));
  const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: d.id || crypto.randomUUID(),
    object: "chat.completion.chunk", created: d.created || 0, model: p.model,
    choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const end = choice.finish_reason || (message.tool_calls ? "tool_calls" : "stop");
  return new Response(chunk(message, null) + chunk({}, end) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream", ...extra } });
}

export async function runChain(kv, providers, skipCount, body, record = async () => {}) {
  if (!providers.length) return fail("All models are switched off.", 503);
  const state = JSON.parse((await kv.get("chain")) || "{}");
  const before = JSON.stringify(state);
  state.skip ||= {};
  const cooling = [];
  let response, problem = "";
  const attempt = async (p) => {
    const started = Date.now();
    try { response = await send(p, body); }
    catch (e) { response = fail(e.message, e.status || 502); }
    const used = response.headers.get("x-upstream");
    await record({ key: `${p.name} - ${p.model}${used ? ` -> ${used}` : ""}`, ok: response.ok, ms: Date.now() - started,
      error: response.ok ? "" : `${response.status}: ${(await response.clone().text()).slice(0, 160)}` });
    if (response.ok) { state.last = p.name; state.problem = problem; return true; }
    problem = `${p.name} failed (${response.status})`;
    state.problem = problem;
    state.skip[p.id] = skipCount;
    return false;
  };
  let done = false;
  for (const p of providers) {
    if (state.skip[p.id] > 0) { state.skip[p.id]--; cooling.push(p); continue; }
    if ((done = await attempt(p))) break;
  }
  // Everything else failed: give the resting ones a chance.
  for (const p of cooling) {
    if (done) break;
    done = await attempt(p);
  }
  if (JSON.stringify(state) !== before) await kv.put("chain", JSON.stringify(state));
  return response;
}
