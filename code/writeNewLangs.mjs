#! /usr/bin/env node

// Regenerates newLangs.scroll (the "Newly Added Languages" homepage section) from git history.
// Run locally from a full (non-shallow) clone: node code/writeNewLangs.mjs
// "Added" = committer time of the commit that first added the file; renames keep the original time.

import fs from "fs"
import path from "path"
import { execSync } from "child_process"
import { fileURLToPath } from "url"

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const COUNT = 10
const git = cmd => execSync(cmd, { cwd: ROOT, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024 })

if (git("git rev-parse --is-shallow-repository").trim() === "true") {
  console.error("Refusing to write newLangs.scroll: this is a shallow clone, so git history is incomplete.")
  process.exit(1)
}

const commits = []
let current
for (const line of git("git -c diff.renameLimit=20000 -c core.quotepath=false log -M --name-status --format=C%ct -- concepts").split("\n")) {
  if (line.startsWith("C")) commits.push((current = { time: parseInt(line.slice(1)), changes: [] }))
  else if (line.trim() && current) current.changes.push(line.split("\t"))
}

const origin = {}
for (const { time, changes } of commits.reverse()) {
  for (const change of changes) if (change[0] === "A" && !(change[1] in origin)) origin[change[1]] = time
  for (const change of changes) {
    if (change[0][0] !== "R") continue
    const [, from, to] = change
    if (from in origin) origin[to] = origin[from]
    else if (!(to in origin)) origin[to] = time
  }
}

const escapeHtml = value =>
  String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

const conceptsDir = path.join(ROOT, "concepts")
const rows = fs
  .readdirSync(conceptsDir)
  .filter(file => file.endsWith(".scroll"))
  .sort()
  .map(file => {
    const id = file.slice(0, -".scroll".length)
    const fullPath = path.join(conceptsDir, file)
    const match = fs.readFileSync(fullPath, "utf8").match(/^name (.+)$/m)
    const added = origin[`concepts/${file}`] || Math.floor(fs.statSync(fullPath).mtimeMs / 1000)
    return { id, name: match ? match[1].trim() : id, added }
  })
  .sort((a, b) => b.added - a.added)
  .slice(0, COUNT)

const links = rows.map(row => `<a href="concepts/${row.id}.html">${escapeHtml(row.name)}</a>`).join("&nbsp;·&#32;")
const content = `importOnly

Newly Added Languages
 class pldbHomepageLink

${links}
`
fs.writeFileSync(path.join(ROOT, "newLangs.scroll"), content)

for (const row of rows) console.log(`${new Date(row.added * 1000).toISOString()}  ${row.name} (${row.id})`)
console.log(`Wrote newLangs.scroll with ${rows.length} languages.`)
