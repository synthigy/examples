// Path routing (ROUTING=path in start.sh): every example on ONE host, under
// its own prefix, for a tunnel that gives a single name (free ngrok).
//
//   /                     the landing page (static, /srv/landing)
//   /movies/… /chat/… /projects/… /music/…   the examples, prefix stripped
//   anything else         the engine: /oauth, /login, /console, /data …
//
// The examples were written to own a host's root, so their pages say "/x".
// Rather than teach four apps in four languages a base path, this rewrites
// what they send the BROWSER — the URL-shaped spots in HTML and SSE (href,
// src, action, @get/@post, location=, pushState, the tools' config strings),
// `Location` and cookie paths — and tells their shared scripts the prefix
// (window.SYNTHIGY_BASE, and the tools' SYNTHIGY_REDIRECT_URI). The apps themselves are unchanged and still run
// on their own host in the default routing.
//
//   node docker/router.mjs <port> <landing dir> name=port …

import http from "node:http"
import { readFile } from "node:fs/promises"
import { extname, join, normalize } from "node:path"

const [port, landingDir, ...specs] = process.argv.slice(2)
const ENGINE = 7887
const apps = specs.map((s) => {
  const [name, p] = s.split("=")
  return { base: `/${name}`, port: Number(p) }
})

// An attribute value or JS string can open with a quote, or with its HTML
// entity when a page builds the attribute through an escaper (Go's attr).
const Q = `(?:["'\`]|&#39;|&#x27;|&apos;|&quot;|&#34;)`
const REWRITES = [
  // href="/x", src='/x', action="/x", this.href='/x' (location.href: below)
  new RegExp(`((?<!location\\.)\\b(?:href|src|action|poster)\\s*=\\s*${Q})/(?!/)`, "g"),
  // @get('/x'), @post("/x", …)
  new RegExp(`(@(?:get|post|put|patch|delete)\\(\\s*${Q})/(?!/)`, "g"),
  // location='/x', location.href = '/x'
  new RegExp(`(\\blocation(?:\\.href)?\\s*=\\s*${Q})/(?!/)`, "g"),
  // history.pushState(null, '', '/x')
  new RegExp(`((?:pushState|replaceState)\\([^,()]*,[^,()]*,\\s*${Q})/(?!/)`, "g"),
  // the tools' and tour's config: xsql: ["/xsql/…"], bundle: "/vendor/…",
  // SYNTHIGY_TOUR = "/tour.json"
  new RegExp(`(${Q})/(?=(?:xsql|vendor|tour\\.json)\\b)`, "g"),
]
const rewrite = (text, base) => REWRITES.reduce((t, re) => t.replace(re, `$1${base}/`), text)

// Free ngrok answers a browser request that lacks its "Visit Site" cookie with
// that warning page (ERR_NGROK_6024). The tools' own fetches (/oauth/userinfo,
// /data) go out without cookies, get the page instead of JSON, and the tool
// sits on "Connecting…". The header tells ngrok to let them through.
const NGROK_FETCH = `(function(){var f=window.fetch;window.fetch=function(i,o){try{var r=i instanceof Request?i:null;` +
  `if(new URL(r?r.url:i,location.href).origin===location.origin){var h=new Headers((o&&o.headers)||(r?r.headers:undefined));` +
  `h.set("ngrok-skip-browser-warning","1");o=Object.assign({},o,{headers:h})}}catch(e){}return f.call(this,i,o)}})()`

function landing(req, res) {
  const path = new URL(req.url, "http://x").pathname
  const file = normalize(join(landingDir, path === "/" ? "index.html" : path))
  if (!file.startsWith(normalize(landingDir))) return false
  return readFile(file).then((body) => {
    const type = { ".html": "text/html; charset=utf-8", ".css": "text/css", ".js": "text/javascript",
                   ".svg": "image/svg+xml" }[extname(file)] ?? "application/octet-stream"
    res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-cache" })
    res.end(body)
    return true
  }, () => false)
}

