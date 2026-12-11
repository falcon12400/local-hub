// 本機直接用網頁版：http://127.0.0.1:8702/web/，不用經過 Tailscale。
// 8702 只聽本機、檢查 Host，而且從不經 tailscale serve 對外；在這裡轉給 App 介面時附上只有本程序知道的記號，
// App 介面看到記號就不要求 Tailscale 身分（裝置配對權杖照樣要）。
import crypto from "node:crypto";
import http from "node:http";

export const LOCAL_HEADER = "x-hub-local";

export function createLocalWeb({ port, secret = crypto.randomBytes(24).toString("hex") }) {
  const matches = (p) => p === "/" || p === "/web" || p.startsWith("/web/") || p.startsWith("/app/v1/");
  return {
    secret,
    handle(req, res, url) {
      if (!matches(url.pathname)) return false;
      const headers = { ...req.headers, [LOCAL_HEADER]: secret };
      delete headers["tailscale-user-login"];
      const upstream = http.request({ host: "127.0.0.1", port, path: req.url, method: req.method, headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
      upstream.on("error", () => { if (!res.headersSent) res.writeHead(503, { "Content-Type": "application/json; charset=utf-8" }); res.end('{"error":"平台正在啟動，稍後再試"}'); });
      req.pipe(upstream);
      return true;
    },
  };
}
