#! /usr/bin/env node

/*

fetchContributors.mjs

- fetch https://api.github.com/repos/breck7/pldb/contributors
- fetch all pagination pages
- fetch profile details (name, website, twitter) for each current contributor
- compute first/last contribution years from git history
- merge with existing contributors so nobody is ever removed
- write a ScrollSet to pages/contributors.scroll
- run the Scroll build in pages/ to generate contributors.json/tsv/csv
- pass --local to refresh contribution years from git without network requests

*/

import ky from "ky"
import fs from "fs"
import path from "path"
import { execFileSync } from "child_process"
import { fileURLToPath } from "url"
import { dirname } from "path"

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const API_URL = "https://api.github.com/repos/breck7/pldb/contributors"
const REPO_DIR = path.join(__dirname, "..")
const PAGES_DIR = path.join(REPO_DIR, "pages")
const SCROLL_FILE = path.join(PAGES_DIR, "contributors.scroll")
const JSON_FILE = path.join(PAGES_DIR, "contributors.json")
const MAX_PROFILE_CONCURRENCY = 5

// GitHub logins whose git author name/email differs from their GitHub profile.
const GIT_AUTHOR_ALIASES = {
  lngns: { names: ["Longinus"], emails: ["contact@lngnslnvsk.net"] },
  "tif-calin": { names: ["Culi"] },
  kugurerdem: { names: ["kugurerdem"], emails: ["k.ugurerdem@gmail.com"] },
  rugudev: { names: ["kugurerdem"], emails: ["k.ugurerdem@gmail.com"] },
  iczelia: { emails: ["27734421+kspalaiologos@users.noreply.github.com"] },
  superfola: { names: ["Alexandre Plateau"], emails: ["lexplt.dev@gmail.com"] },
  adityaxdiwakar: { names: ["Aditya Diwakar"], emails: ["aditya@diwakar.io"] },
  akkartik: { names: ["Kartik K. Agaram", "Kartik Agaram"], emails: ["vc@akkartik.com"] },
  jochenleidner: { names: ["Jochen L. Leidner"], emails: ["leidner@acm.org"] },
  kingmob: { names: ["matthew"], emails: ["matthew@modulolotus.net"] },
  lnds: { names: ["Eduardo Díaz"], emails: ["ediaz@dcc8090.cl"] },
  nairboon: { names: ["Remo H"], emails: ["remo.hertig@bluewin.ch"] },
  wisentini: { names: ["Marcos Visentini"], emails: ["marcosvisentini@gmail.com"] },
  luodoctor: { names: ["neko233"], emails: ["qq1417015340@gmail.com"] },
  testtest2227: { emails: ["anon@example.com"] },
  "vyxal-bot-old": { names: ["lyxal"], emails: ["lyxalcgcc@gmail.com"] }
}

function normalizeIdentity(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
}

function normalizeUrl(value) {
  const url = (value || "").trim()
  if (!url) return ""
  if (/^https?:\/\//i.test(url)) return url
  return `https://${url}`
}

function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
}

function parseProfileHtml(html) {
  const nameMatch = html.match(/<span[^>]*itemprop="name"[^>]*>\s*([\s\S]*?)<\/span>/)
  let name = ""
  if (nameMatch) {
    name = decodeEntities(nameMatch[1].replace(/<[^>]*>/g, " "))
      .replace(/\s+/g, " ")
      .trim()
  }

  let website = ""
  const websiteBlock = html.match(/<li[^>]*itemprop="url"[^>]*>[\s\S]*?<\/li>/)
  if (websiteBlock) {
    const href = websiteBlock[0].match(/<a[^>]*href="([^"]+)"/)
    if (href) website = normalizeUrl(decodeEntities(href[1]))
  }

  let twitter = ""
  for (const match of html.matchAll(/<li[^>]*itemprop="social"[^>]*>[\s\S]*?<\/li>/g)) {
    const href = match[0].match(/<a[^>]*href="([^"]+)"/)
    if (!href) continue
    const url = decodeEntities(href[1])
    if (/^https?:\/\/(www\.)?(twitter|x)\.com\//i.test(url)) {
      twitter = normalizeUrl(url)
      break
    }
  }

  return { name, website, twitter }
}

