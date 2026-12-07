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
    // car heading (degrees) after leaving the route, so the new route doesn't start with a U-turn; if Neshan
    // doesn't take it, ask again without it
    const b = q.get("b");
    if (b != null && /^\d{1,3}$/.test(b) && +b <= 360) {
      const r1 = await fetch(api + `&bearing=${b}`, { headers: H });
      const t1 = await r1.text();
      if (r1.ok && t1.includes('"routes"')) return new Response(t1, { status: 200, headers: { "Content-Type": "application/json; charset=utf-8", ...cors(req) } });
    }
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

// Neshan share page → {name, address} (public og: tags, the same as a chat app's link preview)
const ogTag = (html, p) => { const m = html.match(new RegExp(`<meta[^>]+property="og:${p}"[^>]+content="([^"]*)"`, "i")) || html.match(new RegExp(`<meta[^>]+content="([^"]*)"[^>]+property="og:${p}"`, "i"));
  return m ? m[1].replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&#39;/g, "'").trim() : ""; };
const kmBetween = (a, b) => Math.hypot((a[0] - b[0]) * 111, (a[1] - b[1]) * 111 * Math.cos(a[0] * Math.PI / 180));
async function neshanGeocode(env, text) {                       // Neshan «address to point» (official). v6, then v4.
  for (const v of ["v6", "v4"]) {
    try {
      const r = await fetch(`https://api.neshan.org/${v}/geocoding?address=${encodeURIComponent(text)}`, { headers: { "Api-Key": env.NESHAN_KEY } });
      if (!r.ok) continue;
      const j = await r.json(); const L = j.location || j.items?.[0]?.location;
      if (L && L.y != null && L.x != null) return [+L.y, +L.x];
    } catch (e) {}
  }
  return null;
}
async function neshanSearchNear(env, term, near) {             // Neshan «search» (only if that service is on the key)
  try {
    const r = await fetch(`https://api.neshan.org/v1/search?term=${encodeURIComponent(term)}&lat=${near[0]}&lng=${near[1]}`, { headers: { "Api-Key": env.NESHAN_KEY } });
    if (!r.ok) return null;
    const j = await r.json(); const it = (j.items || []).find(p => p.location);
    return it ? [+it.location.y, +it.location.x] : null;
  } catch (e) { return null; }
}
async function neshanShare(req, env, cur) {
  const r = await fetch(cur, { headers: { "User-Agent": UA, "Accept-Language": "fa,en;q=0.8" } });
  const html = r.ok ? (await r.text()).slice(0, 60000) : "";
  const name = ogTag(html, "title"), addr = ogTag(html, "description");
  if (!name && !addr) return json(req, { ok: 0, url: cur, err: "neshan share page has no place" });
  if (!env || !env.NESHAN_KEY) return json(req, { ok: 0, url: cur, name, err: "no NESHAN_KEY secret on the server" });
  const full = [name, addr && addr !== name ? addr : ""].filter(Boolean).join("، ");
  // 1) the address (street-level), 2) the exact place by its name near that address (if «search» is on the key)
  const a = (await neshanGeocode(env, full + "، تهران")) || (await neshanGeocode(env, full)) || (addr ? await neshanGeocode(env, addr) : null);
  const s = await neshanSearchNear(env, name || full, a || [35.70, 51.40]);
  const c = s && (!a || kmBetween(s, a) < 3) ? s : a;
  return json(req, c ? { ok: 1, url: cur, lat: c[0], lon: c[1], name, addr, via: s && c === s ? "search" : "geocode" }
                     : { ok: 0, url: cur, name: full, err: "address not found" });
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
        // Neshan app share link (nshn.ir/… → neshan.org/maps/share/<code>): the code isn't coordinates, so use the
        // share page's public preview (place name + address) and turn it into a point with Neshan's official services
        if (/(^|\.)neshan\.org$/i.test(h) && /\/maps\/share\//.test(new URL(cur).pathname) && !coordsIn(cur)) return neshanShare(req, env, cur);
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
