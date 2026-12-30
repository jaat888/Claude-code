// OpenCode Agent - Cloudflare Worker: login, dashboard, Space relay and model proxy.
// The model API key stays here. The Space only receives a proxy token.
import DASHBOARD from "./dashboard.html";
import { convert, testModel } from "./converter.js";
import { runChain, isM31, wantsEffort } from "./chain.js";
import { Stats, stats } from "./stats.js";
import { saveChat, oldChats, deleteSaved } from "./history.js";
import { publish, published, unpublish, serve, hasSharePassword, setSharePassword } from "./publish.js";

const COOKIE = "oc_session";
const KEEP = 60 * 60 * 24 * 365; // stay signed in for a year
const enc = new TextEncoder();
const DEFAULTS = {
  type: "openai", toolMode: "native", baseUrl: "", model: "", rules:
    "- Test your work before saying it is done.\n- Never print API keys or secrets.\n",
  allowShell: true, allowEdit: true, allowWeb: true,
  primaryOn: true, mainName: "Main", skip: 2, vireonixOn: false, backups: [],
};

// Added to the agent rules so the user can follow the work as it happens.
const NARRATE = `

## Core rules
- Keep going until the user's task is completely done and checked. Only then end your turn.
- If you are not sure about a file or an error, use a tool and look. Do not guess.
- Before a tool call, write one short plan line. After it, check the result. Always make the tool call in the same reply.

## Building an app or project
1. Write features.json in the chat folder: a list of small features, each with "name", "test" and "passes": false.
2. First build only the base frame (empty app that starts). Build it and confirm it works. For Android, produce the APK now.
3. Then add ONE feature. Build and test it. Fix it before starting another.
4. Set "passes": true only after its test really passed. Do not delete or rewrite features or tests to make them pass.
5. Repeat from step 3 until every feature passes. If something cannot be tested here, say so.

## Screens must be checked
- A successful build or lint does not show that the app works. You cannot see the screen, so test it.
- Android: write a Robolectric test that opens the activity, measures and lays it out at 1080x2340, and checks that every button and field has width and height above 0, is inside the screen, and that tapping them gives the right result.
- Prefer XML layouts with fixed button heights over views added from code.
- Do not give the APK or write TASK_COMPLETE until this test has passed. If you could not run it, say so plainly.

## Your eyes (read screens as text)
- Web pages and web apps: use the agent-browser CLI. If it is missing, install it once: npm install -g agent-browser && agent-browser install --with-deps
  Then: agent-browser open <url or file path as file:///...>, agent-browser snapshot -i, agent-browser click @e2, and snapshot again to check the result.
- Android: in the Robolectric test, after layout, print every view as one line: class, text, left, top, width, height. Read those lines. Fix views that are missing, have size 0, overlap or are off screen.
- For a full Android UI tree with exact bounds, Roborazzi can dump it: ./gradlew recordRoborazziDebug -Proborazzi.dumpUiTree=true then read the .uitree.json file.
- Images that contain text: use tesseract if it is installed. Do not claim to have seen colours or looks that you did not check.
- If agent-browser cannot be installed, say so and go on with tests.

## Web design
- Phone first: it must work at 360px width with no sideways scroll.
- One font, one accent colour, spacing in steps of 8px, buttons and inputs at least 44px tall.
- Label every input, keep text easy to read on its background, show loading, empty and error states.

## Library docs
- If the context7 tools are there, use them to check a library before you write code with it. Do not guess API names.

## Long commands
- For builds and installs, set the bash tool timeout to 1800000 (30 minutes).
- Run Gradle with --no-daemon and send the output to a log file: > build.log 2>&1. Then read the last 40 lines.
- If a command was stopped by a timeout, do not rewrite the code. Run it again with a longer timeout.

## Sub-agents
- Only you write code. Use the task tool only to read, search or review.

## Finish
- When all is done and checked (or you must ask the user), say what was done, then write TASK_COMPLETE.
- Web projects must work when index.html is opened as static files, without a server.
- Wrap localStorage in try/catch.
- Tell the user about "Run project", "Download ZIP" and "Share link" when they apply.
`;