function parseExistingScroll(text) {
  const existing = new Map()
  const fields = ["name", "website", "twitter", "github", "avatar", "contributions", "firstContribution", "lastContribution"]
  const integerFields = new Set(["contributions", "firstContribution", "lastContribution"])
  let current = null
  let inConcepts = false

  for (const line of text.split("\n")) {
    if (!line.trim() || line.trim().startsWith("//")) continue
    if (!line.startsWith(" ")) {
      const [cue, ...rest] = line.split(" ")
      const value = rest.join(" ").trim()
      if (cue === "login" && value) {
        inConcepts = true
        current = { login: value }
        existing.set(value.toLowerCase(), current)
        continue
      }
      if (inConcepts && current && fields.includes(cue) && value) {
        const parsed = integerFields.has(cue) ? parseInt(value) : value
        current[cue] = parsed
      }
    }
  }

  return existing
}

function toRecordFromJson(item) {
  const record = { login: item.login }
  const name = item.name
  const website = item.website || normalizeUrl(item.blog)
  const twitter = item.twitter || (item.twitter_username ? `https://x.com/${item.twitter_username}` : "")
  const github = item.github || item.html_url
  const avatar = item.avatar || item.avatar_url
  const contributions = item.contributions
  const firstContribution = item.firstContribution
  const lastContribution = item.lastContribution

  if (name) record.name = name
  if (website) record.website = website
  if (twitter) record.twitter = twitter
  if (github) record.github = github
  if (avatar) record.avatar = avatar
  if (contributions !== undefined) record.contributions = contributions
  if (firstContribution !== undefined && firstContribution !== null && firstContribution !== "") {
    record.firstContribution = parseInt(firstContribution)
  }
  if (lastContribution !== undefined && lastContribution !== null && lastContribution !== "") {
    record.lastContribution = parseInt(lastContribution)
  }
  return record
}

function loadExisting() {
  if (fs.existsSync(SCROLL_FILE)) {
    const existing = parseExistingScroll(fs.readFileSync(SCROLL_FILE, "utf8"))
    if (existing.size) return existing
  }
  if (fs.existsSync(JSON_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(JSON_FILE, "utf8"))
      if (Array.isArray(parsed)) {
        const existing = new Map()
        parsed.forEach(item => {
          if (!item.login) return
          existing.set(item.login.toLowerCase(), toRecordFromJson(item))
        })
        if (existing.size) return existing
      }
    } catch (err) {
      console.warn("Could not read existing contributors.json:", err.message)
    }
  }
  return new Map()
}

async function fetchContributors(url = API_URL, page = 1, allContributors = []) {
  const headers = {
    "User-Agent": "fetchContributorsScript"
  }
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`

  const response = await ky.get(`${url}?page=${page}&per_page=100`, { headers }).json()

  if (Array.isArray(response) && response.length > 0) {
    allContributors.push(...response)
    return fetchContributors(url, page + 1, allContributors)
  }

  return allContributors
}

async function fetchProfileFromApi(login, token) {
  const response = await ky.get(`https://api.github.com/users/${login}`, {
    headers: {
      "User-Agent": "fetchContributorsScript",
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json"
    },
    throwHttpErrors: false,
    retry: 0
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error(`GitHub API profile request failed with ${response.status}`)
  const data = await response.json()
  const twitter = data.twitter_username ? `https://x.com/${data.twitter_username}` : ""
  return {
    name: (data.name || "").trim(),
    website: normalizeUrl(data.blog),
    twitter
  }
}

async function fetchProfileFromHtml(login) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const response = await ky.get(`https://github.com/${login}`, {
      headers: { "User-Agent": "Mozilla/5.0 fetchContributors" },
      throwHttpErrors: false,
      retry: 0
    })
    if (response.status === 404) return null
    if (response.ok) {
      const html = await response.text()
      return parseProfileHtml(html)
    }
    await new Promise(resolve => setTimeout(resolve, 2000 * (attempt + 1)))
  }
  throw new Error(`Failed to fetch profile for ${login}`)
}

async function fetchProfile(login) {
  const token = process.env.GITHUB_TOKEN
  return token ? fetchProfileFromApi(login, token) : fetchProfileFromHtml(login)
}

function sanitizeValue(value) {
  return String(value).replace(/\s+/g, " ").trim()
}

function getLoginFromEmail(email) {
  const normalized = normalizeIdentity(email)
  const [local, domain] = normalized.split("@")
  if (!local || !domain) return ""
  if (domain === "users.noreply.github.com") {
    const plusIndex = local.lastIndexOf("+")
    return plusIndex >= 0 ? local.slice(plusIndex + 1) : local
  }
  return local.split("+")[0]
}

