// Public share links. A copy of the project is kept in KV, so the link works while the Space sleeps.
const TYPES = {
  html: "text/html; charset=utf-8", htm: "text/html; charset=utf-8", css: "text/css", js: "text/javascript",
  mjs: "text/javascript", json: "application/json", svg: "image/svg+xml", png: "image/png", jpg: "image/jpeg",
  jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", ico: "image/x-icon", mp3: "audio/mpeg",
  wav: "audio/wav", mp4: "video/mp4", woff2: "font/woff2", txt: "text/plain; charset=utf-8",
};
// Never made public: hidden files, agent notes, tests, logs, dependencies.
const PRIVATE = /(^|\/)(\.|node_modules\/|__pycache__\/|test\/|tests\/|tmp\/|screenshots?\/)|(^|\/)AGENTS\.md$|\.(log|tmp|pyc|pem|key)$/i;
const MAX_FILES = 40; // the free Workers plan allows 50 outside requests per call
const MAX_BYTES = 20 * 1024 * 1024;

const reply = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

async function remove(kv, slug, meta) {
  await Promise.all(meta.files.map((f) => kv.delete(`pub:${slug}:${meta.ver}:${f}`)));
}

// rawFile and listFiles read from the Space.
export async function publish(env, origin, input, listFiles, rawFile) {
  const kv = env.AGENT_KV;
  if (!(await kv.get("sharePass"))) return reply({ error: "First set a Share link password in Settings." }, 400);
  const name = String(input.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30);
  if (!name) return reply({ error: "Give the link a name using English letters or numbers." }, 400);
  const days = [1, 7, 30].includes(Number(input.days)) ? Number(input.days) : 0;

  const all = (await listFiles()).filter((f) => !PRIVATE.test(f.path));
  const rank = (p) => p.split("/").length * 2 - (/(^|\/)index\.html$/i.test(p) ? 1 : 0);
  const entry = all.map((f) => f.path).filter((p) => /\.html?$/i.test(p)).sort((a, b) => rank(a) - rank(b))[0];
  if (!entry) return reply({ error: "No HTML page found to publish." }, 400);
  // Only the folder of the start page goes public.
  const root = entry.slice(0, entry.lastIndexOf("/") + 1);
  const files = all.filter((f) => f.path.startsWith(root));
  if (files.length > MAX_FILES) return reply({ error: `Too many files (${files.length}). The limit is ${MAX_FILES}.` }, 400);
  if (files.reduce((n, f) => n + f.size, 0) > MAX_BYTES) return reply({ error: "Project is bigger than 20 MB." }, 400);

  // The same name keeps the same link and replaces what it shows.
  const found = await kv.list({ prefix: `site:${name}-` });
  const old = found.keys.find((k) => k.name.slice(`site:${name}-`.length).match(/^[0-9a-f]{4}$/));
  const slug = old ? old.name.slice(5) : `${name}-${crypto.randomUUID().slice(0, 4)}`;
  const before = old ? JSON.parse((await kv.get(old.name)) || "null") : null;

  const ver = Date.now().toString(36);
  const ttl = days ? { expirationTtl: days * 86400 } : {};
  const saved = [];
  for (const f of files) {
    const r = await rawFile(f.path);
    if (!r.ok) return reply({ error: `Could not read ${f.path}` }, 502);
    const path = f.path.slice(root.length);
    await kv.put(`pub:${slug}:${ver}:${path}`, await r.arrayBuffer(), ttl);
    saved.push(path);
  }
  const meta = { ver, files: saved, start: entry.slice(root.length), until: days ? Date.now() + days * 86400000 : 0 };
  await kv.put(`site:${slug}`, JSON.stringify(meta), { ...ttl, metadata: { until: meta.until } });
  if (before) await remove(kv, slug, before);
  return reply({ slug, url: `${origin}/s/${slug}/`, files: saved.length });
}

export async function published(env, origin) {
  const found = await env.AGENT_KV.list({ prefix: "site:" });
  return reply({ sites: found.keys.map((k) => ({ slug: k.name.slice(5), url: `${origin}/s/${k.name.slice(5)}/`,
    until: k.metadata?.until || 0 })) });
}

export async function unpublish(env, slug) {
  const meta = JSON.parse((await env.AGENT_KV.get(`site:${slug}`)) || "null");
  if (meta) {
    await env.AGENT_KV.delete(`site:${slug}`);
    await remove(env.AGENT_KV, slug, meta);
  }
  return reply({ ok: true });
}