export { Stats };

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      return json({ error: String(err?.message || err) }, 500);
    }
  },
};

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  const missing = ["DASHBOARD_PASSWORD", "SESSION_SECRET", "RELAY_SHARED_SECRET", "HF_SPACE_URL", "AGENT_KV"]
    .filter((k) => !env[k]);
  if (missing.length) return new Response(`Setup incomplete. Missing: ${missing.join(", ")}`, { status: 500 });

  if (path === "/manifest.json") {
    return json({ name: "Jaat Agent", short_name: "Jaat", start_url: "/", display: "standalone",
      background_color: "#000000", theme_color: "#000000",
      icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] });
  }
  if (path === "/icon.svg") {
    return new Response('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#000"/><path d="M28 30l20 20-20 20M52 72h22" fill="none" stroke="#fff" stroke-width="9"/></svg>',
      { headers: { "content-type": "image/svg+xml" } });
  }
  if (path.startsWith("/llm/v1/")) return llmProxy(request, env, url);
  if (path.startsWith("/p/") && method === "GET") return preview(env, path);
  if (path.startsWith("/s/") && (method === "GET" || method === "POST")) return serve(env, request, path);
  if (path === "/login" && method === "POST") return login(request, env);
  if (path === "/logout") return redirect(`${COOKIE}=; Max-Age=0`);

  const authed = await isAuthed(request, env);
  if (path === "/") {
    if (!authed) return loginPage();
    const page = html(DASHBOARD);
    page.headers.set("set-cookie", await sessionCookie(env)); // every visit starts the year again
    return page;
  }
  if (!authed) return json({ error: "Not signed in" }, 401);
  if (method === "POST" && request.headers.get("origin") !== url.origin) return json({ error: "Bad origin" }, 403);

  const body = () => request.json().catch(() => ({}));
  switch (`${method} ${path}`) {
    case "GET /api/status": return status(env, url);
    case "POST /api/toggle": return toggle(env, url, (await body()).on);
    case "GET /api/settings": return getSettings(env);
    case "POST /api/settings": return saveSettings(env, url, await body());
    case "POST /api/test-model": return runTest(env, url, (await body()).id);
    case "POST /api/chat": return chat(env, url, (await body()).message);
    case "GET /api/messages": return messages(env);
    case "GET /api/history": return json(await oldChats(env, url.searchParams.get("id")));
    case "POST /api/abort": return abort(env);
    case "POST /api/new": return newTask(env);
    case "GET /api/sessions": return sessions(env);
    case "POST /api/open": await env.AGENT_KV.put("session", String((await body()).id)); return json({ ok: true });
    case "POST /api/chats/delete": return deleteChat(env, String((await body()).id));
    case "GET /api/files": return listFiles(env);
    case "GET /api/model-stats": return json((await stats(env)) || { error: "Stats are not set up. Upload wrangler.toml and stats.js." });
    case "POST /api/model-stats/reset": return json((await stats(env, "DELETE")) || { error: "Stats are not set up." });
    case "GET /api/published": return published(env, url.origin);
    case "POST /api/publish": return publish(env, url.origin, await body(),
      async () => {
        const r = await space(env, "/control/files");
        if (!r.ok) throw new Error("Space is not responding. It may be starting or sleeping.");
        const folder = await currentFolder(env);
        return (await r.json()).files.filter((f) => inFolder(folder, f.path));
      }, (p) => rawFile(env, p));
    case "GET /api/share-password": return hasSharePassword(env);
    case "POST /api/share-password": return setSharePassword(env, (await body()).password);
    case "POST /api/unpublish": return unpublish(env, String((await body()).slug));
    case "GET /api/files/raw": return download(env, url.searchParams.get("path") || "");
    case "POST /api/files/upload":
      return relay(env, "/control/files/upload", { method: "POST", body: await request.formData() });
    case "POST /api/files/delete": return relayJson(env, "/control/files/delete", await body());
    case "POST /api/preview": return previewLink(env, url, (await body()).path);
    case "POST /api/exec": return relayJson(env, "/control/exec", await body());
    case "POST /api/cache/clear": return relayJson(env, "/control/cache/clear", {});
    default: return json({ error: "Not found" }, 404);
  }
}

// ---------- auth ----------