function computeGitContributionYears(contributors) {
  const yearsByLogin = new Map()
  const byLogin = new Map()
  const byName = new Map()

  for (const contributor of contributors.values()) {
    byLogin.set(normalizeIdentity(contributor.login), contributor)
    const names = [contributor.login, contributor.name, contributor.displayName]
    for (const name of names) {
      const key = normalizeIdentity(name)
      if (!key) continue
      if (!byName.has(key)) byName.set(key, [])
      const matches = byName.get(key)
      if (!matches.includes(contributor)) matches.push(contributor)
    }
  }

  const aliasNameToLogins = new Map()
  const aliasEmailToLogins = new Map()
  const addAlias = (map, key, login) => {
    const normalizedKey = normalizeIdentity(key)
    const normalizedLogin = normalizeIdentity(login)
    if (!normalizedKey) return
    if (!map.has(normalizedKey)) map.set(normalizedKey, [])
    const logins = map.get(normalizedKey)
    if (!logins.includes(normalizedLogin)) logins.push(normalizedLogin)
  }
  for (const [login, aliases] of Object.entries(GIT_AUTHOR_ALIASES)) {
    for (const name of aliases.names || []) addAlias(aliasNameToLogins, name, login)
    for (const email of aliases.emails || []) addAlias(aliasEmailToLogins, email, login)
  }

  const resolveContributors = (name, email) => {
    const normalizedName = normalizeIdentity(name)
    const normalizedEmail = normalizeIdentity(email)
    const matchedLogins = new Set()
    const emailLogin = getLoginFromEmail(email)
    if (emailLogin && byLogin.has(emailLogin)) matchedLogins.add(emailLogin)
    for (const login of aliasEmailToLogins.get(normalizedEmail) || []) matchedLogins.add(login)
    for (const login of aliasNameToLogins.get(normalizedName) || []) matchedLogins.add(login)
    if (matchedLogins.size) {
      return Array.from(matchedLogins)
        .filter(login => byLogin.has(login))
        .map(login => byLogin.get(login))
    }
    const nameMatches = byName.get(normalizedName)
    if (nameMatches && nameMatches.length) {
      return [
        nameMatches.reduce((best, contributor) =>
          (contributor.contributions || 0) > (best.contributions || 0) ? contributor : best
        )
      ]
    }
    return []
  }

  let output = ""
  try {
    output = execFileSync("git", ["-C", REPO_DIR, "log", "--format=%aI%x09%aN%x09%aE"], {
      encoding: "utf8",
      maxBuffer: 128 * 1024 * 1024
    })
  } catch (err) {
    console.warn("Could not read git history for contribution years:", err.message)
    return yearsByLogin
  }

  for (const line of output.trim().split("\n")) {
    if (!line) continue
    const [date, name, email] = line.split("\t")
    const year = parseInt((date || "").slice(0, 4))
    if (!year || !name || !email) continue
    for (const contributor of resolveContributors(name, email)) {
      const key = normalizeIdentity(contributor.login)
      const existing = yearsByLogin.get(key)
      if (!existing) yearsByLogin.set(key, { first: year, last: year })
      else {
        if (year < existing.first) existing.first = year
        if (year > existing.last) existing.last = year
      }
    }
  }

  return yearsByLogin
}

