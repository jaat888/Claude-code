// Tool-calling converter for models without native "tools" support.
// OpenCode speaks OpenAI format to the Worker. The Worker describes the tools in the
// prompt, reads <tool_call> blocks from the model's text and returns real tool_calls.

const text = (c) => typeof c === "string" ? c
  : Array.isArray(c) ? c.map((p) => p.text || "").join("\n") : "";

const block = (name, args) => `<tool_call>\n{"name": ${JSON.stringify(name)}, "arguments": ${args || "{}"}}\n</tool_call>`;

function instructions(tools) {
  const list = tools.map((t) =>
    `## ${t.function.name}\n${t.function.description || ""}\nArguments (JSON schema): ${JSON.stringify(t.function.parameters || {})}`);
  return [
    "# Tools",
    "You can use the tools listed below. They really run on the user's workspace.",
    "To use a tool, reply with a block in exactly this format:",
    '<tool_call>\n{"name": "TOOL_NAME", "arguments": {...}}\n</tool_call>',
    "Rules:",
    "- The JSON must be valid. Escape newlines and quotes inside strings.",
    "- Independent calls may go together: write several <tool_call> blocks one after another.\n- Never invent a tool result. After a tool call, stop and wait for <tool_result>.",
    "- Never only say what you will do. Call the tool.",
    "- When the task is finished, answer normally without any tool_call block.",
    "", ...list,
  ].join("\n");
}

// Turns OpenAI messages (with tool calls and results) into plain text messages.
export function toPlain(messages, tools) {
  const out = [];
  const system = [];
  const names = {};
  const push = (role, content) => {
    if (!content) return;
    const last = out[out.length - 1];
    if (last?.role === role) last.content += `\n\n${content}`;
    else out.push({ role, content });
  };
  for (const m of messages) {
    if (m.role === "system" || m.role === "developer") system.push(text(m.content));
    else if (m.role === "tool") {
      push("user", `<tool_result name="${names[m.tool_call_id] || "tool"}">\n${text(m.content)}\n</tool_result>`);
    } else if (m.role === "assistant") {
      const calls = (m.tool_calls || []).map((c) => {
        names[c.id] = c.function.name;
        return block(c.function.name, c.function.arguments);
      });
      push("assistant", [text(m.content), ...calls].filter(Boolean).join("\n"));
    } else push("user", text(m.content));
  }
  if (tools.length) system.push(instructions(tools));
  return { system: system.join("\n\n"), messages: out };
}

// Finds the JSON object that starts at or after "from", ignoring braces inside strings.
function readObject(s, from) {
  const start = s.indexOf("{", from);
  if (start < 0 || !/^\s*(```(json)?\s*)?$/.test(s.slice(from, start))) return null;
  let depth = 0, quoted = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) return { json: s.slice(start, i + 1), end: i + 1 };
  }
  return null;
}

export function parseReply(reply, tools) {
  const known = new Set(tools.map((t) => t.function.name));
  const calls = [];
  let content = "", pos = 0, broken = false;
  while (known.size) {
    const at = reply.indexOf("<tool_call>", pos);
    if (at < 0) break;
    content += reply.slice(pos, at);
    const found = readObject(reply, at + 11);
    let call = null;
    try { call = found && JSON.parse(found.json); } catch { call = null; }
    if (!call || !known.has(call.name)) { broken = true; pos = at + 11; continue; }
    const args = call.arguments ?? {};
    calls.push({
      id: `call_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`,
      type: "function",
      function: { name: call.name, arguments: typeof args === "string" ? args : JSON.stringify(args) },
    });
    pos = found.end;
    const close = reply.slice(pos).match(/^\s*(```\s*)?<\/tool_call>/);
    if (close) pos += close[0].length;
  }
  // Anything after the first tool call is a guess about results, so drop it.
  if (!calls.length) content += reply.slice(pos);
  return { content: content.trim(), calls, broken: broken && !calls.length };
}

