#! /usr/bin/env node

const fs = require("fs")
const path = require("path")

const { Particle } = require("scrollsdk/products/Particle.js")
const { Utils } = require("scrollsdk/products/Utils.js")
const { Disk } = require("scrollsdk/products/Disk.node.js")
const { ScrollSetCLI } = require("scroll/ScrollSetCLI.js")
const { execSync } = require("child_process")
const semver = require("semver")
const lodash = require("lodash")

const baseFolder = path.join(__dirname)
const ignoreFolder = path.join(baseFolder, "ignore")

class PLDBCli extends ScrollSetCLI {
  baseFolder = __dirname
  conceptsFolder = path.join(baseFolder, "concepts")
  parsersFile = path.join(__dirname, "code", "measures.parsers")
  scrollSetName = "pldb"
  compiledConcepts = path.join(__dirname, "./pldb.json")

  get keywordsOneHotCsv() {
    if (!this.quickCache.keywordsOneHotCsv) this.quickCache.keywordsOneHotCsv = new Particle(this.keywordsOneHot).asCsv
    return this.quickCache.keywordsOneHotCsv
  }

  makeNames(concept) {
    return [
      concept.name,
      concept.id,
      concept.standsFor,
      concept.githubLanguage,
      concept.wikipediaTitle,
      concept.aka
    ].filter(i => i)
  }

  get keywordsOneHot() {
    if (this.quickCache.keywordsOneHot) return this.quickCache.keywordsOneHot
    const { keywordsTable } = this
    const allKeywords = keywordsTable.rows.map(row => row.keyword)
    const langsWithKeywords = this.topLanguages.filter(file => file.has("keywords"))
    const headerRow = allKeywords.slice()
    headerRow.unshift("id")
    const rows = langsWithKeywords.map(file => {
      const row = [file.id]
      const keywords = new Set(file.keywords)
      allKeywords.forEach(keyword => {
        row.push(keywords.has(keyword) ? 1 : 0)
      })
      return row
    })
    rows.unshift(headerRow)
    this.quickCache.keywordsOneHot = rows
    return rows
  }

  async crawlGitHubCommand(id) {
    const { crawlGitHub } = require("./code/crawlGitHub.js")
    try {
      await crawlGitHub({ baseFolder: this.baseFolder, conceptsFolder: this.conceptsFolder, id })
    } catch (error) {
      console.error(error.message || error)
      process.exitCode = 1
    }
  }

  async crawlGitHubRepoCountsCommand(id) {
    const { crawlGitHubRepoCounts } = require("./code/crawlGitHub.js")
    try {
      await crawlGitHubRepoCounts({ baseFolder: this.baseFolder, conceptsFolder: this.conceptsFolder, id })
    } catch (error) {
      console.error(error.message || error)
      process.exitCode = 1
    }
  }

  async crawlWikipediaCommand(id) {
    const { crawlWikipedia } = require("./code/crawlWikipedia.js")
    try {
      await crawlWikipedia({ baseFolder: this.baseFolder, conceptsFolder: this.conceptsFolder, id })
    } catch (error) {
      console.error(error.message || error)
      process.exitCode = 1
    }
  }

  async crawlRedditPLCommand() {
    // Todo: figuring out best repo orgnization for crawlers.
    // Note: this currently assumes you have crawlers project installed separateely.
    const { RedditImporter } = require("../crawlers/reddit.com/Reddit.js")

    const importer = new RedditImporter(this.concepts, this.conceptsFolder)
    await importer.createFromAnnouncementsCommand()
  }

  async allCommand(lang) {
    await this.crawlGitsCommand(lang)
    await this.crawlGitHubCommand(lang)
    await this.addWrittenInCommand(lang)
  }