function formatScrollSet(contributors) {
  const lines = [
    "buildConcepts contributors.json contributors.tsv contributors.csv",
    " sortBy -contributions",
    "",
    "// A ScrollSet of everyone who has contributed to the PLDB repo.",
    "// Generated by code/fetchContributors.mjs.",
    "// Existing contributors are preserved and merged when this file is refreshed.",
    "",
    "loginParser",
    " extends abstractIdParser",
    " description GitHub login of the contributor.",
    " float sortIndex 1",
    "",
    "contributorNameParser",
    " cue name",
    " extends abstractStringMeasureParser",
    " description Name listed on the contributor's GitHub profile.",
    " float sortIndex 1.1",
    "",
    "contributorDisplayNameParser",
    " cue displayName",
    " boolean isComputed true",
    " extends abstractStringMeasureParser",
    " description Contributor's name if available, otherwise their GitHub login.",
    " float sortIndex 1.05",
    " javascript",
    "  computeValue(concept) {",
    '   return concept.get("name") || concept.get("login") || ""',
    "  }",
    "",
    "contributorWebsiteParser",
    " cue website",
    " extends abstractUrlMeasureParser",
    " description Website listed on the contributor's GitHub profile.",
    " float sortIndex 1.2",
    "",
    "contributorTwitterParser",
    " cue twitter",
    " extends abstractUrlMeasureParser",
    " description Twitter/X profile listed on the contributor's GitHub profile.",
    " float sortIndex 1.3",
    "",
    "contributorGithubParser",
    " cue github",
    " extends abstractUrlMeasureParser",
    " description GitHub profile URL.",
    " float sortIndex 1.4",
    "",
    "contributorAvatarParser",
    " cue avatar",
    " extends abstractUrlMeasureParser",
    " description GitHub avatar URL.",
    " float sortIndex 1.5",
    "",
    "contributorContributionsParser",
    " cue contributions",
    " extends abstractIntegerMeasureParser",
    " description Number of contributions to the PLDB repo.",
    " float sortIndex 1.6",
    "",
    "contributorFirstContributionParser",
    " cue firstContribution",
    " extends abstractIntegerMeasureParser",
    " description Year of the contributor's first commit to the PLDB repo.",
    " float sortIndex 1.7",
    "",
    "contributorLastContributionParser",
    " cue lastContribution",
    " extends abstractIntegerMeasureParser",
    " description Year of the contributor's most recent commit to the PLDB repo.",
    " float sortIndex 1.8",
    "",
    "// Data",
    ""
  ]

  const sorted = Array.from(contributors.values()).sort((a, b) => {
    const diff = (b.contributions || 0) - (a.contributions || 0)
    if (diff) return diff
    return a.login.toLowerCase().localeCompare(b.login.toLowerCase())
  })

  for (const contributor of sorted) {
    lines.push(`login ${contributor.login}`)
    if (contributor.name) lines.push(`name ${sanitizeValue(contributor.name)}`)
    if (contributor.website) lines.push(`website ${sanitizeValue(contributor.website)}`)
    if (contributor.twitter) lines.push(`twitter ${sanitizeValue(contributor.twitter)}`)
    if (contributor.github) lines.push(`github ${sanitizeValue(contributor.github)}`)
    if (contributor.avatar) lines.push(`avatar ${sanitizeValue(contributor.avatar)}`)
    if (contributor.contributions !== undefined && contributor.contributions !== null) {
      lines.push(`contributions ${contributor.contributions}`)
    }
    if (contributor.firstContribution !== undefined && contributor.firstContribution !== null && !isNaN(contributor.firstContribution)) {
      lines.push(`firstContribution ${contributor.firstContribution}`)
    }
    if (contributor.lastContribution !== undefined && contributor.lastContribution !== null && !isNaN(contributor.lastContribution)) {
      lines.push(`lastContribution ${contributor.lastContribution}`)
    }
    lines.push("")
  }

  return lines.join("\n").replace(/\n+$/, "\n")
}

async function main() {
  try {
    const localOnly = process.argv.includes("--local")
    const existing = loadExisting()
    const contributors = new Map(existing)
    const liveContributors = localOnly ? [] : await fetchContributors()

    for (const item of liveContributors) {
      if (!item.login) continue
      const key = item.login.toLowerCase()
      const record = contributors.get(key) || { login: item.login }
      record.login = item.login
      if (item.html_url) record.github = item.html_url
      if (item.avatar_url) record.avatar = item.avatar_url
      if (item.contributions !== undefined) record.contributions = item.contributions
      contributors.set(key, record)
    }

    const liveKeys = liveContributors.map(item => item.login).filter(Boolean)
    let index = 0
    let updatedSinceLog = 0
    async function worker() {
      while (index < liveKeys.length) {
        const login = liveKeys[index++]
        const key = login.toLowerCase()
        const record = contributors.get(key)
        try {
          const profile = await fetchProfile(login)
          if (profile) {
            record.name = sanitizeValue(profile.name)
            record.website = sanitizeValue(profile.website)
            record.twitter = sanitizeValue(profile.twitter)
            if (!record.name) delete record.name
            if (!record.website) delete record.website
            if (!record.twitter) delete record.twitter
          }
        } catch (err) {
          console.warn(`Could not fetch profile for ${login}: ${err.message}`)
        }
        updatedSinceLog++
        if (updatedSinceLog % 25 === 0) console.log(`Fetched ${updatedSinceLog}/${liveKeys.length} profiles`)
      }
    }
    if (!localOnly) await Promise.all(Array.from({ length: MAX_PROFILE_CONCURRENCY }, worker))

    const gitYears = computeGitContributionYears(contributors)
    for (const [key, record] of contributors) {
      const years = gitYears.get(key)
      if (!years) continue
      record.firstContribution = years.first
      record.lastContribution = years.last
    }
    console.log(`Computed contribution years for ${gitYears.size} contributors from git history`)

    fs.writeFileSync(SCROLL_FILE, formatScrollSet(contributors))
    console.log(`Wrote ${contributors.size} contributors (${liveKeys.length} live) to ${SCROLL_FILE}`)
  } catch (error) {
    console.error("Error fetching contributors:", error)
    process.exitCode = 1
  }
}

main()
