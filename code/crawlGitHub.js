const fs = require("fs")
const path = require("path")
const { execFileSync } = require("child_process")

// Usage:
//   node cli.js crawlGitHub [id]
//   GITHUB_TOP=100 node cli.js crawlGitHub
//   GITHUB_TOP=all node cli.js crawlGitHub
//   GITHUB_DRY_RUN=1 node cli.js crawlGitHub
//   GITHUB_SKIP=markdown,other node cli.js crawlGitHub
//   node cli.js crawlGitHubRepoCounts [id]
// Repo counts reuse results cached for 24 hours, so an interrupted run resumes.
// GITHUB_REFRESH=1 fetches every result again.
// Uses GITHUB_TOKEN first, then gh if authenticated, then GH_TOKEN, then the unauthenticated API.
// When the unauthenticated API rate limit runs out, reads the public repository pages.

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseRepo(url) {
  const u = new URL(String(url).trim())
  if (u.hostname.toLowerCase() !== "github.com") throw new Error("Not a GitHub URL: " + url)
  const parts = u.pathname.split("/").filter(Boolean)
  if (parts.length < 2) throw new Error("Invalid GitHub repo URL: " + url)
  const owner = parts[0]
  const repo = parts[1]
  return { owner, repo, apiRepo: repo.replace(/\.git$/i, ""), rest: parts.slice(2), key: (owner + "/" + repo).toLowerCase() }
}

function findBlocks(lines) {
  const blocks = []
  for (let i = 0; i < lines.length; i++) {
    const m = /^githubRepo[ \t]+(\S+)[ \t]*\r?$/.exec(lines[i])
    if (!m) continue
    let end = i + 1
    while (end < lines.length && /^[ \t]+\S/.test(lines[end])) end++
    blocks.push({ start: i, end, url: m[1] })
    i = end - 1
  }
  return blocks
}

function getAuth() {
  if (process.env.GITHUB_TOKEN) return { token: process.env.GITHUB_TOKEN, source: "GITHUB_TOKEN" }
  const candidates = ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh", path.join(process.env.HOME || "", ".local", "bin", "gh")]
  for (const gh of candidates) {
    try {
      const token = execFileSync(gh, ["auth", "token", "--hostname", "github.com"], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000
      }).trim()
      if (token) return { token, source: "gh" }
    } catch {}
  }
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN
  if (token) return { token, source: "token" }
  return { token: "", source: "unauthenticated" }
}

function fromApi(d) {
  if (!d || !d.full_name || !Number.isInteger(d.stargazers_count)) throw new Error("Unexpected GitHub API response")
  if (d.private) throw new Error("Repository is private; left unchanged")
  return {
    full_name: d.full_name,
    stars: d.stargazers_count,
    forks: d.forks_count ?? d.forks,
    subscribers: d.subscribers_count,
    issues: d.open_issues_count ?? d.open_issues,
    source: "api"
  }
}

function fromHtml(html, finalUrl) {
  const number = re => {
    const m = re.exec(html)
    return m ? Number(m[1]) : undefined
  }
  const stars = number(/"stargazerCount":(\d+)/)
  if (stars === undefined) throw new Error("Missing star count on GitHub page")
  const chunks = id => {
    const i = html.indexOf('"id":"' + id + '"')
    if (i < 0) return undefined
    const chunk = html.slice(i, i + 1000).split('"popoverTarget"')[0]
    const m = /"count":(\d+)/.exec(chunk)
    return m ? Number(m[1]) : undefined
  }
  const issues = chunks("issues")
  const pulls = chunks("pull-requests")
  // GitHub caps the counts displayed on its pages; keep stored values when capped or missing.
  const exactIssues = [issues, pulls].every(n => n !== undefined && n < 1000)
  const u = new URL(finalUrl)
  const parts = u.pathname.split("/").filter(Boolean)
  if (u.hostname !== "github.com" || parts.length < 2) throw new Error("Unexpected GitHub redirect: " + finalUrl)
  return {
    full_name: parts[0] + "/" + parts[1],
    stars,
    forks: number(/"forksCount":(\d+)/),
    subscribers: number(/"watcherCount":(\d+)/),
    issues: exactIssues ? issues + pulls : undefined,
    source: "html"
  }
}