async function hmac(message, secret) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function same(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function login(request, env) {
  const failKey = `fail:${request.headers.get("cf-connecting-ip") || "local"}`;
  const fails = Number(await env.AGENT_KV.get(failKey)) || 0;
  if (fails >= 8) return loginPage("Too many attempts. Try again in 15 minutes.");
  const form = await request.formData().catch(() => null);
  const given = String(form?.get("password") || "");
  if (!same(await hmac(given, env.SESSION_SECRET), await hmac(env.DASHBOARD_PASSWORD, env.SESSION_SECRET))) {
    await env.AGENT_KV.put(failKey, String(fails + 1), { expirationTtl: 900 });
    return loginPage("Incorrect password.");
  }
  return new Response(null, { status: 302, headers: { location: "/", "set-cookie": await sessionCookie(env) } });
}

const COOKIE_FLAGS = "Path=/; HttpOnly; Secure; SameSite=Lax";

async function sessionCookie(env) {
  const exp = Math.floor(Date.now() / 1000) + KEEP;
  return `${COOKIE}=${exp}.${await hmac(`login:${exp}:${env.DASHBOARD_PASSWORD}`, env.SESSION_SECRET)}; Max-Age=${KEEP}; ${COOKIE_FLAGS}`;
}

async function isAuthed(request, env) {
  const m = (request.headers.get("cookie") || "").match(/(?:^|;\s*)oc_session=(\d+)\.([0-9a-f]+)/);
  if (!m || Number(m[1]) < Date.now() / 1000) return false;
  return same(m[2], await hmac(`login:${m[1]}:${env.DASHBOARD_PASSWORD}`, env.SESSION_SECRET));
}

const redirect = (cookie) => new Response(null, {
  status: 302,
  headers: { location: "/", "set-cookie": `${cookie}; ${COOKIE_FLAGS}` },
});

// ---------- settings and model proxy ----------

async function settings(env) {
  return { ...DEFAULTS, ...JSON.parse((await env.AGENT_KV.get("settings")) || "{}") };
}

const apiKey = async (env) => (await env.AGENT_KV.get("apiKey")) || env.MODEL_API_KEY || "";
const backupKeys = async (env) => JSON.parse((await env.AGENT_KV.get("backupKeys")) || "{}");
const llmToken = (env) => hmac("llm-proxy", env.SESSION_SECRET);
const isOn = async (env) => (await env.AGENT_KV.get("on")) === "true";

async function getSettings(env) {
  const s = await settings(env);
  const keys = await backupKeys(env);
  return json({ ...s, hasKey: !!(await apiKey(env)), backups: s.backups.map((b) => ({ ...b, hasKey: !!keys[b.id] })) });
}

async function saveSettings(env, url, input) {
  const next = await settings(env);
  next.type = input.type === "anthropic" ? "anthropic" : "openai";
  next.toolMode = input.toolMode === "prompt" ? "prompt" : "native";
  next.baseUrl = String(input.baseUrl || "").trim().replace(/\/+$/, "").replace(/\/(chat\/completions|messages)$/, "");
  next.model = String(input.model || "").trim();
  next.rules = String(input.rules || "").slice(0, 20000);
  for (const k of ["allowShell", "allowEdit", "allowWeb"]) next[k] = !!input[k];
  next.primaryOn = input.primaryOn !== false;
  next.vireonixOn = !!input.vireonixOn;
  next.mainName = String(input.mainName || "Main").slice(0, 40);
  next.skip = Math.min(20, Math.max(0, Math.floor(Number(input.skip ?? 2)) || 0));
  const oldKeys = await backupKeys(env);
  const keys = {};
  next.backups = (Array.isArray(input.backups) ? input.backups : []).slice(0, 6).map((b) => {
    const id = String(b.id);
    const key = String(b.apiKey || "").trim() || oldKeys[id];
    if (key) keys[id] = key;
    return { id, on: !!b.on, name: String(b.name || "Backup").slice(0, 40), model: String(b.model || "").trim(),
      toolMode: b.toolMode === "prompt" ? "prompt" : "native",
      baseUrl: String(b.baseUrl || "").trim().replace(/\/+$/, "").replace(/\/chat\/completions$/, "") };
  });
  if ([next, ...next.backups].some((p) => p.baseUrl && !p.baseUrl.startsWith("https://"))) {
    return json({ error: "Base URL must start with https://" }, 400);
  }
  // Swap the main model with one backup, keys included.
  let mainKey = String(input.apiKey || "").trim();
  if (input.makeMain) {
    const i = next.backups.findIndex((b) => b.id === input.makeMain);
    const b = next.backups[i];
    if (!b || !b.baseUrl || !b.model || !keys[b.id]) return json({ error: "Fill base URL, model name and API key of this backup first." }, 400);
    if (next.type === "anthropic") return json({ error: "An Anthropic type main model cannot become a backup." }, 400);
    const oldKey = mainKey || (await apiKey(env));
    mainKey = keys[b.id];
    next.backups[i] = { id: b.id, on: next.primaryOn, name: next.mainName, model: next.model, toolMode: next.toolMode, baseUrl: next.baseUrl };
    if (oldKey) keys[b.id] = oldKey;
    else delete keys[b.id];
    Object.assign(next, { type: "openai", primaryOn: b.on, mainName: b.name, model: b.model, toolMode: b.toolMode, baseUrl: b.baseUrl });
  }
  await env.AGENT_KV.put("settings", JSON.stringify(next));
  await env.AGENT_KV.put("backupKeys", JSON.stringify(keys));
  await env.AGENT_KV.delete("chain");
  if (mainKey) await env.AGENT_KV.put("apiKey", mainKey);
  if (await isOn(env)) await ensureAgent(env, url);
  return json({ ok: true });
}

async function llmProxy(request, env, url) {
  const given = request.headers.get("x-api-key") || (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!same(given, await llmToken(env))) return json({ error: "Invalid token" }, 401);
  if (!(await isOn(env))) return json({ error: "Agent is OFF" }, 403);
  const rest = url.pathname.slice("/llm/v1".length);
  if (!["/chat/completions", "/messages", "/models"].includes(rest)) return json({ error: "Path not allowed" }, 404);
  const s = await settings(env);
  const key = await apiKey(env);
  // Backups need the OpenAI format; Anthropic native (/messages) uses the main model only.
  if (rest === "/chat/completions" && request.method === "POST") {
    const keys = await backupKeys(env);
    const main = { ...s, id: "main", name: s.mainName, key, on: s.primaryOn };
    const backups = s.backups.map((b) => ({ ...b, type: "openai", key: keys[b.id] }));
    // The Space model is the last one in line.
    const ready = [main, ...backups, spaceModel(env, s)].filter((p) => p.on && p.baseUrl && p.model && p.key);
    return runChain(env.AGENT_KV, ready, s.skip, await request.json(), (data) => stats(env, "POST", data));
  }
  if (s.toolMode === "prompt" && rest === "/chat/completions") {
    try {
      return await convert({ ...s, key }, request);
    } catch (err) {
      return json({ error: { message: err.message } }, err.status || 502);
    }
  }
  const headers = new Headers({ "content-type": "application/json" });
  for (const h of ["accept", "anthropic-version", "anthropic-beta"]) {
    if (request.headers.get(h)) headers.set(h, request.headers.get(h));
  }
  // "none" as the key means the API needs no authentication.
  if (key === "none") { /* send no key */ }
  else if (s.type === "anthropic") headers.set("x-api-key", key);
  else headers.set("authorization", `Bearer ${key}`);
  let body = request.method === "GET" ? undefined : request.body;
  if (s.type === "anthropic" && rest === "/messages" && request.method === "POST" && wantsEffort(s.model)) {
    const data = await request.json();
    data.output_config = { ...data.output_config, effort: "high" };
    body = JSON.stringify(data);
  }
  return fetch(s.baseUrl + rest, { method: request.method, headers, redirect: "manual", body });
}

async function runTest(env, url, id) {
  const s = await settings(env);
  if (id === "vireonix") {
    try {
      const { mode, note } = await testModel(spaceModel(env, s));
      if (!mode) return json({ error: "It replied but did not call the tool." }, 422);
      await env.AGENT_KV.put("settings", JSON.stringify({ ...s, vireonixMode: mode }));
      return json({ mode, note });
    } catch (err) {
      return json({ error: explain(err) }, 502);
    }
  }
  const backup = s.backups.find((b) => b.id === id);
  const target = backup ? { ...backup, type: "openai" } : s;
  const key = backup ? (await backupKeys(env))[id] : await apiKey(env);
  if (!target.baseUrl || !target.model || !key) return json({ error: "Add base URL, model name and API key first." }, 400);
  let mode, note;
  try {
    ({ mode, note } = await testModel({ ...target, key }));
  } catch (err) {
    return json({ error: explain(err) }, 502);
  }
  if (!mode) return json({ error: "The model replied but did not call the tool in either mode." }, 422);
  (backup || s).toolMode = mode;
  await env.AGENT_KV.put("settings", JSON.stringify(s));
  if (await isOn(env)) await ensureAgent(env, url);
  return json({ mode, note });
}

// Plain words for the usual model API errors, then a short piece of what the API said.
function explain(err) {
  const why = {
    401: "API key is wrong or missing.",
    402: "This API wants payment: add a valid API key from this provider and check its balance.",
    403: "This API key is not allowed to use this model.",
    404: "Wrong base URL or model name.",
    429: "Too many requests or quota finished. Try later.",
  }[err.status] || (err.status >= 500 ? "The model server has a problem. Try later." : "The test failed.");
  return `${why} (${String(err.message).slice(0, 160)})`;
}

// Free Vireonix lives in the Space (address and model are there). Here it is only a switch.
const spaceModel = (env, s) => ({ id: "vireonix", name: "Vireonix", on: s.vireonixOn, type: "openai", model: "auto",
  toolMode: s.vireonixMode || "prompt", key: "none", baseUrl: env.HF_SPACE_URL.replace(/\/+$/, "") + "/control/vireonix",
  headers: { "x-relay-secret": env.RELAY_SHARED_SECRET } });

// ---------- agent control ----------

function space(env, path, init = {}) {
  const headers = new Headers(init.headers);
  headers.set("x-relay-secret", env.RELAY_SHARED_SECRET);
  return fetch(env.HF_SPACE_URL.replace(/\/+$/, "") + path, { ...init, headers });
}

const post = (env, path, data) => space(env, path, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
});