// ---------- share password (separate from the dashboard password) ----------

const enc = new TextEncoder();
const OPEN_FOR = 12 * 3600; // a visitor is asked again after this many seconds

async function sign(env, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(env.SESSION_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const hasSharePassword = async (env) => reply({ set: !!(await env.AGENT_KV.get("sharePass")) });

export async function setSharePassword(env, password) {
  password = String(password || "");
  if (password.length < 4) return reply({ error: "Use at least 4 characters." }, 400);
  if (password === env.DASHBOARD_PASSWORD) return reply({ error: "It must be different from the dashboard password." }, 400);
  await env.AGENT_KV.put("sharePass", await sign(env, `share:${password}`));
  return reply({ ok: true });
}

function askPassword(error = "") {
  return new Response(`<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Password</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px;background:#000;color:#fff;font:16px system-ui,sans-serif}form{width:100%;max-width:340px}input,button{width:100%;padding:14px;border-radius:12px;font:inherit;border:1px solid #fff;background:#000;color:#fff;margin-bottom:12px}button{background:#fff;color:#000}</style></head><body>
<form method="post"><h1>Password</h1>${error ? `<p>${error}</p>` : ""}
<input type="password" name="password" placeholder="Password" autocomplete="current-password" required autofocus><button>Open</button></form></body></html>`,
    { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY" } });
}

const visitor = (request) => request.headers.get("cf-connecting-ip") || "local";

// The pass is part of the address, because sandboxed pages do not send cookies.
// It is tied to the visitor's IP, the link and the current password.
const passFor = async (env, request, slug, exp, saved) => `~${exp}.${await sign(env, `visit:${slug}:${exp}:${visitor(request)}:${saved}`)}`;

export async function serve(env, request, pathname) {
  const m = pathname.match(/^\/s\/([a-z0-9-]+)(\/.*)?$/);
  if (!m) return new Response("Not found", { status: 404 });
  let [, slug, rest] = m;
  if (!rest) return new Response(null, { status: 302, headers: { location: `/s/${slug}/` } });
  const meta = JSON.parse((await env.AGENT_KV.get(`site:${slug}`)) || "null");
  const saved = await env.AGENT_KV.get("sharePass");
  if (!meta || !saved) return new Response("This link is closed.", { status: 404 });

  if (request.method === "POST") {
    const failKey = `sharefail:${visitor(request)}`;
    const fails = Number(await env.AGENT_KV.get(failKey)) || 0;
    if (fails >= 8) return askPassword("Too many attempts. Try again in 15 minutes.");
    const form = await request.formData().catch(() => null);
    if ((await sign(env, `share:${form?.get("password") || ""}`)) !== saved) {
      await env.AGENT_KV.put(failKey, String(fails + 1), { expirationTtl: 900 });
      return askPassword("Incorrect password.");
    }
    const pass = await passFor(env, request, slug, Math.floor(Date.now() / 1000) + OPEN_FOR, saved);
    return new Response(null, { status: 303, headers: { location: `/s/${slug}/${pass}/` } });
  }
  const given = rest.match(/^\/(~(\d+)\.[0-9a-f]+)(\/.*)$/);
  if (!given || Number(given[2]) < Date.now() / 1000 || given[1] !== (await passFor(env, request, slug, given[2], saved))) {
    if (rest !== "/") return new Response(null, { status: 302, headers: { location: `/s/${slug}/` } });
    return askPassword();
  }
  rest = given[3];
  let file;
  try { file = decodeURIComponent(rest.slice(1)); } catch { return new Response("Not found", { status: 404 }); }
  if (!file && meta.start.includes("/")) return new Response(null, { status: 302, headers: { location: `/s/${slug}/${given[1]}/${meta.start}` } });
  file ||= meta.start;
  const body = meta.files.includes(file) ? await env.AGENT_KV.get(`pub:${slug}:${meta.ver}:${file}`, "arrayBuffer") : null;
  if (body === null) return new Response("Not found", { status: 404 });
  return new Response(body, { headers: {
    "content-type": TYPES[file.split(".").pop().toLowerCase()] || "application/octet-stream",
    // Sandbox: a published page cannot reach the dashboard or its cookie.
    "content-security-policy": "sandbox allow-scripts allow-forms allow-popups allow-pointer-lock",
    "access-control-allow-origin": "*",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
    "referrer-policy": "no-referrer",
  } });
}