function createFetcher(auth = getAuth()) {
  let limited = false
  const cache = new Map()

  async function request(url, options) {
    let lastError
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, { ...options, redirect: "follow", signal: AbortSignal.timeout(30000) })
        if (res.status >= 500 && attempt < 2) {
          await sleep(1000 * (attempt + 1))
          continue
        }
        return res
      } catch (error) {
        lastError = error
        if (attempt < 2) await sleep(1000 * (attempt + 1))
      }
    }
    throw lastError || new Error("Request failed: " + url)
  }

  async function fetchRepo(parsed) {
    const target = encodeURIComponent(parsed.owner) + "/" + encodeURIComponent(parsed.apiRepo)
    if (!limited) {
      const headers = { "User-Agent": "pldb-crawler", Accept: "application/vnd.github+json" }
      if (auth.token) headers.Authorization = "Bearer " + auth.token
      const res = await request("https://api.github.com/repos/" + target, { headers })
      if ([404, 410, 451].includes(res.status)) return { notFound: true, status: res.status }
      if (res.ok) {
        const data = fromApi(await res.json())
        if (res.headers.get("x-ratelimit-remaining") === "0") limited = true
        return data
      }
      const isLimit = res.status === 429 || (res.status === 403 &&
        (res.headers.get("x-ratelimit-remaining") === "0" || res.headers.has("retry-after")))
      if (!isLimit) throw new Error("GitHub API HTTP " + res.status)
      limited = true
    }
    if (auth.token || process.env.GITHUB_HTML_FALLBACK === "0") {
      throw new Error("GitHub API rate limit reached; left unchanged")
    }
    const res = await request("https://github.com/" + target, { headers: { "User-Agent": "pldb-crawler" } })
    if ([404, 410, 451].includes(res.status)) return { notFound: true, status: res.status }
    if (!res.ok) throw new Error("GitHub page HTTP " + res.status)
    return fromHtml(await res.text(), res.url)
  }

  return url => {
    const parsed = parseRepo(url)
    if (!cache.has(parsed.key)) cache.set(parsed.key, fetchRepo(parsed))
    return cache.get(parsed.key)
  }
}

function renamedUrl(url, fullName) {
  const parsed = parseRepo(url)
  const oldName = parsed.owner + "/" + parsed.apiRepo
  // Case-only differences work without a redirect; preserve the existing spelling.
  if (!fullName || oldName.toLowerCase() === fullName.toLowerCase()) return url
  const u = new URL(url)
  const suffix = [fullName, ...parsed.rest].join("/")
  return "https://github.com/" + suffix + (u.pathname.endsWith("/") ? "/" : "") + u.search + u.hash
}

function applyData(text, block, data) {
  const lines = text.split("\n")
  const cr = lines[block.start].endsWith("\r") ? "\r" : ""
  const before = {}
  const after = {}
  const newUrl = renamedUrl(block.url, data.full_name)
  if (newUrl !== block.url) lines[block.start] = "githubRepo " + newUrl + cr

  const end = block.end
  const present = new Set()
  for (let i = block.start + 1; i < end; i++) {
    const m = /^([ \t]+)(stars|forks|subscribers|issues)(?:[ \t]+(.*?))?(\r?)$/.exec(lines[i])
    if (!m) continue
    const key = m[2]
    before[key] = m[3]
    present.add(key)
    if (Number.isInteger(data[key])) {
      lines[i] = m[1] + key + " " + data[key] + m[4]
      after[key] = String(data[key])
    } else {
      after[key] = m[3]
    }
  }
  const additions = []
  for (const key of ["stars", "forks", "subscribers", "issues"]) {
    if (!present.has(key) && Number.isInteger(data[key])) {
      additions.push(" " + key + " " + data[key] + cr)
      after[key] = String(data[key])
    }
  }
  lines.splice(end, 0, ...additions)
  return { text: lines.join("\n"), before, after, newUrl }
}

