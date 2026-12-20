// CLI 呼叫本機平台 API 的小工具。開平台的流程在 launcher.mjs。

const PORT = Number(process.env.PORT ?? 8702);

export async function api(method, p) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: method === "POST" ? { "X-Requested-With": "local-hub" } : {}, signal: AbortSignal.timeout(5000) });
    return await r.json();
  } catch (e) { return { error: `連不到 local-hub（${e.message}）` }; }
}

export async function health() {
  const h = await api("GET", "/api/health");
  return h && h.ok && h.module === "local-hub" ? h : null;
}

