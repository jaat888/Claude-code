// Backup chain: try providers in order. A failed one is skipped for the next few requests.
import { convert } from "./converter.js";

const fail = (message, status = 502) =>
  new Response(JSON.stringify({ error: { message } }), { status, headers: { "content-type": "application/json" } });

async function send(p, body) {
  const data = { ...body, model: p.model };
  if (p.toolMode === "prompt") {
    return convert(p, new Request("https://local", { method: "POST", body: JSON.stringify(data) }));
  }
  delete data.stream_options;
  const headers = { "content-type": "application/json", ...p.headers };
  if (p.key !== "none") headers.authorization = `Bearer ${p.key}`;
  const r = await fetch(p.baseUrl + "/chat/completions",
    { method: "POST", headers, redirect: "manual", body: JSON.stringify({ ...data, stream: false }) });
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
  if (!body.stream) return new Response(raw, { headers: { "content-type": "application/json" } });
  const message = { ...choice.message, role: "assistant" };
  if (message.tool_calls) message.tool_calls = message.tool_calls.map((c, index) => ({ index, ...c }));
  const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: d.id || crypto.randomUUID(),
    object: "chat.completion.chunk", created: d.created || 0, model: p.model,
    choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
  const end = choice.finish_reason || (message.tool_calls ? "tool_calls" : "stop");
  return new Response(chunk(message, null) + chunk({}, end) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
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
    await record({ key: `${p.name} - ${p.model}`, ok: response.ok, ms: Date.now() - started,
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
