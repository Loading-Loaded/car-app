// EyeBox link opener — Cloudflare Worker (free plan).
// The phone app sends a short map link (maps.app.goo.gl, goo.gl/maps, nshn.ir, balad.ir ...).
// This worker follows the redirects on the server side, and if the final link has no coordinates
// it reads the start of the page for them (Google puts "center=lat%2Clon" near the top).
// Answer: {"ok":1,"url":"<final long link>","lat":..,"lon":..}  or  {"ok":0,"err":"..."}
// Only map hosts are allowed, so this is not an open proxy.

const ALLOW_HOST = /(^|\.)(goo\.gl|g\.co|google\.[a-z.]+|nshn\.ir|neshan\.org|balad\.ir)$/i;
const ALLOW_ORIGIN = /^https:\/\/loading-loaded\.github\.io$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

function cors(req) {
  const o = req.headers.get("Origin") || "";
  return { "Access-Control-Allow-Origin": ALLOW_ORIGIN.test(o) ? o : "https://loading-loaded.github.io",
           "Access-Control-Allow-Methods": "GET, OPTIONS", "Vary": "Origin", "Cache-Control": "no-store" };
}
const json = (req, obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors(req) } });

function coordsIn(s) {
  s = s.replace(/%2C/gi, ",").replace(/%2B/gi, "+").replace(/\+/g, " ");
  const pats = [/#c(-?\d+\.\d+)-(-?\d+\.\d+)-/, /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/, /center=(-?\d+\.\d+),\s*(-?\d+\.\d+)/, /@(-?\d+\.\d+),(-?\d+\.\d+)/,
                /[?&](?:q|ll|daddr|destination|query)=(?:loc:)?(-?\d+\.\d+),\s*(-?\d+\.\d+)/, /\/search\/(-?\d+\.\d+),\s*(-?\d+\.\d+)/,
                /[?&]lat(?:itude)?=(-?\d+\.\d+)&(?:lng|lon|longitude)=(-?\d+\.\d+)/];
  for (const p of pats) { const m = s.match(p); if (m) { const a = +m[1], b = +m[2]; if (Math.abs(a) <= 90 && Math.abs(b) <= 180 && (a || b)) return [a, b]; } }
  return null;
}

// ---- Neshan (traffic-aware route + place search) with the owner's key ----
// The key lives only here, as a Cloudflare secret named NESHAN_KEY (Settings → Variables and Secrets).
// The app never sees it, and every EyeBox app uses this one server.
const LL = /^-?\d{1,2}\.\d+,-?\d{1,3}\.\d+$/;
async function neshan(req, env, path) {
  if (!env || !env.NESHAN_KEY) return json(req, { ok: 0, err: "no NESHAN_KEY secret on the server" }, 503);
  const q = new URL(req.url).searchParams, H = { "Api-Key": env.NESHAN_KEY };
  let api;
  if (path === "/nav") {                                   // /nav?o=lat,lon&d=lat,lon[&w=lat,lon|lat,lon]
    const o = q.get("o") || "", d = q.get("d") || "", w = (q.get("w") || "").split("|").filter(x => LL.test(x)).slice(0, 10);
    if (!LL.test(o) || !LL.test(d)) return json(req, { ok: 0, err: "bad points" }, 400);
    api = `https://api.neshan.org/v4/direction?type=car&origin=${o}&destination=${d}&alternative=true` + (w.length ? `&waypoints=${w.join("|")}` : "");
  } else if (path === "/search") {                         // /search?q=text&near=lat,lon
    const t = (q.get("q") || "").slice(0, 120), n = q.get("near") || "35.7,51.4";
    if (!t || !LL.test(n)) return json(req, { ok: 0, err: "bad search" }, 400);
    const [la, lo] = n.split(",");
    api = `https://api.neshan.org/v1/search?term=${encodeURIComponent(t)}&lat=${la}&lng=${lo}`;
  } else return json(req, { ok: 0, err: "unknown" }, 404);
  const r = await fetch(api, { headers: H });
  const body = await r.text();
  return new Response(body, { status: r.status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors(req) } });
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: cors(req) });
    const path = new URL(req.url).pathname;
    if (path === "/nav" || path === "/search") return neshan(req, env, path);
    const u = new URL(req.url).searchParams.get("u") || "";
    let url;
    try { url = new URL(u); } catch (e) { return json(req, { ok: 0, err: "bad link" }, 400); }
    if (!/^https?:$/.test(url.protocol) || !ALLOW_HOST.test(url.hostname)) return json(req, { ok: 0, err: "not a map link" }, 400);
    let cur = url.href;
    const unwrap = s => {                                                 // google.com/sorry/…?continue=<the real link> → the real link
      try { const x = new URL(s); if (/\/sorry\/|consent\./i.test(x.href) && x.searchParams.get("continue")) return x.searchParams.get("continue"); } catch (e) {}
      return s;
    };
    const done = (c, err) => {
      let name = ""; try { name = new URL(cur).searchParams.get("q") || ""; if (/^-?\d/.test(name)) name = ""; } catch (e) {}
      return json(req, c ? { ok: 1, url: cur, lat: c[0], lon: c[1] } : { ok: 0, url: cur, name, err });
    };
    try {
      for (let hop = 0; hop < 8; hop++) {
        cur = unwrap(cur);
        const h = new URL(cur).hostname;
        if (!ALLOW_HOST.test(h)) break;                                    // redirected somewhere else: stop here
        // the long Google link already has everything (coordinates or the place name): don't load Google pages
        // (that only gets the server a «sorry / unusual traffic» page and gives nothing more)
        if (/(^|\.)google\.[a-z.]+$/i.test(h)) return done(coordsIn(cur), "no coordinates in link");
        const r = await fetch(cur, { redirect: "manual", headers: { "User-Agent": UA, "Accept-Language": "fa,en;q=0.8" } });
        const loc = r.headers.get("Location");
        if (r.status >= 300 && r.status < 400 && loc) { cur = new URL(loc, cur).href; continue; }
        // final link: coordinates in the link itself (Google routes ?saddr/daddr, /dir/, /search/lat,lon, !3d!4d ...)
        let c = coordsIn(cur);
        // Neshan / Balad pages carry the place's own latitude/longitude; Google pages only carry the map
        // viewport (the visitor's area), so they are NOT read — a Google «place» link (?q=name) goes back
        // to the app with its name and the app searches for it.
        if (!c && r.ok && r.body && !/google\./i.test(new URL(cur).hostname)) {
          const reader = r.body.getReader(); let text = "", got = 0;
          while (got < 150000) { const { value, done } = await reader.read(); if (done) break; got += value.length; text += new TextDecoder().decode(value, { stream: true });
            const m = text.match(/"?lat(?:itude)?"?\s*[:=]\s*(-?\d+\.\d+)[\s\S]{0,40}?"?(?:lng|lon|longitude)"?\s*[:=]\s*(-?\d+\.\d+)/i); if (m) { c = [+m[1], +m[2]]; break; } }
          try { reader.cancel(); } catch (e) {}
        }
        let name = ""; try { name = new URL(cur).searchParams.get("q") || ""; } catch (e) {}
        return json(req, c ? { ok: 1, url: cur, lat: c[0], lon: c[1] } : { ok: 0, url: cur, name, err: "no coordinates in link" });
      }
      const c = coordsIn(cur);
      return json(req, c ? { ok: 1, url: cur, lat: c[0], lon: c[1] } : { ok: 0, url: cur, err: "too many redirects" });
    } catch (e) {
      return json(req, { ok: 0, url: cur, err: "fetch failed" }, 502);
    }
  }
};