async function crawlGitHub(options = {}) {
  const baseFolder = options.baseFolder || path.join(__dirname, "..")
  const conceptsFolder = options.conceptsFolder || path.join(baseFolder, "concepts")
  const dryRun = process.env.GITHUB_DRY_RUN === "1"
  const skip = new Set((process.env.GITHUB_SKIP || "").split(",").map(s => s.trim()).filter(Boolean))
  const topSetting = process.env.GITHUB_TOP || "500"
  let selected

  if (options.id) {
    const id = String(options.id)
    if (!/^[^/\\]+$/.test(id) || id === "." || id === "..") throw new Error("Invalid id: " + id)
    if (!fs.existsSync(path.join(conceptsFolder, id + ".scroll"))) throw new Error("Unknown concept: " + id)
    selected = [{ id, rank: undefined }]
  } else if (topSetting === "all") {
    selected = fs.readdirSync(conceptsFolder).filter(f => f.endsWith(".scroll")).sort()
      .map(f => ({ id: f.slice(0, -7) }))
  } else {
    const top = Number(topSetting)
    if (!Number.isInteger(top) || top < 1) throw new Error("GITHUB_TOP must be a positive integer or all")
    const db = JSON.parse(fs.readFileSync(path.join(baseFolder, "pldb.json"), "utf8"))
    selected = db.filter(c => Number(c.rank) > 0)
      .sort((a, b) => Number(a.rank) - Number(b.rank))
      .slice(0, top)
      .map(c => ({ id: c.id, rank: Number(c.rank) }))
  }

  const entries = []
  for (const c of selected) {
    if (skip.has(c.id)) continue
    const file = path.join(conceptsFolder, c.id + ".scroll")
    if (!fs.existsSync(file)) continue
    const text = fs.readFileSync(file, "utf8")
    const blocks = findBlocks(text.split("\n"))
    if (blocks.length) entries.push({ ...c, file, blocks })
  }

  let fetchRepo = options.fetchRepo
  if (!fetchRepo) {
    const auth = getAuth()
    console.log("GitHub: using " + auth.source + " access")
    fetchRepo = createFetcher(auth)
  }
  console.log("GitHub: " + selected.length + " concepts selected, " + entries.length + " with githubRepo")

  const report = { selected: selected.length, withRepo: entries.length, dryRun, entries: [] }
  let next = 0
  let done = 0
  const workers = Array.from({ length: Math.min(8, entries.length) }, async () => {
    while (next < entries.length) {
      const entry = entries[next++]
      const original = fs.readFileSync(entry.file, "utf8")
      let updated = original
      const records = []
      for (let b = 0; b < entry.blocks.length; b++) {
        const block = findBlocks(updated.split("\n"))[b]
        const record = { id: entry.id, rank: entry.rank, file: "concepts/" + entry.id + ".scroll", url: block ? block.url : "" }
        try {
          if (!block) throw new Error("GitHub block changed during crawl")
          const data = await fetchRepo(block.url)
          if (data.notFound) {
            record.status = "notFound"
            record.httpStatus = data.status
            console.log(data.status + " " + entry.id + ": " + block.url + " (left unchanged)")
          } else {
            const result = applyData(updated, block, data)
            updated = result.text
            Object.assign(record, {
              status: "ok", source: data.source,
              before: result.before, after: result.after,
              newUrl: result.newUrl, renamed: result.newUrl !== block.url
            })
            if (record.renamed) console.log("Moved " + entry.id + ": " + block.url + " -> " + result.newUrl)
          }
        } catch (error) {
          record.status = "failed"
          record.error = error.message || String(error)
          console.error("Failed " + entry.id + ": " + record.error)
        }
        records.push(record)
      }
      const changed = updated !== original
      try {
        if (changed && !dryRun) {
          if (fs.readFileSync(entry.file, "utf8") !== original) throw new Error("File changed during crawl; left unchanged")
          fs.writeFileSync(entry.file, updated)
        }
        for (const record of records) record.changed = changed
      } catch (error) {
        for (const record of records) {
          record.status = "failed"
          record.error = error.message || String(error)
          record.changed = false
          record.renamed = false
        }
      }
      report.entries.push(...records)
      done++
      if (done % 50 === 0) console.log("GitHub: fetched " + done + "/" + entries.length)
    }
  })
  await Promise.all(workers)

  report.entries.sort((a, b) => (a.rank || 0) - (b.rank || 0) || a.id.localeCompare(b.id))
  const count = status => report.entries.filter(e => e.status === status).length
  report.changedFiles = [...new Set(report.entries.filter(e => e.changed).map(e => e.file))]
  report.notFound = count("notFound")
  report.failed = count("failed")

  const outDir = path.join(baseFolder, "ignore", "github")
  fs.mkdirSync(outDir, { recursive: true })
  const reportFile = path.join(outDir, dryRun ? "last-dry-run.json" : "last-run.json")
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + "\n")
  console.log(
    "GitHub: " + report.changedFiles.length + (dryRun ? " files would be updated, " : " files updated, ") +
    report.entries.filter(e => e.renamed).length + " moved repos, " +
    report.notFound + " not found, " + report.failed + " failed. Report: " + reportFile
  )
  if (report.failed) process.exitCode = 1
  return report
}