// A query value that is one of this app's own paths, as the browser sees it
// (`returnTo=/movies/movies/x`, `from=/movies/dashboard`), goes back to the
// app without the prefix — the app hands it out again, and gets re-prefixed.
function stripQuery(search, base) {
  if (!search) return ""
  const q = new URLSearchParams(search)
  for (const [k, v] of q) if (v === base || v.startsWith(base + "/")) q.set(k, v.slice(base.length) || "/")
  const s = q.toString()
  return s ? `?${s}` : ""
}

function proxy(req, res, target, app) {
  let path = req.url
  if (app) {
    const u = new URL(req.url, "http://x")
    path = (u.pathname.slice(app.base.length) || "/") + stripQuery(u.search, app.base)
  }
  const headers = { ...req.headers, "x-forwarded-host": req.headers.host ?? "",
                    "x-forwarded-proto": req.headers["x-forwarded-proto"] ?? "http" }
  if (app) {
    headers["x-forwarded-prefix"] = app.base
    delete headers["accept-encoding"]        // bodies are rewritten: keep them plain
  }
  const up = http.request({ host: "127.0.0.1", port: target, method: req.method, path, headers }, (ur) => {
    const h = { ...ur.headers }
    const type = String(h["content-type"] ?? "")
    if (app) {
      const loc = h.location
      if (typeof loc === "string" && loc.startsWith("/") && !loc.startsWith("//")) h.location = app.base + loc
      if (h["set-cookie"]) {
        h["set-cookie"] = h["set-cookie"].map((c) => c.replace(/;\s*Path=\/(?=;|$)/i, `; Path=${app.base}/`))
      }
    }
    const html = app && type.startsWith("text/html")
    const sse = app && type.startsWith("text/event-stream")
    if (!html && !sse) {
      res.writeHead(ur.statusCode ?? 502, h)
      ur.pipe(res)
      return
    }
    delete h["content-length"]
    res.writeHead(ur.statusCode ?? 502, h)
    ur.setEncoding("utf8")
    if (html) {
      // Whole documents and fragments are small: rewrite them in one piece.
      let body = ""
      ur.on("data", (c) => { body += c })
      ur.on("end", () => {
        body = rewrite(body, app.base)
        // The tools rail signs in back to the page's origin by default, which
        // here is the landing page; send it back to this example instead (its
        // registered redirect, see urls.py).
        const base = JSON.stringify(app.base)
        const tag = `<script>window.SYNTHIGY_BASE=${base};window.SYNTHIGY_REDIRECT_URI=location.origin+${base};${NGROK_FETCH}</script>`
        res.end(/<head[^>]*>/i.test(body) ? body.replace(/<head[^>]*>/i, (m) => m + tag) : body)
      })
    } else {
      // SSE: line by line as it arrives, never held back — a patch is one
      // `data:` line, and a line is never split across a rewrite.
      res.flushHeaders?.()
      let rest = ""
      ur.on("data", (c) => {
        const text = rest + c
        const cut = text.lastIndexOf("\n") + 1
        rest = text.slice(cut)
        if (cut) res.write(rewrite(text.slice(0, cut), app.base))
      })
      ur.on("end", () => res.end(rest && rewrite(rest, app.base)))
    }
    ur.on("error", () => res.destroy())
  })
  up.on("error", (e) => {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" })
    res.end(`upstream ${target}: ${e.message}`)
  })
  // The visitor gone (a closed tab's SSE): drop the upstream with it. Not
  // req's "close" — that fires once the request body is read.
  res.on("close", () => { if (!res.writableEnded) up.destroy() })
  req.pipe(up)
}

http.createServer(async (req, res) => {
  const path = (req.url ?? "/").split("?")[0]
  const app = apps.find((a) => path === a.base || path.startsWith(a.base + "/"))
  if (app && path === app.base) {
    res.writeHead(301, { Location: app.base + "/" + (req.url.slice(path.length)) })
    return res.end()
  }
  if (app) return proxy(req, res, app.port, app)
  if (path === "/" || /^\/[\w.-]+\.(?:html|css|js|svg)$/.test(path)) {
    if (await landing(req, res)) return
  }
  proxy(req, res, ENGINE, null)
}).listen(Number(port), () => {
  console.log(`routing :${port} → ${apps.map((a) => `${a.base} ${a.port}`).join(", ")}, the rest → engine ${ENGINE}`)
})