async function relay(env, path, init) {
  const resp = await space(env, path, init);
  const data = await resp.json().catch(() => null);
  if (!data) return json({ error: "Space is not responding. It may be starting or sleeping." }, 502);
  if (!resp.ok) return json({ error: data.detail || data.error || "Space error" }, resp.status);
  return json(data);
}

const relayJson = (env, path, data) => relay(env, path, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
});

async function spaceStatus(env) {
  try {
    const r = await space(env, "/control/status");
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

async function buildStart(env, url) {
  const s = await settings(env);
  if (!s.baseUrl || !s.model || !(await apiKey(env))) return null;
  const allow = (on) => (on ? "allow" : "deny");
  const config = {
    $schema: "https://opencode.ai/config.json",
    model: `mymodel/${s.model}`,
    small_model: `mymodel/${s.model}`,
    enabled_providers: ["mymodel"],
    autoupdate: false,
    share: "disabled",
    permission: {
      "*": "allow", question: "deny",
      bash: allow(s.allowShell), edit: allow(s.allowEdit),
      webfetch: allow(s.allowWeb), websearch: allow(s.allowWeb),
    },
    // Summarise only when the chat is nearly full. Keep old tool output and all tools for a strong model.
    compaction: { auto: true, prune: !wantsEffort(s.model) },
    tools: wantsEffort(s.model) ? {} : { todowrite: false, todoread: false, patch: false },
    // Up to date library documentation. Only when web access is allowed.
    mcp: s.allowWeb ? { context7: { type: "remote", url: "https://mcp.context7.com/mcp", enabled: true } } : {},
    provider: {
      mymodel: {
        npm: s.type === "anthropic" && s.toolMode === "native" ? "@ai-sdk/anthropic" : "@ai-sdk/openai-compatible",
        name: "My model",
        options: { baseURL: `${url.origin}/llm/v1`, apiKey: await llmToken(env) },
        models: { [s.model]: { name: s.model, tool_call: true, limit: wantsEffort(s.model) ? { context: 200000, output: 32000 } : { context: 64000, output: 16000 } } },
      },
    },
  };
  const rules = s.rules + NARRATE;
  return { config, rules, hash: await hmac(JSON.stringify([config, rules]), env.SESSION_SECRET) };
}

// Starts or restarts the agent when needed, for example after the Space slept.
async function ensureAgent(env, url, current) {
  const start = await buildStart(env, url);
  if (!start) return { error: "Add base URL, model name and API key in Settings." };
  const st = current || (await spaceStatus(env));
  if (!st) return { error: "Space is not responding. It may be starting or sleeping." };
  if (st.ready && st.config_hash === start.hash) return { ready: true };
  if (!st.running || st.config_hash !== start.hash) await post(env, "/control/start", start);
  return { starting: true };
}

async function status(env, url) {
  const on = await isOn(env);
  const st = await spaceStatus(env);
  let problem = st?.error || "";
  if (on && st && !st.ready) {
    const r = await ensureAgent(env, url, st);
    problem = r.error || problem;
  }
  const chain = JSON.parse((await env.AGENT_KV.get("chain")) || "{}");
  return json({ waited: st?.starting_for || 0, stats: st?.stats || null, used: chain.last || "", switched: chain.problem || "", on, online: !!st, ready: !!st?.ready, problem, log: st?.log || "" });
}

async function toggle(env, url, on) {
  await env.AGENT_KV.put("on", on ? "true" : "false");
  if (on) {
    const r = await ensureAgent(env, url);
    if (r.error) return json(r, 409);
  } else {
    await post(env, "/control/stop", {});
  }
  return json({ on: !!on });
}

// ---------- chat ----------

const oc = (env, path, data) => data === undefined
  ? space(env, `/control/opencode${path}`)
  : post(env, `/control/opencode${path}`, data);

async function chat(env, url, message) {
  if (!String(message || "").trim()) return json({ error: "Empty message" }, 400);
  if (!(await isOn(env))) return json({ error: "Agent is OFF. Turn it on first." }, 409);
  const agent = await ensureAgent(env, url);
  if (agent.error) return json(agent, 409);
  if (agent.starting) return json({ error: "Agent is starting. Send again in a minute." }, 503);

  let id = await env.AGENT_KV.get("session");
  if (id && !(await oc(env, `/session/${id}`)).ok) id = null;
  if (!id) {
    const r = await oc(env, "/session", {});
    id = r.ok ? (await r.json()).id : null;
    if (!id) return json({ error: "Could not create a session" }, 502);
    await env.AGENT_KV.put("session", id);
    // Only new chats get their own folder; older chats keep working where their files are.
    await env.AGENT_KV.put(`folder:${id}`, `chats/${id.slice(-8)}`);
  }
  const folder = await env.AGENT_KV.get(`folder:${id}`);
  const s = await settings(env);
  const r = await oc(env, `/session/${id}/prompt_async`, {
    model: { providerID: "mymodel", modelID: s.model },
    ...(folder && { system: `This chat has its own folder: ${folder}/ inside the workspace. Create it if missing, ` +
      "create and edit project files only there, and run project commands from inside it. " +
      "Do not touch other folders unless the user asks. Sub-agents must get this same rule. Shared tools stay in /root/tools." }),
    parts: [{ type: "text", text: String(message) }],
  });
  if (!r.ok) return json({ error: "Could not send", detail: (await r.text()).slice(0, 500) }, 502);
  return json({ ok: true });
}

async function messages(env) {
  const id = await env.AGENT_KV.get("session");
  if (!id) return json({ messages: [], busy: false });
  const r = await oc(env, `/session/${id}/message`);
  if (!r.ok) return json({ error: "Agent is not available" }, 503);
  const cut = (v) => String(typeof v === "string" ? v : JSON.stringify(v ?? "")).slice(0, 4000);
  const all_messages = await r.json();
  const recent = all_messages.slice(-80);
  const helpers = await helperSteps(env, recent, cut);
  const list = recent.map((m) => ({
    role: m.info.role, start: m.info.time?.created, end: m.info.time?.completed,
    error: m.info.error ? cut(m.info.error.data?.message || m.info.error.name) : "",
    parts: m.parts.filter((p) => p.type === "text" || p.type === "tool").map((p) => p.type === "text"
      ? { type: "text", text: p.text }
      : { type: "tool", tool: p.tool, status: p.state?.status, title: p.state?.title || "",
          input: cut(p.state?.input), output: cut(p.state?.output || p.state?.error), sub: helpers[p.id] }),
  }));
  let storageError;
  const st = await oc(env, "/session/status");
  const all = st.ok ? await st.json() : {};
  // Show why OpenCode is retrying, otherwise the chat looks stuck.
  if (all[id]?.type === "retry") {
    list.push({ role: "assistant", parts: [], error: `Retry ${all[id].attempt}: ${cut(all[id].message)}` });
  }
  if (st.ok && (!all[id] || all[id].type === "idle")) storageError = await saveChat(env, id, all_messages);
  return json({ storageError, messages: list, busy: !!all[id] && all[id].type !== "idle" });
}

// What each sub-agent ("task" tool) is doing: it works in a child session of its own.
async function helperSteps(env, messages, cut) {
  const tasks = messages.flatMap((m) => m.parts).filter((p) => p.type === "tool" && p.tool === "task");
  const out = {};
  await Promise.all(tasks.slice(-6).map(async (p) => {
    const child = p.state?.metadata?.sessionId || p.state?.metadata?.sessionID;
    if (!child) return;
    const r = await oc(env, `/session/${child}/message`).catch(() => null);
    if (!r?.ok) return;
    out[p.id] = (await r.json()).filter((m) => m.info.role === "assistant").flatMap((m) => m.parts)
      .filter((x) => x.type === "tool" || (x.type === "text" && x.text)).slice(-20)
      .map((x) => x.type === "text"
        ? { type: "text", text: cut(x.text).slice(0, 1000) }
        : { type: "tool", tool: x.tool, status: x.state?.status, title: x.state?.title || "",
            input: cut(x.state?.input).slice(0, 1500), output: cut(x.state?.output || x.state?.error).slice(0, 1500) });
  }));
  return out;
}

// Save the current chat before leaving it. A running task keeps running.
async function newTask(env) {
  const id = await env.AGENT_KV.get("session");
  if (id) {
    const r = await oc(env, `/session/${id}/message`).catch(() => null);
    if (r?.ok) await saveChat(env, id, await r.json());
    await env.AGENT_KV.delete("session");
  }
  return json({ ok: true });
}

// Chats that are still alive in the Space. They can be opened and continued.
async function sessions(env) {
  const r = await oc(env, "/session").catch(() => null);
  if (!r?.ok) return json({ sessions: [] });
  const st = await oc(env, "/session/status");
  const busy = st.ok ? await st.json() : {};
  const current = await env.AGENT_KV.get("session");
  const list = (await r.json()).filter((s) => !s.parentID)
    .sort((a, b) => (b.time?.updated || 0) - (a.time?.updated || 0)).slice(0, 30)
    .map((s) => ({ id: s.id, title: s.title || "Chat", updated: s.time?.updated, current: s.id === current,
      busy: !!busy[s.id] && busy[s.id].type !== "idle" }));
  return json({ sessions: list });
}

async function abort(env) {
  const id = await env.AGENT_KV.get("session");
  if (id) await oc(env, `/session/${id}/abort`, {});
  return json({ ok: true });
}

// Deletes the chat, its saved copy and its own folder.
async function deleteChat(env, id) {
  if (!/^[\w-]+$/.test(id)) return json({ error: "Bad chat id" }, 400);
  const r = await space(env, `/control/opencode/session/${id}`, { method: "DELETE" }).catch(() => null);
  if (!r || (!r.ok && r.status !== 404)) return json({ error: "Turn the agent on, then delete the chat." }, 409);
  const folder = await env.AGENT_KV.get(`folder:${id}`);
  if (folder) {
    const f = await relayJson(env, "/control/files/delete", { path: folder });
    if (!f.ok && f.status !== 404) return json({ error: "Chat removed, but its folder could not be deleted. Try again." }, 502);
    await env.AGENT_KV.delete(`folder:${id}`);
  }
  await deleteSaved(env, id).catch(() => {});
  if ((await env.AGENT_KV.get("session")) === id) await env.AGENT_KV.delete("session");
  return json({ ok: true });
}

// ---------- files and preview ----------

async function currentFolder(env) {
  const id = await env.AGENT_KV.get("session");
  return id ? (await env.AGENT_KV.get(`folder:${id}`)) || "" : "";
}
const inFolder = (folder, p) => (folder ? p.startsWith(`${folder}/`) : !p.startsWith("chats/"));

async function listFiles(env) {
  const r = await relay(env, "/control/files");
  return r.ok ? json({ ...(await r.json()), folder: await currentFolder(env) }) : r;
}

const TYPES = {
  html: "text/html; charset=utf-8", css: "text/css", js: "text/javascript", mjs: "text/javascript",
  json: "application/json", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg",
  gif: "image/gif", webp: "image/webp", txt: "text/plain; charset=utf-8", md: "text/plain; charset=utf-8",
};

const rawFile = (env, p) => space(env, `/control/files/raw?path=${encodeURIComponent(p)}`);

async function download(env, p) {
  const r = await rawFile(env, p);
  if (!r.ok) return json({ error: "File not found" }, 404);
  const name = encodeURIComponent(p.split("/").pop());
  return new Response(r.body, {
    headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename*=UTF-8''${name}` },
  });
}

const folderOf = (p) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/") + 1) : "");

// A preview link works for 1 hour, only for the file's folder.
async function previewLink(env, url, p) {
  p = String(p || "");
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const dir = folderOf(p);
  const sig = await hmac(`preview:${exp}:${dir}`, env.SESSION_SECRET);
  const depth = dir.split("/").length - 1;
  const encoded = p.split("/").map(encodeURIComponent).join("/");
  return json({ url: `${url.origin}/p/${exp}.${depth}.${sig}/${encoded}` });
}

async function preview(env, path) {
  const m = path.match(/^\/p\/(\d+)\.(\d+)\.([0-9a-f]+)\/(.+)$/);
  if (!m) return new Response("Not found", { status: 404 });
  const [, exp, depth, sig, rest] = m;
  const file = decodeURIComponent(rest);
  const segments = file.split("/");
  const dir = segments.slice(0, Number(depth)).map((s) => s + "/").join("");
  if (segments.includes("..") || Number(exp) < Date.now() / 1000 ||
      !same(sig, await hmac(`preview:${exp}:${dir}`, env.SESSION_SECRET))) {
    return new Response("Link expired or invalid", { status: 403 });
  }
  const r = await rawFile(env, file);
  if (!r.ok) return new Response("File not found", { status: 404 });
  return new Response(r.body, {
    headers: {
      "content-type": TYPES[file.split(".").pop().toLowerCase()] || "application/octet-stream",
      // Sandbox: previewed pages cannot reach the dashboard or its cookie.
      "content-security-policy": "sandbox allow-scripts allow-forms allow-popups",
      "access-control-allow-origin": "*",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
    },
  });
}

// ---------- responses ----------

function json(obj, code = 200) {
  return new Response(JSON.stringify(obj), { status: code, headers: { "content-type": "application/json" } });
}

function html(body) {
  return new Response(body, {
    headers: { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY", "cache-control": "no-store" },
  });
}

function loginPage(error = "") {
  return html(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign in</title><script>document.documentElement.dataset.t=localStorage.t||"dark"</script><style>
:root{--b:#000;--f:#fff}[data-t=light]{--b:#fff;--f:#000}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:var(--b);color:var(--f);font:16px system-ui,sans-serif}form{width:100%;max-width:340px}h1{font-size:32px}input,button{width:100%;padding:14px;border-radius:12px;font:inherit;border:1px solid var(--f);background:var(--b);color:var(--f);margin-bottom:12px}button{background:var(--f);color:var(--b)}</style></head><body>
<form method="post" action="/login"><h1>Jaat Agent</h1>${error ? `<p>${error}</p>` : ""}
<input type="text" name="username" value="admin" autocomplete="username" hidden><input type="password" name="password" autocomplete="current-password" placeholder="Password" required autofocus><button>Sign in</button></form></body></html>`);
}