  updateRepoStatsFile(file, summary) {
    const filePath = this.makeFilePath(file.id)
    const original = fs.readFileSync(filePath, "utf8")
    const lines = original.split("\n")

    if (!/^appeared /m.test(original) && summary.firstCommit) {
      const nameIdx = lines.findIndex(line => /^name /.test(line))
      if (nameIdx >= 0) lines.splice(nameIdx + 1, 0, `appeared ${summary.firstCommit}`)
    }

    const props = [
      ["firstCommit", summary.firstCommit],
      ["newestCommit", summary.newestCommit],
      ["commits", summary.commits],
      ["mb", summary.mb],
      ["committers", summary.committers],
      ["files", summary.files],
      ["linesOfCode", summary.linesOfCode]
    ].filter(([, value]) => value !== undefined && value !== null && value !== "")

    const repoStatsIdx = lines.findIndex(line => /^repoStats(\s|$)/.test(line))
    if (repoStatsIdx < 0) {
      let insertAt = lines.findIndex(line => /^example(\s|$)/.test(line))
      if (insertAt < 0) insertAt = lines.length
      const block = ["repoStats", ...props.map(([key, value]) => ` ${key} ${value}`)]
      if (insertAt > 0 && lines[insertAt - 1].trim() !== "") block.unshift("")
      if (insertAt < lines.length && lines[insertAt].trim() !== "") block.push("")
      lines.splice(insertAt, 0, ...block)
    } else {
      let blockEnd = repoStatsIdx + 1
      while (blockEnd < lines.length && /^[ \t]+\S/.test(lines[blockEnd])) blockEnd++
      const block = lines.slice(repoStatsIdx + 1, blockEnd)
      const keyIndex = new Map()
      block.forEach((line, i) => {
        const m = /^[ \t]+([^\s]+)/.exec(line)
        if (m && !keyIndex.has(m[1])) keyIndex.set(m[1], i)
      })
      const appended = []
      for (const [key, value] of props) {
        if (keyIndex.has(key)) {
          lines[repoStatsIdx + 1 + keyIndex.get(key)] = ` ${key} ${value}`
        } else {
          appended.push(` ${key} ${value}`)
        }
      }
      lines.splice(blockEnd, 0, ...appended)
    }

    const updated = lines.join("\n")
    if (updated !== original) fs.writeFileSync(filePath, updated)
  }

  async crawlGitsCommand(lang) {
    const { GitStats } = require("./code/gitStats.js")
    const concurrency = Math.max(1, Number(process.env.GITS_CONCURRENCY || 2))
    const idsFilter = process.env.GITS_IDS
      ? new Set(process.env.GITS_IDS.split(",").map(s => s.trim()).filter(Boolean))
      : undefined
    let files = this.concepts.filter(file => file.mainRepo)
    if (lang && lang !== "all") files = files.filter(file => file.id === lang)
    if (idsFilter) files = files.filter(file => idsFilter.has(file.id))
    if (process.env.GITS_MISSING_ONLY === "1") {
      files = files.filter(
        file =>
          file.repoStats_firstCommit === undefined &&
          file.repoStats_commits === undefined &&
          file.repoStats_files === undefined &&
          file.repoStats_linesOfCode === undefined
      )
    }
    if (!idsFilter && !lang) files = lodash.shuffle(files)

    console.log(`Crawling git stats for ${files.length} repos (concurrency ${concurrency})...`)
    const failures = []
    let index = 0
    let done = 0
    const runOne = async file => {
      const targetFolder = path.join(this.gitsFolder, file.id)
      try {
        const gitStats = new GitStats(file.mainRepo, targetFolder)
        if (!Disk.exists(targetFolder)) gitStats.clone()
        else gitStats.pull()
        this.updateRepoStatsFile(file, gitStats.summary)
      } catch (err) {
        failures.push({ id: file.id, url: file.mainRepo, error: err.message })
        console.error(`❌ ${file.id}: ${err.message}`)
      }
      done++
      if (done % 25 === 0 || done === files.length) console.log(`Crawled ${done}/${files.length}`)
    }
    const workers = Array.from({ length: Math.min(concurrency, files.length) }, async () => {
      while (index < files.length) await runOne(files[index++])
    })
    await Promise.all(workers)
    const outPath = path.join(this.baseFolder, "ignore", "gitFailures.json")
    Disk.mkdir(path.dirname(outPath))
    Disk.write(outPath, JSON.stringify(failures, null, 2))
    console.log(`Done with ${failures.length} failures written to ${outPath}`)
  }