function findLanguageBlock(lines) {
  const start = lines.findIndex(l => /^githubLanguage[ \t]+\S/.test(l))
  if (start < 0) return null
  let end = start + 1
  for (let i = start + 1; i < lines.length; i++) {
    if (/^[ \t]+\S/.test(lines[i])) {
      end = i + 1
    } else if (/^\s*$/.test(lines[i])) {
      continue
    } else {
      break
    }
  }
  return { start, end, language: lines[start].slice("githubLanguage".length).trim() }
}

function setRepoCount(text, count) {
  const lines = text.split("\n")
  const block = findLanguageBlock(lines)
  if (!block) throw new Error("No githubLanguage field")
  for (let i = block.start + 1; i < block.end; i++) {
    const m = /^( {1})repos(?:[ \t]+(.*?))?(\r?)$/.exec(lines[i])
    if (m) {
      lines[i] = m[1] + "repos " + count + m[3]
      return { text: lines.join("\n"), before: m[2] ?? null }
    }
  }
  const cr = lines[block.start].endsWith("\r") ? "\r" : ""
  lines.splice(block.start + 1, 0, " repos " + count + cr)
  return { text: lines.join("\n"), before: null }
}

function writeJsonAtomic(file, value) {
  const tmp = file + "." + process.pid + ".tmp"
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n")
  fs.renameSync(tmp, file)
}

