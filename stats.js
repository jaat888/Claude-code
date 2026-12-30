// Per-model request counts, kept in one Durable Object so that no count is lost.
export class Stats {
  constructor(state) { this.store = state.storage; }
  async fetch(request) {
    if (request.method === "DELETE") { await this.store.deleteAll(); return Response.json({ ok: true }); }
    if (request.method === "POST") {
      const { key, ok, ms, error } = await request.json();
      const all = (await this.store.get("all")) || {};
      const s = all[key] || { requests: 0, fails: 0, totalMs: 0 };
      s.requests++;
      s.totalMs += ms;
      s.lastMs = ms;
      s.at = Date.now();
      if (!ok) { s.fails++; s.error = error; s.failAt = s.at; }
      all[key] = s;
      await this.store.put("all", all);
      return Response.json({ ok: true });
    }
    return Response.json({ models: (await this.store.get("all")) || {} });
  }
}

// Does nothing when the binding is missing; counting never breaks a reply.
export async function stats(env, method = "GET", data) {
  if (!env.STATS) return null;
  try {
    const stub = env.STATS.get(env.STATS.idFromName("all"));
    const r = await stub.fetch("https://stats/", { method, body: data && JSON.stringify(data) });
    return await r.json();
  } catch {
    return null;
  }
}