  async addWrittenInCommand(lang) {
    const files = lang ? this.concepts.filter(file => lang === file.id) : this.concepts
    const { addWrittenIn } = require("./code/addWrittenIn.js")
    files.forEach(file => {
      if (file.mainRepo && !file.writtenIn) addWrittenIn(file.id, this)
    })
  }

  gitsFolder = path.join(ignoreFolder, "node_modules", "gits") // toss in a fake "node_modules" folder to avoid a "scroll list" scan. hacky i know.

  async crawlVersionsCommand(lang) {
    this.concepts.forEach(async file => {
      if (lang && !lang.includes(file.id)) return
      const { mainRepo } = file
      if (!mainRepo) return
      const targetFolder = path.join(this.gitsFolder, file.id)
      if (file.latestVersion) return
      try {
        const version = this.extractVersion(targetFolder)
        if (version) this.setAndSave(file, "latestVersion", version)
      } catch (err) {
        console.error(err, file.id)
      }
    })
  }

  extractVersion(folderName) {
    const version = this.getLatestVersionFromTags(folderName)
    if (version) return version

    const packageJson = path.join(folderName, "package.json")
    if (Disk.exists(packageJson)) {
      const version = require(packageJson).version
      if (version !== "0.0.0") return version
    }
    const changesFile = path.join(folderName, "CHANGES.md")
    if (Disk.exists(changesFile)) {
      const hit = this.findVersion(Disk.read(changesFile))
      if (hit) return hit
    }
  }

  getLatestVersionFromTags(repoPath) {
    // Example usage
    // Fetch all tags
    execSync("git fetch --tags", { cwd: repoPath })

    // List all tags
    const tags = execSync("git tag", { encoding: "utf-8", cwd: repoPath })
      .split("\n")
      .filter(tag => semver.valid(tag)) // Filter valid semver tags

    // Sort tags using semver and get the latest version
    return tags.sort(semver.rcompare)[0]
  }

  findVersion(changesFile) {
    // Regular expression to match version numbers (e.g., v1.2.3, 1.2.3) but not dates like 2023.3.0
    const versionRegex = /\bv?(\d?\d?\d\.\d+\.\d+)\b/g
    // Find all version matches
    const versions = []
    let match
    while ((match = versionRegex.exec(changesFile)) !== null) {
      versions.push(match[1])
    }

    // Sort the versions in descending order to get the newest version first
    versions.sort((a, b) => {
      const aParts = a.split(".").map(Number)
      const bParts = b.split(".").map(Number)

      for (let i = 0; i < 3; i++) {
        if (aParts[i] > bParts[i]) return -1
        if (aParts[i] < bParts[i]) return 1
      }
      return 0
    })

    // The newest version is the first element in the sorted array
    return versions[0]
  }

  searchForConceptByFileExtensions(extensions = []) {
    const { extensionsMap } = this
    const hit = extensions.find(ext => extensionsMap.has(ext))
    return extensionsMap.get(hit)
  }

  get extensionsMap() {
    if (this.quickCache.extensionsMap) return this.quickCache.extensionsMap
    this.quickCache.extensionsMap = new Map()
    const extensionsMap = this.quickCache.extensionsMap
    this.concepts.forEach(concept => concept.extensions.split(" ").forEach(ext => extensionsMap.set(ext, concept.id)))

    return extensionsMap
  }
}

module.exports = { PLDBCli }

if (!module.parent) Utils.runCommand(new PLDBCli(), process.argv[2], process.argv[3])
