const { execSync } = require("child_process")

const timeout = Number(process.env.GIT_TIMEOUT_MS) || 60 * 1000 * 10
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" }

function normalizeRepoUrl(url) {
  const trimmed = String(url).trim()
  const gh = trimmed.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)(?:\/.*)?$/i)
  if (gh) return `https://github.com/${gh[1]}/${gh[2].replace(/\.git$/i, "")}`
  return trimmed.replace(/\/+$/g, "")
}

class GitStats {
  constructor(repoUrl, targetDir) {
    this.originalRepoUrl = repoUrl
    this.repoUrl = normalizeRepoUrl(repoUrl)
    this.targetDir = targetDir
  }

  clone() {
    const { repoUrl, targetDir } = this
    console.log(`Cloning into ${this.targetDir}`)
    const command = `git clone --quiet ${repoUrl} ${targetDir}`
    try {
      execSync(command, { encoding: "utf8", timeout, stdio: "pipe", env: gitEnv })
    } catch (err) {
      // Don't leave a half-cloned directory that a later run mistakes for a cache hit.
      try {
        execSync(`rm -rf "${targetDir}"`)
      } catch (_) {}
      throw err
    }
    return this
  }

  pull() {
    const { targetDir } = this
    console.log(`Pulling into ${this.targetDir}`)
    const command = `git pull --ff-only --quiet`
    execSync(command, { encoding: "utf8", timeout, cwd: targetDir, stdio: "pipe", env: gitEnv })
    return this
  }

  execGitCommand(command) {
    return execSync(`git ${command}`, {
      encoding: "utf8",
      cwd: this.targetDir,
      maxBuffer: 100 * 1024 * 1024,
      timeout,
      env: gitEnv
    })
  }

  get firstCommit() {
    const command = 'log --reverse --pretty=format:"%ad" | head -n 1'
    const output = this.execGitCommand(command)
    return new Date(output.trim()).getFullYear()
  }

  get newestCommit() {
    const command = 'log --pretty=format:"%ad" | head -n 1'
    const output = this.execGitCommand(command)
    return new Date(output.trim()).getFullYear()
  }

  get commits() {
    const command = "rev-list --all --count"
    const output = this.execGitCommand(command)
    return Number(output.trim())
  }

  get committers() {
    const command = 'log --pretty=format:"%aN <%aE>"'
    const output = this.execGitCommand(command)
    const lines = output.trim().split("\n")
    const uniqueContributors = new Set(lines)
    return uniqueContributors.size
  }

  get files() {
    const command = "ls-files | wc -l"
    const output = this.execGitCommand(command)
    return Number(output.trim())
  }

  get mb() {
    const command = "du -sm .git/objects | cut -f1"
    const output = execSync(`${command}`, { encoding: "utf8", cwd: this.targetDir, maxBuffer: 100 * 1024 * 1024, env: gitEnv })
    return Number(output.trim())
  }

  get linesOfCode() {
    // Exclude common non-code file extensions and binary files
    const command = `ls-files | grep -vE '\.(png|jpg|jpeg|gif|bmp|ico|pdf|doc|docx|xls|xlsx|ppt|pptx|zip|tar|gz|rar|7z|exe|dll|so|bin|o|obj|a)$' | xargs cat 2>/dev/null | wc -l`
    const output = this.execGitCommand(command)
    return Number(output.trim())
  }

  get summary() {
    return {
      firstCommit: this.firstCommit,
      newestCommit: this.newestCommit,
      commits: this.commits,
      mb: this.mb,
      committers: this.committers,
      files: this.files,
      linesOfCode: this.linesOfCode
    }
  }
}

module.exports = { GitStats }