async function crawlGitHubRepoCounts(options = {}) {
  const baseFolder = options.baseFolder || path.join(__dirname, "..")
  const conceptsFolder = options.conceptsFolder || path.join(baseFolder, "concepts")
  const dryRun = process.env.GITHUB_DRY_RUN === "1"
  const refresh = process.env.GITHUB_REFRESH === "1"
  const skip = new Set((process.env.GITHUB_SKIP || "").split(",").map(s => s.trim()).filter(Boolean))
  const outDir = path.join(baseFolder, "ignore", "github")
  fs.mkdirSync(outDir, { recursive: true })
  const cacheFile = path.join(outDir, "repo-counts-cache.json")
  const lockFile = path.join(outDir, "repo-counts.lock")
  const cacheMs = 24 * 60 * 60 * 1000

  if (fs.existsSync(lockFile)) {
    const pid = Number(fs.readFileSync(lockFile, "utf8").trim())
    let alive = false
    if (pid > 0) {
      try { process.kill(pid, 0); alive = true } catch (e) { alive = e.code === "EPERM" }
    }
    if (alive) throw new Error("Another repo-count crawl is running (pid " + pid + ")")
    fs.unlinkSync(lockFile)
  }
  fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" })
  const release = () => {
    try {
      if (fs.readFileSync(lockFile, "utf8").trim() === String(process.pid)) fs.unlinkSync(lockFile)
    } catch {}
  }
  process.on("exit", release)

  try {
    let files
    if (options.id) {
      const id = String(options.id)
      if (!/^[^/\\]+$/.test(id) || id === "." || id === "..") throw new Error("Invalid id: " + id)
      if (!fs.existsSync(path.join(conceptsFolder, id + ".scroll"))) throw new Error("Unknown concept: " + id)
      files = [id + ".scroll"]
    } else {
      files = fs.readdirSync(conceptsFolder).filter(f => f.endsWith(".scroll")).sort()
    }

    const entries = []
    for (const f of files) {
      const id = f.slice(0, -7)
      if (skip.has(id)) continue
      const file = path.join(conceptsFolder, f)
      const block = findLanguageBlock(fs.readFileSync(file, "utf8").split("\n"))
      if (block) entries.push({ id, file, language: block.language })
    }

    const cache = fs.existsSync(cacheFile) ? JSON.parse(fs.readFileSync(cacheFile, "utf8")) : {}
    const languages = [...new Set(entries.map(e => e.language))]
    const started = Date.now()
    const fresh = language => {
      const c = cache[language]
      if (!c || !c.fetchedAt) return false
      if (refresh && c.fetchedAt < started) return false
      return Date.now() - c.fetchedAt < cacheMs
    }

    let auth = null
    let lastRequest = 0
    let nextAllowed = 0
    const results = new Map()
    let cached = 0
    let done = 0

    async function waitUntilReady() {
      const until = Math.max(lastRequest + 2100, nextAllowed)
      if (until > Date.now()) await sleep(until - Date.now())
    }

    async function search(language) {
      if (!auth) {
        auth = getAuth()
        console.log("GitHub repo counts: using " + auth.source + " access")
      }
      const params = new URLSearchParams({ q: 'language:"' + language + '"', per_page: "1" })
      const url = "https://api.github.com/search/repositories?" + params.toString()
      let lastError
      for (let attempt = 0; attempt < 6; attempt++) {
        await waitUntilReady()
        lastRequest = Date.now()
        let res
        try {
          const headers = { "User-Agent": "pldb-crawler", Accept: "application/vnd.github+json" }
          if (auth.token) headers.Authorization = "Bearer " + auth.token
          res = await fetch(url, { headers, signal: AbortSignal.timeout(30000) })
        } catch (e) {
          lastError = e.message || String(e)
          await sleep(Math.min(60000, 2000 * 2 ** attempt))
          continue
        }

        if (res.headers.get("x-ratelimit-remaining") === "0") {
          const reset = Number(res.headers.get("x-ratelimit-reset"))
          if (reset) nextAllowed = Math.max(nextAllowed, reset * 1000 + 1000)
        }

        if (res.status === 401) {
          throw new Error("GitHub authentication failed (HTTP 401)")
        }
        if (res.status === 422) {
          let detail = ""
          try {
            const body = await res.json()
            detail = (body.errors || []).map(e => typeof e === "string" ? e : (e.message || e.field || e.code || "")).filter(Boolean).join("; ") || body.message || ""
          } catch {}
          return { status: 422, error: detail, fetchedAt: Date.now() }
        }
        if (res.status === 403 || res.status === 429) {
          let body = ""
          try { body = await res.text() } catch {}
          const retryAfter = Number(res.headers.get("retry-after"))
          const reset = Number(res.headers.get("x-ratelimit-reset"))
          let until
          if (retryAfter > 0) until = Date.now() + retryAfter * 1000 + 1000
          else if (res.headers.get("x-ratelimit-remaining") === "0" && reset) until = Math.max(Date.now(), reset * 1000) + 1000
          else if (res.status === 429 || /rate limit|abuse|secondary/i.test(body)) until = Date.now() + 60000 * (attempt + 1)
          else if (reset && reset * 1000 > Date.now() && attempt === 0 && res.headers.has("x-ratelimit-reset")) until = reset * 1000 + 1000
          else throw new Error("GitHub search HTTP 403; check token permissions")
          lastError = "GitHub search HTTP " + res.status
          nextAllowed = Math.max(nextAllowed, until)
          console.log("GitHub repo counts: HTTP " + res.status + ", waiting " + Math.ceil((until - Date.now()) / 1000) + "s")
          continue
        }
        if (res.ok) {
          try {
            const body = await res.json()
            if (!Number.isInteger(body.total_count)) throw new Error("Unexpected GitHub search response")
            if (body.incomplete_results) throw new Error("GitHub returned incomplete search results")
            return { status: 200, count: body.total_count, fetchedAt: Date.now() }
          } catch (e) {
            lastError = e.message || String(e)
          }
        } else if (res.status >= 500) {
          lastError = "GitHub search HTTP " + res.status
        } else {
          throw new Error("GitHub search HTTP " + res.status)
        }
        await sleep(Math.min(60000, 2000 * 2 ** attempt))
      }
      throw new Error(lastError || "GitHub search failed")
    }

    console.log("GitHub repo counts: " + entries.length + " concepts, " + languages.length + " languages")
    const report = { dryRun, selected: entries.length, cached: 0, changedFiles: [], entries: [] }
    const progressFile = path.join(outDir, dryRun ? "repo-counts-dry-run-progress.json" : "repo-counts-progress.json")
    const entriesByLanguage = new Map()
    for (const entry of entries) {
      if (!entriesByLanguage.has(entry.language)) entriesByLanguage.set(entry.language, [])
      entriesByLanguage.get(entry.language).push(entry)
    }

    function applyEntry(entry, result) {
      const record = { id: entry.id, file: "concepts/" + entry.id + ".scroll", language: entry.language }
      report.entries.push(record)
      try {
        const original = fs.readFileSync(entry.file, "utf8")
        const block = findLanguageBlock(original.split("\n"))
        if (!block || block.language !== entry.language) throw new Error("githubLanguage changed during crawl; left unchanged")
        const updated = result.status === 200 ? setRepoCount(original, result.count) : null
        if (result.status === 422) {
          Object.assign(record, { status: "422", error: result.error })
        } else if (result.status !== 200) {
          Object.assign(record, { status: "failed", error: result.error })
        } else {
          record.before = updated.before === null ? null : Number(updated.before)
          record.after = result.count
          // A zero count likely means the language name is wrong; preserve existing data.
          if (result.count === 0) {
            record.status = "zero"
          } else {
            record.status = "ok"
            if (updated.text !== original) {
              if (!dryRun) {
                if (fs.readFileSync(entry.file, "utf8") !== original) throw new Error("File changed during crawl; left unchanged")
                fs.writeFileSync(entry.file, updated.text)
              }
              record.changed = true
              report.changedFiles.push(record.file)
            }
          }
        }
      } catch (e) {
        record.status = "failed"
        record.error = e.message || String(e)
      }
      if (["422", "zero", "failed"].includes(record.status)) {
        console.log(record.status + " " + record.id + " (" + record.language + ")" + (record.error ? ": " + record.error : "") + " - left unchanged")
      }
    }

    for (const language of languages) {
      let result
      if (fresh(language)) {
        result = cache[language]
        cached++
        report.cached = cached
      } else {
        try {
          result = await search(language)
          cache[language] = result
          writeJsonAtomic(cacheFile, cache)
        } catch (e) {
          const error = e.message || String(e)
          result = { status: "failed", error }
          console.error("Failed " + language + ": " + error)
          if (/HTTP 401/.test(error)) throw e
        }
      }
      for (const entry of entriesByLanguage.get(language)) applyEntry(entry, result)
      writeJsonAtomic(progressFile, report)
      done++
      if (done % 25 === 0 || done === languages.length) {
        console.log("GitHub repo counts: " + done + "/" + languages.length + " (" + cached + " cached, " + report.changedFiles.length + (dryRun ? " would change)" : " files updated)"))
      }
    }
    report.entries.sort((x, y) => x.file < y.file ? -1 : x.file > y.file ? 1 : 0)

    const reportFile = path.join(outDir, dryRun ? "repo-counts-dry-run.json" : "repo-counts-last-run.json")
    writeJsonAtomic(reportFile, report)
    const failed = report.entries.filter(e => e.status === "failed").length
    console.log(
      "GitHub repo counts: " + report.changedFiles.length + (dryRun ? " files would be updated, " : " files updated, ") +
      report.entries.filter(e => e.status === "zero").length + " zero, " +
      report.entries.filter(e => e.status === "422").length + " unprocessable, " +
      failed + " failed. Report: " + reportFile
    )
    if (failed) process.exitCode = 1
    return report
  } finally {
    release()
    process.removeListener("exit", release)
  }
}

module.exports = { crawlGitHub, crawlGitHubRepoCounts, parseRepo, applyData, findBlocks, fromHtml, setRepoCount, getAuth }

if (require.main === module) {
  crawlGitHub({ id: process.argv[2] }).catch(error => {
    console.error(error.message || error)
    process.exitCode = 1
  })
}