// Calls the upstream model without tools and returns its text.
export async function askPlain({ type, baseUrl, model, key, headers: extra }, { system, messages }, maxTokens) {
  const anthropic = type === "anthropic";
  const headers = { "content-type": "application/json", ...extra };
  if (anthropic) Object.assign(headers, { "x-api-key": key, "anthropic-version": "2023-06-01" });
  else if (key !== "none") headers.authorization = `Bearer ${key}`;
  const body = anthropic
    ? { model, system, messages, max_tokens: maxTokens || 8192 }
    : { model, messages: system ? [{ role: "system", content: system }, ...messages] : messages, stream: false };
  if (!anthropic && maxTokens) body.max_tokens = maxTokens;
  const resp = await fetch(baseUrl + (anthropic ? "/messages" : "/chat/completions"),
    { method: "POST", headers, body: JSON.stringify(body), redirect: "manual" });
  const raw = await resp.text();
  if (!resp.ok) throw Object.assign(new Error(`Model API ${resp.status}: ${raw.slice(0, 300)}`), { status: resp.status });
  // Some relays stream even when asked not to.
  if (/^\s*(data|event):/.test(raw)) {
    return raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => {
      try {
        const d = JSON.parse(l.slice(5));
        return d.choices?.[0]?.delta?.content || d.delta?.text || "";
      } catch { return ""; }
    }).join("");
  }
  let d;
  try { d = JSON.parse(raw); } catch { throw new Error(`Model API did not return JSON: ${raw.slice(0, 200)}`); }
  const out = anthropic ? (d.content || []).map((p) => p.text || "").join("") : d.choices?.[0]?.message?.content;
  if (typeof out !== "string") throw new Error(`Unexpected model reply: ${raw.slice(0, 200)}`);
  return out;
}

export async function convert(upstream, request) {
  const body = await request.json();
  const tools = body.tool_choice === "none" ? [] : (body.tools || []).filter((t) => t.function);
  const plain = toPlain(body.messages || [], tools);
  const limit = body.max_tokens || body.max_completion_tokens;
  let reply = await askPlain(upstream, plain, limit);
  let result = parseReply(reply, tools);
  if (result.broken) {
    // One retry when the model wrote a tool call that cannot be read.
    reply = await askPlain(upstream, { system: plain.system, messages: [...plain.messages,
      { role: "assistant", content: reply },
      { role: "user", content: "That tool_call was not valid. Send it again with valid JSON and a listed tool name." }] }, limit);
    result = parseReply(reply, tools);
  }
  const base = { id: `chatcmpl-${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000), model: upstream.model };
  const finish = result.calls.length ? "tool_calls" : "stop";
  const message = { role: "assistant", content: result.content || (result.calls.length ? null : reply) };
  if (result.calls.length) message.tool_calls = result.calls;
  if (!body.stream) {
    return new Response(JSON.stringify({ ...base, object: "chat.completion",
      choices: [{ index: 0, message, finish_reason: finish }] }), { headers: { "content-type": "application/json" } });
  }
  const chunk = (delta, reason = null) =>
    `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
  const delta = { ...message };
  if (delta.tool_calls) delta.tool_calls = delta.tool_calls.map((c, index) => ({ index, ...c }));
  return new Response(chunk(delta) + chunk({}, finish) + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } });
}

const PROBE = [{ type: "function", function: { name: "list_files", description: "List files in a folder",
  parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } } }];
const ASK = "Call the list_files tool for the folder \".\" now.";

async function hasNativeTools({ type, baseUrl, model, key, headers: extra }) {
  const anthropic = type === "anthropic";
  const resp = await fetch(baseUrl + (anthropic ? "/messages" : "/chat/completions"), {
    method: "POST",
    redirect: "manual",
    headers: anthropic
      ? { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" }
      : { "content-type": "application/json", ...extra, ...(key !== "none" && { authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ model, messages: [{ role: "user", content: ASK }],
      tools: anthropic ? PROBE.map((t) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters })) : PROBE,
      ...(anthropic ? { max_tokens: 500 } : { stream: false }) }),
  });
  const raw = await resp.text();
  if (!resp.ok) return { yes: false, note: `${resp.status}: ${raw.slice(0, 200)}` };
  // Some servers stream even when asked not to.
  const stream = /^\s*(data|event):/.test(raw);
  const items = (stream ? raw.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)) : [raw])
    .map((t) => { try { return JSON.parse(t); } catch { return null; } }).filter(Boolean);
  const yes = items.some((d) => anthropic
    ? d.content?.some?.((p) => p.type === "tool_use") || d.content_block?.type === "tool_use"
    : d.choices?.[0]?.message?.tool_calls?.length || d.choices?.[0]?.delta?.tool_calls?.length);
  return { yes: !!yes, note: yes ? "" : `It answered without calling the tool: ${raw.slice(0, 200)}` };
}

// Returns the mode that works ("native", "prompt" or null) and why native did not.
export async function testModel(upstream) {
  let note = "";
  // "auto" routers pick a different model each time, so try more than once.
  for (let i = 0; i < 3; i++) {
    const native = await hasNativeTools(upstream);
    if (native.yes) return { mode: "native", note: "" };
    note = native.note;
  }
  const reply = await askPlain(upstream, toPlain([{ role: "user", content: ASK }], PROBE), 500);
  return { mode: parseReply(reply, PROBE).calls.length ? "prompt" : null, note };
}
