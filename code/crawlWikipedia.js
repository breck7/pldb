const fs = require("fs")
const path = require("path")
const crypto = require("crypto")

// Usage:
//   node cli.js crawlWikipedia [id]
//   WIKIPEDIA_DRY_RUN=1 node cli.js crawlWikipedia [id]
//   WIKIPEDIA_REFRESH=1 node cli.js crawlWikipedia [id]
const CACHE_DAYS = 30
const BATCH_SIZE = 40
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function decode(value) {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function getField(text, key) {
  const lines = text.split(/\r?\n/)
  const index = lines.findIndex(line => line === key || line.startsWith(key + " ") || line.startsWith(key + "\t"))
  if (index < 0) return ""
  const value = lines[index].slice(key.length).trim()
  if (value) return value
  // A multiline value is still an existing value and must not be overwritten.
  if (lines[index + 1] && /^\s+\S/.test(lines[index + 1])) return lines[index + 1].trim()
  return ""
}

function parseLink(value) {
  let url = String(value || "").trim()
  const archive = url.match(/^https?:\/\/web\.archive\.org\/web\/[^/]+\/(https?:\/\/.*)/)
  if (archive) url = archive[1]
  let u
  try {
    u = new URL(url)
  } catch {
    return null
  }
  let host = u.hostname.toLowerCase().replace(".m.wikipedia.org", ".wikipedia.org")
  if (host === "en.wikipedia-on-ipfs.org") host = "en.wikipedia.org"
  if (!/^[a-z-]+\.wikipedia\.org$/.test(host)) return null
  let title = u.pathname.startsWith("/wiki/") ? decode(u.pathname.slice(6)) : u.searchParams.get("title")
  if (!title) return null
  title = title.replace(/_/g, " ").trim()
  title = title.charAt(0).toUpperCase() + title.slice(1)
  return { host, title, fragment: decode(u.hash.slice(1)), key: host + "|" + title }
}

function splitTopLevel(text) {
  const parts = []
  let braces = 0
  let brackets = 0
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const pair = text.slice(i, i + 2)
    if (pair === "{{") {
      braces++
      i++
    } else if (pair === "}}") {
      braces = Math.max(0, braces - 1)
      i++
    } else if (pair === "[[") {
      brackets++
      i++
    } else if (pair === "]]") {
      brackets = Math.max(0, brackets - 1)
      i++
    } else if (text[i] === "|" && braces === 0 && brackets === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }
  parts.push(text.slice(start))
  return parts
}

function stripReferences(text) {
  return String(text || "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!--[\s\S]*$/, "")
    .replace(/<ref\b[^>]*\/\s*>/gi, "")
    .replace(/<ref\b[^>]*>[\s\S]*?<\/ref\s*>/gi, "")
}

function templates(text) {
  const result = []
  let i = 0
  while (i < text.length) {
    const start = text.indexOf("{{", i)
    if (start < 0) break
    let depth = 0
    let end = start
    for (; end < text.length - 1; end++) {
      const pair = text.slice(end, end + 2)
      if (pair === "{{") {
        depth++
        end++
      } else if (pair === "}}") {
        depth--
        end++
        if (depth === 0) {
          end++
          break
        }
      }
    }
    if (depth !== 0) break
    result.push({ start, end, inner: text.slice(start + 2, end - 2) })
    i = Math.max(end, start + 2)
  }
  return result
}

const listTemplates = new Set([
  "unbulleted list", "ublist", "ubl", "plainlist", "plain list", "flatlist", "flat list",
  "hlist", "bulleted list", "bullet list", "blist", "cslist", "csv list", "collapsible list",
  "collapsiblelist", "list", "ordered list", "endplainlist"
])

function renderTemplate(inner, strict) {
  const parts = splitTopLevel(inner)
  const name = parts[0].trim().toLowerCase().replace(/[_-]+/g, " ")
  const pos = []
  const named = {}
  for (const arg of parts.slice(1)) {
    const kv = arg.match(/^\s*([\w -]+?)\s*=([\s\S]*)$/)
    if (kv) named[kv[1].trim()] = kv[2]
    else pos.push(arg)
  }
  const cleanPos = () => pos.map(p => cleanWiki(p, strict))
  if (name === "!" || name === "!!") return "\n"
  if (/^(?:start date|release date|end date|date table sorting|dts|sd|sda|date de début|date début)/.test(name)) {
    if (pos.length) {
      const cleaned = cleanPos().filter(Boolean)
      if (/^\d{4}$/.test(cleaned[0] || "")) return cleaned[0]
    }
    return cleanWiki(named.year || named["1"] || "", strict)
  }
  if (["circa", "c.", "c", "ca", "ca.", "approx"].includes(name)) return cleanPos().join(" ")
  if (listTemplates.has(name)) {
    const extra = Object.entries(named)
      .filter(([key]) => /^\d+$/.test(key))
      .map(([, value]) => cleanWiki(value, strict))
    return [...cleanPos(), ...extra].filter(Boolean).join("\n")
  }
  if (["nowrap", "no wrap", "nobr", "small", "smaller", "big", "center", "nobold"].includes(name))
    return cleanPos().join(" ")
  if (["interlanguage link", "ill", "interlanguage link multi", "interlanguage link forced"].includes(name))
    return cleanWiki(named.lt || named.l || pos[0] || "", strict)
  if (name === "lang" || name === "langx" || name === "transliteration") {
    return cleanWiki(pos[pos.length - 1] || named.text || "", strict)
  }
  if (name.startsWith("lang ")) return cleanWiki(pos[0] || "", strict)
  if (["nbsp", "spaces", "snd", "spaced ndash", "ndash"].includes(name)) return " "
  if (name === "sortname" || name === "sort name")
    return cleanWiki(named.display || pos.slice(0, 2).join(" "), strict)
  if (
    ["code", "mono", "tt", "var", "mvar", "b", "bold", "strong", "i", "em", "sc", "smallcaps",
      "abbr", "tooltip", "annotated link", "anl", "vanchor", "visible anchor", "flag", "flagcountry"].includes(name)
  )
    return cleanWiki(pos[0] || "", strict)
  if (
    ["rp", "r", "sfn", "sfnp", "sfnm", "efn", "refn", "ref", "citation needed", "cn", "notetag", "vague", "clarify"].includes(name) ||
    /^(?:cite |citation)/.test(name)
  )
    return ""
  if (strict) return "[[" + "unsupported template: " + name + "]]"
  return ""
}

function decodeEntities(text) {
  const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—" }
  return text.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (all, key) => {
    if (key[0] === "#") {
      const n = key[1].toLowerCase() === "x" ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10)
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all
    }
    return entities[key.toLowerCase()] ?? all
  })
}

function cleanWiki(value, strict = false) {
  let text = stripReferences(value)
  text = text.replace(/<br\s*\/?>|<\/(?:li|p|div)>|<li\b[^>]*>/gi, "\n")
  for (let i = 0; i < 30; i++) {
    const before = text
    text = text.replace(/\{\{([^{}]*)\}\}/g, (_, inner) => renderTemplate(inner, strict))
    if (text === before) break
  }
  for (let i = 0; i < 5; i++) {
    const before = text
    text = text.replace(/\[\[(?:File|Image|Datei|Fichier|Category|Kategorie):(?:[^\[\]]|\[\[[^\[\]]*\]\])*\]\]/gi, "")
    text = text.replace(/\[\[((?:(?!unsupported template:)[^\[\]])*)\]\]/g, (_, inner) => inner.split("|").pop())
    if (before === text) break
  }
  text = text
    .replace(/\[(?:https?:)?\/\/[^\s\]]+\s+([^\]]+)\]/g, "$1")
    .replace(/\[(?:https?:)?\/\/[^\s\]]+\]/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/'{2,}/g, "")
  return decodeEntities(text).replace(/\u00a0/g, " ")
}

function infoboxes(text) {
  const result = []
  for (const template of templates(text)) {
    const parts = splitTopLevel(template.inner)
    const name = parts[0].trim().toLowerCase().replace(/_/g, " ")
    if (!name.startsWith("infobox") && !name.startsWith("boîte")) continue
    const fields = {}
    for (const part of parts.slice(1)) {
      const eq = part.indexOf("=")
      if (eq < 0) continue
      const key = part.slice(0, eq).trim().toLowerCase().replace(/[_\s-]+/g, " ")
      fields[key] = part.slice(eq + 1).trim()
    }
    result.push({ name, fields })
  }
  return result
}

function getSection(text, fragment) {
  const normalize = s => cleanWiki(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
  const target = normalize(fragment)
  const headings = [...text.matchAll(/^(={2,6})\s*(.*?)\s*\1\s*$/gm)]
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]
    if (normalize(h[2]) !== target) continue
    let end = text.length
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j][1].length <= h[1].length) {
        end = headings[j].index
        break
      }
    }
    return text.slice(h.index, end)
  }
  return null
}

function splitOutsideParens(text) {
  const parts = []
  let depth = 0
  let current = ""
  for (const ch of text) {
    if (ch === "(") depth++
    if (ch === ")") depth = Math.max(0, depth - 1)
    if (!depth && /[,;\n•]/.test(ch)) {
      parts.push(current)
      current = ""
    } else current += ch
  }
  parts.push(current)
  return parts
}

function parseCreators(raw) {
  // Adjacent links on separate lines are already separated; only split adjacent links
  // when the first one describes a generic community.
  let source = stripReferences(raw).replace(/(\[\[(?:Open Source Community|[^\]|]+\s(?:community|contributors))(?:\|[^\]]*)?\]\])[ \t]+\[\[/gi, "$1\n[[")
  // Prefer an explicitly stated original creator over a current maintainer.
  const original = cleanWiki(source).trim().match(/\([^()]*?\boriginally(?:\s+by)?\s+([^()]+)\)$/i)
  if (original) return parseCreators(original[1])
  let cleaned = cleanWiki(source, true).trim()
  if (!cleaned) return { value: "" }
  if (/[{}\[\]<>|=]|https?:\/\//.test(cleaned) || /\{\|/.test(raw))
    return { value: "", dropped: cleaned, reason: "wiki markup or unsupported template" }

  // Remove annotations such as affiliations, dates, and manual-writing credits.
  const lines = cleaned.split("\n")
  const kept = []
  for (const line of lines) {
    if (/\((?:manual|documentation|translator|translation)\)/i.test(line)) {
      const pieces = splitOutsideParens(line)
      kept.push(pieces.filter(p => !/\((?:manual|documentation|translator|translation)\)/i.test(p)).join(","))
    } else kept.push(line.replace(/\s*\([^()]*\)/g, ""))
  }
  cleaned = kept.join("\n")
  cleaned = cleaned
    .replace(/\s*\*\s*/g, (match, offset, whole) => {
      // Asterisks are list markers only at the start of a line or between spaced names.
      if (offset === 0 || /\n\s*$/.test(whole.slice(0, offset)) || /^\s+\*\s+$/.test(match)) return "\n"
      return match
    })

  cleaned = cleaned.replace(/[®™]/g, "").replace(/\s+\/\s+/g, "\n")
  const inverted = cleaned.trim().match(/^(\p{Lu}\p{Ll}+),\s*(\p{Lu}\p{Ll}+)$/u)
  if (
    inverted &&
    /^(?:Alan|John|James|William|Robert|David|Michael|Richard|Thomas|Charles|Joseph|Christopher|Daniel|Paul|Mark|Peter|George)$/.test(inverted[2])
  )
    cleaned = inverted[2] + " " + inverted[1]

  const names = []
  for (let part of splitOutsideParens(cleaned)) {
    part = part
      .replace(/^\s*[*#:]+\s*/, "")
      .replace(/\s+/g, " ")
      .trim()
    for (let i = 0; i < 3; i++) {
      part = part.replace(/^(?:and\s+|&\s*)/i, "").replace(/^later\s+/i, "").trim()
    }
    part = part.replace(/[,;\s]+$/, "").trim()
    if (!part) continue
    if (/^(?:Inc|LLC|Ltd|Corp)\.?$/i.test(part) && names.length) {
      names[names.length - 1] += ", " + part
      continue
    }
    if (/^University of California$/i.test(names[names.length - 1] || "") &&
        /^(?:Berkeley|Los Angeles|San Diego|Irvine|Davis|Santa Barbara|Santa Cruz)$/.test(part)) {
      names[names.length - 1] += ", " + part
      continue
    }
    part = part
      .replace(/^(?:forked|created|developed|written|designed|originally developed) by\s+/i, "")
      .replace(/\s+from\s+CMUCL$/i, "")
      .replace(/\s*(?:and|&)\s*(?:other\s+)?(?:others|volunteers)$/i, "")
      .replace(/(?:^|[\s,]+)(?:and\s+)?et\.?\s*al\.?(?:\s.*)?$/i, "")
      .trim()
    if (
      !part ||
      /^(?:and|&|others|and others|et\.?\s*al\.?|\.\.\.|…)$/i.test(part) ||
      /^(?:(?:its|the|their|other|many|various|volunteer|community|open source|\d+)\s+)*(?:contributors|community members|volunteers)$/i.test(part) ||
      /^(?:at|on behalf of)\s+/i.test(part) ||
      /^(?:a division of|standardized by)\s+/i.test(part)
    )
      continue
    if (!/\b(?:[A-Z]|Inc|Co|Corp|Ltd|Jr|Sr)\.$/.test(part)) part = part.replace(/\.$/, "").trim()
    if (part && !names.some(n => n.toLowerCase() === part.toLowerCase())) names.push(part)
  }
  const value = names
    .map(n => n.replace(/\s+for RFC\s+\d+$/i, ""))
    .filter(n => !/^(?:United States|USA|Netherlands|Germany|France|United Kingdom|UK|Canada|Japan)$/i.test(n) || names.length === 1)
    .join(" and ")
  if (
    !value ||
    value.length > 600 ||
    names.length > 25 ||
    /[{}\[\]<>|=()]/.test(value) ||
    names.some(n => /^(?:unknown|many|various|multiple|n\/a|none|see below|community|others|independent group of people)$/i.test(n))
  ) {
    return { value: "", dropped: cleaned.replace(/\s+/g, " ").trim(), reason: "uninformative or malformed creator value" }
  }
  return { value }
}

function parseYear(raw) {
  const cleaned = cleanWiki(raw).trim()
  const month = "(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)"
  const match =
    cleaned.match(/^(\d{4})(?![\d]|s\b)/i) ||
    cleaned.match(new RegExp("^(?:" + month + "\\.?(?:\\s+\\d{1,2})?|\\d{1,2}\\s+" + month + "\\.?)[,\\s-]+(\\d{4})(?!\\d)", "i"))
  if (!match) return ""
  const year = Number(match[1])
  return year >= 1800 && year <= new Date().getFullYear() ? String(year) : ""
}

function normalizedName(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/\s*\([^)]*\)\s*$/, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}+#]+/gu, "")
}

function sameRedirectedConcept(entry, page) {
  const names = [entry.name, entry.id.replace(/-/g, " "), entry.link.title, entry.aka].filter(Boolean)
  const targets = [page.title, ...infoboxes(stripReferences(page.wikitext)).map(b => cleanWiki(b.fields.name || ""))].filter(Boolean)
  const words = value =>
    String(value)
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/\((?:programming language|computer language|software|file format|operating system)\)/g, "")
      .split(/[^\p{L}\p{N}+#.]+/u)
      .filter(Boolean)
  const simplified = value =>
    words(value)
      .filter(w => !["programming", "language", "computer", "software", "utility", "the", "apache"].includes(w))
      .join("")
  const acronym = value => {
    const ws = words(value).filter(w => !["and", "of", "the", "a", "an"].includes(w))
    return ws.length > 1 ? ws.map(w => w[0]).join("") : ""
  }
  for (const a of names) {
    for (const b of targets) {
      const x = simplified(a)
      const y = simplified(b)
      if (x && x === y) return true
      if ((acronym(a) && acronym(a) === y) || (acronym(b) && acronym(b) === x)) return true
      // Vendor-qualified titles, such as Microsoft Power BI and Power BI.
      const vendors = /^(?:microsoft|ibm|oracle|steinberg|sun)\s+/i
      if (simplified(a.replace(vendors, "")) === simplified(b.replace(vendors, ""))) return true
    }
  }
  return false
}

// Entries whose extracted values were removed by hand earlier.
const SKIP_ENTRIES = new Set(["basic09", "beanshell", "graphml", "visualworks", "whois-protocol"])

// Variant organization names -> canonical PLDB lab names.
const LAB_ALIASES = {
  "University of Illinois at Urbana-Champaign": "University of Illinois Urbana-Champaign",
  "University of Illinois, Urbana-Champaign": "University of Illinois Urbana-Champaign",
  "Bell labs": "Bell Labs",
  "AT&T Bell Labs": "Bell Labs",
  "GNU project": "GNU Project",
  "github": "GitHub",
  "Intel Corporation": "Intel",
  "The Khronos Group, Inc": "Khronos Group",
  "I.N.R.I.A": "Inria",
  "INRIA": "Inria",
  "Universita di Pisa": "Università di Pisa",
  "Universitci di Pisa": "Università di Pisa",
  "University of Pisa": "Università di Pisa",
  "Université de Montreal": "Université de Montréal",
  "ETH Zürich": "ETH Zurich",
  "Universitat Karlsruhe": "Universität Karlsruhe",
  "Technische Universität Munchen": "Technische Universität München",
  "The Python Software Foundation": "Python Software Foundation",
  "Heriot Watt University": "Heriot-Watt University",
  "European Computer-Industry Research Centre GmbH": "European Computer-Industry Research Centre",
  "École Polytechnique Fédérale de Lausanne": "École polytechnique fédérale de Lausanne",
  "Ecole Polytechnique Federale de Lausanne": "École polytechnique fédérale de Lausanne",
  "Universitat Polit`ecnica de Catalunya": "Universitat Politècnica de Catalunya",
  "The Pennsylvania State University": "Pennsylvania State University",
  "The National Radio Astronomy Observatory": "National Radio Astronomy Observatory",
  "Symbolics, Inc": "Symbolics, Inc.",
  "Prime Computer, Inc": "Prime Computer, Inc.",
  "Neo4j, Inc.": "Neo4j",
  "NEC Corporation": "NEC",
  "Institut de Recherche en Informatique et Systèmes Aléatoires": "Institut de recherche en informatique et systèmes aléatoires",
  "GIP Altair group": "GIP Altair Group",
  "GAMS Development Corp": "GAMS Development Corporation",
  "Electronic Associates Inc": "Electronic Associates",
  "Cycorp, Inc": "Cycorp",
  "SofTech, Inc.": "SofTech",
  "id Software LLC": "id Software",
  "Cambridge University": "University of Cambridge",
  "Oxford University": "University of Oxford",
  "Standford": "Stanford University",
  "UCLA": "University of California Los Angeles",
  "Oslo University": "University of Oslo",
  "Copenhagen University": "University of Copenhagen",
  "Universities of Edinburgh": "University of Edinburgh",
  "Chalmers University": "Chalmers University of Technology",
  "Karlsruher Institut of Technology": "Karlsruhe Institute of Technology",
  "Massachusettes Institute of Technology": "MIT",
  "Massachusetts Institute of Technology": "MIT",
  "Burroughs": "Burroughs Corporation",
  "Borland Software Corporation": "Borland",
  "Unisys Corporation": "Unisys",
  "Huawei Technologies": "Huawei",
  "Compaq Computer Corporation": "Compaq",
  "terra informatica": "Terra Informatica Software",
  "SRI Intternational": "SRI",
  "Oregon Graduate Institute of Science & Technology": "Oregon Graduate Institute",
  "National Institute of Health": "National Institutes of Health",
  "The National Research Council Canada": "National Research Council of Canada",
  "Institute for Defense Analysis": "Institute for Defense Analyses",
  "Courant Institute": "Courant Institute of Mathematical Sciences",
  "Twente University of Technology": "University of Twente",
  "University of Milano": "Università di Milano",
  "University of Milan": "Università di Milano",
  "University of Gothenburg": "University of Göteborg",
  "Universiteit Utrecht": "Utrecht University",
  "Universiteit van Amsterdam": "University of Amsterdam",
  "Universität Wien": "University of Vienna",
  "Warsaw University": "University of Warsaw",
  "Aix-Marseille University": "Aix-Marseille Université",
  "Technical Universities of Berlin": "Technical University of Berlin",
  "RWTH Aachen University of Technology": "RWTH Aachen University",
  "Aachen University of Technology": "RWTH Aachen University",
  "Department of Computer Science, University of Toronto": "University of Toronto",
  "Department of Computer Science, University of Oxford": "University of Oxford",
  "Computer science Department, Utrecht University": "Utrecht University",
  "University of British Columbia - Vancouver": "University of British Columbia",
  "University of Arizona Tucson": "University of Arizona",
  "Massachusetts Computer Assoicates": "Massachusetts Computer Associates",
  "Lockheed Artificial Intelligence Cente": "Lockheed Artificial Intelligence Center",
  "Université Savoie Mont BlancAnnecy": "Université Savoie Mont Blanc",
  "University of Oldenbury": "University of Oldenburg",
  "University of Renne": "University of Rennes",
  "University of Saarbrucken": "Universität Saarbrücken",
  "MIT and  The MITRE Corporation": "MIT && The MITRE Corporation",
  "Apple Inc.": "Apple",
  "Apple Computer": "Apple",
  "Apple Computer, Inc.": "Apple",
  "Microsoft Corporation": "Microsoft",
  "Google LLC": "Google",
  "Google Inc.": "Google",
  "Digital Equipment Corporation": "DEC",
  "Digital Equipment": "DEC",
  "Oracle Corporation": "Oracle",
  "Facebook, Inc.": "Facebook",
  "Meta Platforms": "Facebook",
  "Meta Platforms, Inc.": "Facebook",
  "Meta": "Facebook",
  "Amazon.com": "Amazon",
  "Amazon.com, Inc.": "Amazon",
  "World Wide Web Consortium": "W3C",
  "The Apache Software Foundation": "Apache Software Foundation",
  "Carnegie Mellon University": "Carnegie Mellon",
  "CMU": "Carnegie Mellon",
  "University of California, Berkeley": "University of California Berkeley",
  "UC Berkeley": "University of California Berkeley",
  "University of California, San Diego": "University of California San Diego",
  "University of California, Los Angeles": "University of California Los Angeles",
  "SAP SE": "SAP",
  "SAP/Appeon": "SAP",
  "AMD": "Advanced Micro Devices",
  "Mozilla Foundation": "Mozilla",
  "Mozilla Corporation": "Mozilla",
  "IETF": "Internet Engineering Task Force",
  "ISI": "Information Sciences Institute",
  "GE": "General Electric",
  "SCP": "Seattle Computer Products",
  "NCR": "NCR Corporation",
  "CCITT": "ITU Telecommunication Standardization Sector",
  "OpenGL ARB": "OpenGL Architecture Review Board",
  "Tandem Computers": "Tandem Computers Inc",
  "Altera/Intel": "Altera",
  "KDE": "KDE e.V.",
  "Harlequin": "Harlequin Ltd.",
  "Altran": "Altran Technologies",
  "AdaCore": "Ada Core Technologies",
  "Audio-Video Transport Working Group of the IETF": "Audio-Video Transport Working Group of the Internet Engineering Task Force",
  "Red Hat, Inc.": "Red Hat",
  "IBM Corporation": "IBM",
  "International Business Machines": "IBM",
  "International Business Machines Corporation": "IBM",
  "Sun Microsystems, Inc.": "Sun Microsystems",
  "Hewlett-Packard Company": "Hewlett-Packard",
  "HP": "Hewlett-Packard",
  "AT&T Bell Laboratories": "Bell Labs",
  "Bell Laboratories": "Bell Labs",
  "Casio": "Casio Computer Co., Ltd",
  "Steinberg": "Steinberg Media Technologies GmbH",
  "KUKA": "KUKA Robotics Corporation",
  "Matrix TSL": "Matrix Technology Solutions Ltd",
  "Modelica Association Project": "Modelica Association",
  "RemObjects": "RemObjects Software",
  "LexisNexis Risk Solutions": "LexisNexis Risk Solutions Group",
  "Imperial College London": "Imperial College",
  "NASA Johnson Space Center": "NASA",
  "Sequence Ontology Project": "Sequence Ontology",
  "Informatics, Inc.": "Informatics General Corporation",
  "Mathsoft": "Mathsoft",
  "SWAT group at the CWI": "Centrum Wiskunde & Informatica",
  "Jordan Russell’s Software": "Jordan Russell's Software"
}

const KNOWN_ORGANIZATIONS = new Set([
  ".NET Foundation",
  "1000 Genomes Project",
  "ABB Group",
  "AIM",
  "AMD",
  "AMQP working group",
  "ARC International PLC",
  "ARINC",
  "AT&T Labs",
  "Academy Software Foundation",
  "Acadia University",
  "Actian Corporation",
  "AdaCore",
  "Altair",
  "Altera/Intel",
  "Altran",
  "Amazon.com",
  "Anthropic",
  "Apache Software Foundation",
  "Apple",
  "Apple Computer",
  "Apple Inc.",
  "Artelnics",
  "Atari, Inc.",
  "Ateji",
  "Audio-Video Transport Working Group of the IETF",
  "Autodesk",
  "BBN",
  "Bell Labs",
  "Bendix Corporation",
  "Blackmagic Design",
  "Bluespec Inc.",
  "Boost.org",
  "Borland",
  "Brilor Software",
  "Burroughs Corporation",
  "CCITT",
  "Cadence Design Systems",
  "Caldera",
  "Carnegie Mellon University",
  "Casio",
  "CollabNet",
  "Compaq",
  "CompuServe",
  "Computational Algebra Group",
  "Computer Associates",
  "Computer Sciences Corporation",
  "Computer Systems Laboratory",
  "Cornell University",
  "Cortex",
  "Cycling '74",
  "DARPA",
  "DEC",
  "DEMOS Co-operative",
  "Dassault Systèmes",
  "Data Access Worldwide",
  "Data General",
  "Dataindustrier AB",
  "Design Science",
  "Digital Display Working Group",
  "Digital Equipment Corporation",
  "Digital Research",
  "Digitalk",
  "Dream Design Entertainment Software",
  "Eclipse Foundation",
  "Edgewall Software",
  "Ekky Software",
  "Eytam Computer Science",
  "Facebook",
  "Facebook, Inc.",
  "Fantaisie Software",
  "Fastmail",
  "Forefront Corporation",
  "Free Pascal teams",
  "Free software community",
  "GAMS Development Corporation",
  "GE",
  "GNU Project",
  "GeneXus",
  "GitHub",
  "Google",
  "Google LLC",
  "Great Plains Software",
  "HDMI Forum",
  "HPCC Systems",
  "Harlequin",
  "Harlequin Ltd.",
  "Hewlett-Packard",
  "Honeywell",
  "Hudson Soft",
  "IBM",
  "IEEE",
  "IETF",
  "INRIA",
  "ISI",
  "ISO",
  "ISO/IEC JTC 1",
  "Imagination Technologies",
  "Imperial College London",
  "InChI Trust",
  "Infocom",
  "Informatics, Inc.",
  "Innerfuse",
  "Inria",
  "Inside Automation",
  "Intel",
  "Intermetrics",
  "International Computers Limited",
  "International Union of Crystallography",
  "Itseez",
  "JMP Statistical Discovery LLC",
  "Jordan Russell’s Software",
  "KDE",
  "KUKA",
  "Keyhole, Inc.",
  "Keysight Technologies",
  "Khronos Group",
  "Kitware Inc",
  "Kurchatov Institute of Atomic Energy",
  "Lazarus",
  "LexisNexis Risk Solutions",
  "LispWorks Ltd.",
  "LiveCode, Ltd",
  "Los Alamos National Laboratory",
  "Lucid Software Inc.",
  "MIPS Technologies",
  "MIT",
  "MIT Laboratory for Computer Science",
  "MLstate",
  "Macromedia",
  "Macsyma group at Project MAC",
  "Manx Software Systems",
  "MariaDB Foundation",
  "MariaDB plc",
  "Massachusetts Institute of Technology",
  "MathWorks",
  "Mathsoft",
  "Matita team",
  "Matrix TSL",
  "McGill University",
  "Meta Platforms",
  "MetaComCo",
  "Microsoft",
  "Microsoft Corporation",
  "Microsoft Research",
  "Miva Merchant",
  "Modelica Association Project",
  "Moving Picture Experts Group",
  "Mozilla",
  "Mozilla Corporation",
  "Mozilla Foundation",
  "NASA",
  "NASA Johnson Space Center",
  "NCR",
  "NSB Corporation",
  "NVIDIA",
  "Nantucket Corporation",
  "National Instruments",
  "National Security Agency",
  "Netscape",
  "Network Time Foundation",
  "Nintendo",
  "NixOS Foundation",
  "NixOS contributors",
  "Norsk Data",
  "Novell",
  "OBEO",
  "OGNL Technology",
  "Oberon microsystems",
  "Omnis Software",
  "Open Design Alliance",
  "Open Networking Foundation",
  "Open Source Community",
  "OpenGL ARB",
  "OpenXLA",
  "Optimized Systems Software",
  "Oracle",
  "Oracle Corporation",
  "Oxford University Computing Laboratory",
  "PDC A/S",
  "PKWARE, Inc.",
  "PTC",
  "Panic",
  "Perforce",
  "Pharo community",
  "Phase One Systems",
  "Powerset",
  "Precisely",
  "Precision Visuals",
  "Progress Software Corporation",
  "Protein Data Bank",
  "QB64Team",
  "Qt Project",
  "Qualcomm",
  "RUNIT",
  "Rational Software",
  "Red Hat",
  "RemObjects",
  "RemObjects Software",
  "Remington Rand",
  "Research Kitchen",
  "SAP SE",
  "SAP/Appeon",
  "SC 32",
  "SCP",
  "SCandAL project",
  "SHARE Language Development Committee",
  "SWAT group at the CWI",
  "Saarland University",
  "Sandia National Laboratories",
  "Sanger Centre",
  "Sangoma Technologies Corporation",
  "Semmle",
  "Sequence Ontology Project",
  "Shape Data Ltd",
  "Shape Expressions W3C Community Group",
  "Sharp Corporation",
  "Siemens Digital Industries Software",
  "Silicon Graphics",
  "Sinclair Research",
  "SmartBear Software",
  "Smartsheet Inc.",
  "SofTech",
  "Software Technology Research Group of Radboud University Nijmegen",
  "Stan Development Team",
  "Steinberg",
  "Sun Microsystems",
  "Synopsys",
  "System Development Corporation",
  "Systems Management Associates",
  "THEOS Software Corporation",
  "TIBCO Software Inc.",
  "TRW",
  "Tandem Computers",
  "Texas Instruments",
  "The Apache Software Foundation",
  "The Debian Project",
  "The Easy Programming Language Company",
  "The Fortran Company",
  "The FreeBSD Project",
  "The LyX Team",
  "The Mathworks Inc.",
  "The Matrix.org Foundation CIC",
  "The XGBoost Contributors",
  "TinyOS community",
  "Tynker",
  "UNICOM Systems",
  "UPC Consortium",
  "Unity Technologies",
  "University of California, Berkeley",
  "University of California, San Diego",
  "University of Ottawa",
  "University of Sydney",
  "University of Utah",
  "University of Washington",
  "Unix System Laboratories",
  "VESA",
  "Visual Solutions",
  "W3C",
  "WG 3",
  "WHATWG",
  "Waterloo Maple",
  "WaveMetrics",
  "Wellcome Trust Sanger Institute",
  "Willow Garage",
  "Wolfram Research",
  "World Wide Web Consortium",
  "Xamarin",
  "Xanalys Ltd.",
  "Xojo, Inc.",
  "Yahoo Research",
  "Zope Corporation",
  "Zuse Institute Berlin",
  "da Vinci Systems",
  "elego Software Solutions GmbH",
  "iCanProgram Inc.",
  "the Mono community",
  "vvvv group",
  "Royal Signals and Radar Establishment"
])

// People who also appear as a lab value in PLDB.
const PERSON_LABS = new Set(["Alexandre Plateau", "Edward de Jong", "Zaven Muradyan", "Tom Mulgrew", "Adam Blažek", "Martin Capodici", "Gordon Eubanks"])

function labKey(value) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[.,\x60]/g, "")
    .replace(/\b(inc|incorporated|corporation|corp|llc|ltd|limited|gmbh|plc|co|company|the)\b/g, " ")
    .replace(/[^\p{L}\p{N}&+]+/gu, " ")
    .trim()
}

const LAB_ALIAS_KEYS = new Map(Object.entries(LAB_ALIASES).map(([k, v]) => [labKey(k), v]))
const KNOWN_ORG_KEYS = new Set([...KNOWN_ORGANIZATIONS].map(labKey))
const ORG_WORDS = /\b(?:inc|incorporated|corporation|corp|llc|ltd|limited|gmbh|plc|foundation|university|universit[éyäa]|université|universität|università|universiteit|college|institute|institut|institution|labs?|laborator(?:y|ies)|project|team|teams|group|community|consortium|committee|association|society|organization|organisation|company|systems|software|technologies|technology|solutions|agency|ministry|department|academy|council|research|school|centre|center|centrum|working group|contributors|factory|studio|studios|enterprises|consulting|microsystems|electronics|instruments|computers|networks|forum|trust|bank|university college|association|alliance|initiative|cooperative|co-operative)\b/i

function loadKnownLabs(folder) {
  const counts = new Map()
  for (const file of fs.readdirSync(folder)) {
    if (!file.endsWith(".scroll")) continue
    const lab = getField(fs.readFileSync(path.join(folder, file), "utf8"), "lab")
    if (!lab) continue
    for (const raw of lab.split(" && ")) {
      const name = raw.trim()
      if (!name || /^(?:https?:\/\/|www\.|\/r\/)/i.test(name) || name.includes("@")) continue
      counts.set(name, (counts.get(name) || 0) + 1)
    }
  }
  return buildLabIndex(counts)
}

function buildLabIndex(counts) {
  const index = new Map()
  for (const [name, count] of [...counts].sort((a, b) => b[1] - a[1])) {
    if (PERSON_LABS.has(name)) continue
    const key = labKey(name)
    if (key && !index.has(key)) index.set(key, name)
  }
  return index
}

function canonicalLab(name, labs = new Map()) {
  const n = String(name || "").trim()
  if (Object.prototype.hasOwnProperty.call(LAB_ALIASES, n)) return LAB_ALIASES[n]
  const key = labKey(n)
  if (LAB_ALIAS_KEYS.has(key)) return LAB_ALIAS_KEYS.get(key)
  if (labs.has(key)) return labs.get(key)
  // Use a clean brand name for a previously unseen company, as PLDB does for Apple.
  const stripped = n.replace(/,?\s+(?:Inc\.?|LLC|Ltd\.?|Limited|Corporation|Corp\.?|GmbH|plc)$/i, "").trim()
  return stripped || n
}

function isGenericContributors(name) {
  const n = name.toLowerCase().trim()
  return /^(?:(?:its|the|their|other|many|various|volunteer|community|open[ -]source|free software|\d+)\s+)*(?:contributors|community members|volunteers|others|people)$/i.test(n) ||
    /^(?:open[ -]source community|free software community|community)$/i.test(n) ||
    /^\d+\s+(?:other\s+)?contributors$/i.test(n)
}

function organizationLinkTargets(raw) {
  const targets = new Map()
  for (const m of stripReferences(raw).matchAll(/\[\[([^\[\]]+)\]\]/g)) {
    const parts = m[1].split("|")
    const target = parts[0].trim()
    const display = parts[parts.length - 1].trim()
    targets.set(display.toLowerCase(), target)
  }
  return targets
}

const ORG_ARTICLES = new Set([
  "microsoft", "apple inc.", "google", "alphabet inc.", "ibm", "sun microsystems", "oracle corporation",
  "meta platforms", "facebook", "amazon (company)", "bell labs", "xerox parc", "hewlett-packard", "dec",
  "digital equipment corporation", "adobe inc.", "autodesk", "intel", "mozilla", "nvidia"
])

function isOrganization(name, labs = new Map(), links = new Map()) {
  if (PERSON_LABS.has(name)) return false
  const key = labKey(name)
  if (Object.prototype.hasOwnProperty.call(LAB_ALIASES, name) || LAB_ALIAS_KEYS.has(key)) return true
  if (KNOWN_ORGANIZATIONS.has(name) || KNOWN_ORG_KEYS.has(key)) return true
  if (labs.has(key)) return true
  if (ORG_WORDS.test(name) || /\.(?:org|com|net|io)\b/i.test(name)) return true
  const target = links.get(name.toLowerCase())
  if (target) {
    const t = target.toLowerCase()
    if (ORG_ARTICLES.has(t)) return true
    if (/\([^()]*\b(?:company|corporation|organization|organisation|consortium|foundation|software company|software|business|institute|university|website|service|search engine|ide)\b[^()]*\)/i.test(target)) return true
    if (target !== name) {
      const tk = labKey(target.replace(/\s*\([^)]*\)$/, ""))
      if (LAB_ALIAS_KEYS.has(tk) || KNOWN_ORG_KEYS.has(tk) || (labs.has(tk) && ORG_WORDS.test(target)) || ORG_WORDS.test(target.replace(/\s*\([^)]*\)$/, ""))) return true
    }
  }
  // All-caps acronyms and single-word brands are not personal full names.
  if (/^[A-Z][A-Z0-9&/.-]{1,}$/.test(name)) return true
  return false
}

function classifyNames(parsed, raw, labs = new Map()) {
  const people = []
  const orgs = []
  const discarded = []
  if (!parsed.value) return { people, orgs, discarded }
  const links = organizationLinkTargets(raw)
  const bits = parsed.value.split(" and ")
  const names = []
  // Keep organization names that themselves contain "and".
  for (let i = 0; i < bits.length; i++) {
    let joined = false
    for (let j = bits.length; j > i + 1; j--) {
      const candidate = bits.slice(i, j).join(" and ")
      const k = labKey(candidate)
      if (KNOWN_ORG_KEYS.has(k) || LAB_ALIAS_KEYS.has(k) || (labs.has(k) && ORG_WORDS.test(candidate))) {
        names.push(candidate)
        i = j - 1
        joined = true
        break
      }
    }
    if (!joined) names.push(bits[i])
  }
  const add = (list, value) => {
    if (value && !list.some(v => v.toLowerCase() === value.toLowerCase())) list.push(value)
  }
  for (let i = 0; i < names.length; i++) {
    const joined = names[i]
    if (!joined.includes(" & ")) continue
    const k = labKey(joined)
    if (KNOWN_ORG_KEYS.has(k) || LAB_ALIAS_KEYS.has(k) || labs.has(k)) continue
    const parts = joined.split(" & ").map(p => p.trim()).filter(Boolean)
    if (parts.some(p => isOrganization(p, labs, links))) names.splice(i, 1, ...parts)
  }
  for (let name of names) {
    name = name.trim()
    if (/^(?:(?:the|its|their)\s+)?(?:core|development|developer|dev|original)?\s*(?:team|contributors|developers|maintainers)$/i.test(name)) {
      discarded.push(name)
      continue
    }
    if (!name) continue
    if (isGenericContributors(name) || /^(?:original|various|several|numerous)\b/i.test(name)) {
      discarded.push(name)
      continue
    }
    const affiliation = name.match(/^(.+?)\s+(?:at|of)\s+(.+)$/i)
    if (affiliation && !KNOWN_ORG_KEYS.has(labKey(name)) && !LAB_ALIAS_KEYS.has(labKey(name)) && !labs.has(labKey(name)) && isOrganization(affiliation[2], labs, links)) {
      add(orgs, canonicalLab(affiliation[2], labs))
      name = affiliation[1].trim()
    }
    if (isOrganization(name, labs, links)) {
      add(orgs, canonicalLab(name, labs))
      continue
    }
    if (/^standardized by\s+/i.test(name)) name = name.replace(/^standardized by\s+/i, "")
    // A single unknown word or a mixed-case brand is not reliably a person's name.
    const words = name.split(/\s+/)
    if (!/\p{L}/u.test(name) || /\d|[\/@&=<>{}]/.test(name.replace(/\b[A-Z]\d?\b/g, ""))) {
      discarded.push(name)
      continue
    }
    if (words.length === 1) {
      // Preserve surname-only credits when Wikipedia links them to a person's article.
      const target = links.get(name.toLowerCase())
      const cleanedTarget = target ? target.replace(/\s*\([^)]*\)$/, "") : ""
      if (cleanedTarget && cleanedTarget.includes(" ") && cleanedTarget.toLowerCase().includes(name.toLowerCase().split(" ").pop()) &&
          !isOrganization(cleanedTarget, labs, links)) {
        add(people, name)
      } else discarded.push(name)
      continue
    }
    // Lowercase-initial names such as "van Wijngaarden" occur only with particles.
    if (/^\p{Ll}/u.test(name) || /^(?:the|a|an)\s/i.test(name)) {
      if (ORG_WORDS.test(name)) add(orgs, canonicalLab(name, labs))
      else discarded.push(name)
      continue
    }
    add(people, name)
  }
  return { people, orgs, discarded }
}

function extract(entry, page) {
  const result = { values: {}, dropped: [] }
  if (!page || page.missing || !page.wikitext) return { ...result, skipped: "page is missing" }
  if (page.disambiguation) return { ...result, skipped: "disambiguation page" }
  let text = stripReferences(page.wikitext)
  const fragment = entry.link.fragment || page.redirectFragment
  if (fragment) {
    const section = getSection(text, fragment)
    if (section === null) return { ...result, skipped: "linked section not found: " + fragment }
    text = section
  }
  let boxes = infoboxes(text)
  const unrelated = /^(?:infobox (?:company|person|scientist|organization|organisation|film|video game|university|country|politician|writer|artist|engineer|biography|computer scientist|military|settlement|personal computer|software license|copyright))/
  if (boxes.length && unrelated.test(boxes[0].name))
    return { ...result, skipped: "linked page is not about this concept (" + boxes[0].name + ")" }

  // A redirect to a broader article should not transfer the broader concept's creators.
  if (page.redirected && !fragment && page.title) {
    const candidates = [entry.id, entry.name, entry.aka, entry.link.title].filter(Boolean).map(normalizedName)
    const target = normalizedName(page.title)
    const infoboxNames = boxes.map(b => normalizedName(cleanWiki(b.fields.name || ""))).filter(Boolean)
    const same = [target, ...infoboxNames].some(t => t && candidates.includes(t))
    if (!same) {
      result.redirectWarning = entry.link.title + " redirects to " + page.title
    }
  }

  // Prefer programming-language infoboxes when an article has more than one.
  boxes = [
    ...boxes.filter(b => /programming language|programmiersprache/.test(b.name)),
    ...boxes.filter(b => !/programming language|programmiersprache/.test(b.name))
  ].filter(b => !unrelated.test(b.name))

  if (!entry.creators || !entry.lab) {
    const priority = [
      ["designer", "designers", "designed by"],
      ["creator", "creators", "created by", "inventor", "inventors", "créateur", "créateurs"],
      ["original author", "original authors", "author", "authors"]
    ]
    const developers = ["developer", "developers", "developed by", "entwickler", "développeur", "développeurs"]
    const labs = entry.knownLabs || new Map()
    const seen = new Set()

    const scan = (keys, isDeveloper) => {
      for (const box of boxes) {
        for (const key of keys) {
          const raw = box.fields[key]
          if (!raw || !cleanWiki(raw).trim() && !/\{\{/.test(raw)) continue
          const parsed = parseCreators(raw)
          if (parsed.dropped) {
            result.dropped.push({ field: isDeveloper ? "lab" : "creators", value: parsed.dropped, reason: parsed.reason, source: key })
            continue
          }
          if (!parsed.value) continue
          const classified = classifyNames(parsed, raw, labs)
          for (const value of classified.discarded) {
            if (!seen.has(key + "|" + value)) {
              seen.add(key + "|" + value)
              result.dropped.push({ field: isDeveloper ? "lab" : "creators", value, reason: "not recognized as a person's name", source: key })
            }
          }
          if (!isDeveloper && !entry.creators && !result.values.creators && classified.people.length) {
            result.values.creators = { value: classified.people.join(" and "), source: "infobox " + key }
          }
          if (!entry.lab && !result.values.lab && classified.orgs.length) {
            result.values.lab = {
              value: [...new Set(classified.orgs.flatMap(o => o.split(" && ")))].join(" && "),
              source: "infobox " + key
            }
          }
        }
      }
    }
    // People come only from designer, creator and author fields.
    for (const keys of priority) {
      if ((entry.creators || result.values.creators) && (entry.lab || result.values.lab)) break
      scan(keys, false)
    }
    // Developer fields can supply an organization for lab, never a creator.
    if (!entry.lab && !result.values.lab) scan(developers, true)
  }

  if (!entry.appeared) {
    const keys = [
      "year", "year started", "first appeared", "appeared", "first released", "released",
      "release date", "initial release", "introduced", "introduction date",
      "erscheinungsjahr", "date de première version"
    ]
    outerYear: for (const key of keys) {
      for (const box of boxes) {
        const raw = box.fields[key]
        if (!raw) continue
        const year = parseYear(raw)
        if (year) {
          const firstCommit = Number(entry.firstCommit)
          // A repository can predate a public release, so only reject clearly later years.
          if (firstCommit && Number(year) > firstCommit + 2) {
            result.dropped.push({
              field: "appeared", value: year, source: key,
              reason: "later than the repository's first commit (" + firstCommit + ")"
            })
            continue
          }
          result.values.appeared = { value: year, source: "infobox " + key }
          break outerYear
        }
      }
    }
  }
  return result
}

function addFields(text, values) {
  const newline = text.includes("\r\n") ? "\r\n" : "\n"
  const lines = text.split(newline)
  const indexOf = key => lines.findIndex(line => line === key || line.startsWith(key + " "))
  for (const key of ["appeared", "creators", "lab"]) {
    if (!values[key] || getField(lines.join(newline), key)) continue
    if (key === "lab" && indexOf("lab") >= 0) continue
    const line = key + " " + values[key].value
    const existing = indexOf(key)
    if (existing >= 0) {
      lines[existing] = line
      continue
    }
    let anchor = key === "creators" || key === "lab" ? indexOf("appeared") : -1
    if (anchor < 0) anchor = indexOf("name")
    if (anchor < 0) anchor = indexOf("id")
    if (anchor < 0) throw new Error("Cannot find a place to insert " + key)
    while (anchor + 1 < lines.length && /^\s+\S/.test(lines[anchor + 1])) anchor++
    lines.splice(anchor + 1, 0, line)
  }
  return lines.join(newline)
}

async function api(host, params) {
  let lastError
  for (let attempt = 0; attempt < 5; attempt++) {
    let delay = 1000 * 2 ** attempt
    try {
      const body = new URLSearchParams({
        action: "query", format: "json", formatversion: "2", maxlag: "5", ...params
      })
      const response = await fetch("https://" + host + "/w/api.php", {
        method: "POST",
        body,
        headers: {
          "User-Agent": "PLDB/1.0 (https://pldb.io; programming language database)",
          "Content-Type": "application/x-www-form-urlencoded"
        },
        signal: AbortSignal.timeout(60000)
      })
      if (!response.ok) {
        const error = new Error("Wikipedia returned HTTP " + response.status)
        if (response.status !== 429 && response.status < 500) throw Object.assign(error, { fatal: true })
        const retry = Number(response.headers.get("retry-after"))
        if (retry > 0) delay = Math.min(retry * 1000, 60000)
        throw error
      }
      const data = await response.json()
      if (data.error) {
        const error = new Error(data.error.code + ": " + data.error.info)
        if (!["maxlag", "ratelimited"].includes(data.error.code)) error.fatal = true
        throw error
      }
      await sleep(400)
      return data
    } catch (error) {
      lastError = error
      if (error.fatal || attempt === 4) break
      await sleep(delay)
    }
  }
  throw lastError
}

async function fetchBatch(host, links) {
  const mapping = new Map()
  const fragments = new Map()
  const pages = []
  let continuation = {}
  do {
    const data = await api(host, {
      titles: links.map(l => l.title).join("|"),
      redirects: "1",
      prop: "revisions|pageprops",
      rvprop: "content|ids",
      rvslots: "main",
      ppprop: "disambiguation",
      ...continuation
    })
    for (const item of [...(data.query?.normalized || []), ...(data.query?.converted || [])])
      mapping.set(item.from, { to: item.to, redirect: false })
    for (const item of data.query?.redirects || []) {
      mapping.set(item.from, { to: item.to, redirect: true })
      if (item.tofragment) fragments.set(item.from, item.tofragment)
    }
    pages.push(...(data.query?.pages || []))
    continuation = data.continue || null
  } while (continuation)

  return links.map(link => {
    let title = link.title
    let redirected = false
    let redirectFragment = ""
    const seen = new Set()
    while (mapping.has(title) && !seen.has(title)) {
      seen.add(title)
      const next = mapping.get(title)
      redirected ||= next.redirect
      redirectFragment = fragments.get(title) || redirectFragment
      title = next.to
    }
    const matches = pages.filter(p => p.title === title)
    const page = matches.find(p => p.revisions) || matches[0]
    if (!page) throw new Error("Wikipedia response did not include " + link.title)
    return {
      host,
      requested: link.title,
      title: page.title,
      redirected,
      redirectFragment,
      missing: !!(page.missing || page.invalid),
      disambiguation: matches.some(p => p.pageprops && Object.hasOwn(p.pageprops, "disambiguation")),
      wikitext: page.revisions?.[0]?.slots?.main?.content || "",
      date: Date.now()
    }
  })
}

function existingLab(text) {
  const value = getField(text, "lab")
  if (value) return value
  return text.split(/\r?\n/).some(line => /^lab(?:\s|$)/.test(line)) ? "existing" : ""
}

function readEntry(folder, id) {
  const filePath = path.join(folder, id + ".scroll")
  const text = fs.readFileSync(filePath, "utf8")
  const wikipedia = getField(text, "wikipedia")
  const firstCommit = text.match(/^\s*firstCommit\s+(\d{4})/m)
  return {
    id,
    filePath,
    text,
    wikipedia,
    link: wikipedia ? parseLink(wikipedia) : null,
    name: getField(text, "name"),
    aka: getField(text, "aka"),
    creators: getField(text, "creators"),
    lab: existingLab(text),
    appeared: getField(text, "appeared"),
    firstCommit: firstCommit ? firstCommit[1] : ""
  }
}

async function crawlWikipedia(options = {}) {
  const base = options.baseFolder || path.join(__dirname, "..")
  const folder = options.conceptsFolder || path.join(base, "concepts")
  const cacheDir = path.join(base, "ignore", "wikipedia")
  const dryRun = options.dryRun ?? process.env.WIKIPEDIA_DRY_RUN === "1"
  const refresh = options.refresh ?? process.env.WIKIPEDIA_REFRESH === "1"
  const id = options.id
  let ids
  if (id && id !== "all") {
    if (path.basename(id) !== id || !fs.existsSync(path.join(folder, id + ".scroll")))
      throw new Error("Unknown concept id: " + id)
    ids = [id]
  } else {
    ids = fs.readdirSync(folder).filter(f => f.endsWith(".scroll")).sort().map(f => f.slice(0, -7))
  }
  const excluded = ids.filter(i => SKIP_ENTRIES.has(i))
  if (id && id !== "all" && excluded.length) {
    console.log("Wikipedia: skipping " + id + " (excluded entry)")
    return { linked: 0, fetched: 0, cached: 0, failed: 0, updated: 0, dryRun, changes: [], dropped: [], skipped: [{ id, reason: "excluded entry" }], errors: [] }
  }
  const entries = ids.filter(i => !SKIP_ENTRIES.has(i)).map(i => readEntry(folder, i)).filter(e => e.wikipedia)
  if (id && id !== "all" && !entries.length) throw new Error("Concept has no wikipedia link: " + id)
  fs.mkdirSync(cacheDir, { recursive: true })
  const cachePath = key => path.join(cacheDir, crypto.createHash("sha1").update(key).digest("hex") + ".json")
  const knownLabs = loadKnownLabs(folder)
  const report = { linked: entries.length, fetched: 0, cached: 0, failed: 0, updated: 0, dryRun, changes: [], dropped: [], skipped: [], errors: [] }
  const pending = new Map()
  const pages = new Map()

  for (const entry of entries) {
    if (entry.creators && entry.appeared && entry.lab) continue
    if (!entry.link) {
      report.skipped.push({ id: entry.id, reason: "not a Wikipedia link: " + entry.wikipedia })
      continue
    }
    const { key } = entry.link
    if (pages.has(key) || pending.has(key)) continue
    let cached = null
    try {
      cached = JSON.parse(fs.readFileSync(cachePath(key), "utf8"))
    } catch {}
    if (!refresh && cached && Date.now() - cached.date < CACHE_DAYS * 24 * 60 * 60 * 1000) {
      pages.set(key, cached)
      report.cached++
    } else pending.set(key, entry.link)
  }

  const byHost = new Map()
  for (const link of pending.values()) {
    if (!byHost.has(link.host)) byHost.set(link.host, [])
    byHost.get(link.host).push(link)
  }
  // Requests are sequential to keep the load on Wikipedia low.
  for (const [host, links] of byHost) {
    for (let i = 0; i < links.length; i += BATCH_SIZE) {
      const batch = links.slice(i, i + BATCH_SIZE)
      try {
        const results = await fetchBatch(host, batch)
        results.forEach((page, j) => {
          const key = batch[j].key
          pages.set(key, page)
          const dest = cachePath(key)
          fs.writeFileSync(dest + ".tmp", JSON.stringify(page, null, 2))
          fs.renameSync(dest + ".tmp", dest)
          report.fetched++
        })
        console.log("Wikipedia: fetched " + report.fetched + " of " + pending.size + " pages")
      } catch (error) {
        report.failed += batch.length
        report.errors.push({ host, titles: batch.map(l => l.title), error: error.message })
        console.error("Failed to fetch Wikipedia batch from " + host + ": " + error.message)
      }
    }
  }

  for (const original of entries) {
    if (original.creators && original.appeared && original.lab) continue
    if (!original.link) continue
    const page = pages.get(original.link.key)
    if (!page) continue
    // Re-read immediately before editing to preserve any intervening changes.
    const entry = readEntry(folder, original.id)
    entry.knownLabs = knownLabs
    if (!entry.link || entry.link.key !== original.link.key || entry.wikipedia !== original.wikipedia) {
      report.skipped.push({ id: entry.id, reason: "Wikipedia link changed during crawl" })
      continue
    }
    const result = extract(entry, page)
    if (result.skipped) report.skipped.push({ id: entry.id, reason: result.skipped })
    for (const dropped of result.dropped) report.dropped.push({ id: entry.id, ...dropped })

    if (result.redirectWarning && Object.keys(result.values).length) {
      if (!sameRedirectedConcept(entry, page)) {
        for (const [field, item] of Object.entries(result.values)) {
          report.dropped.push({ id: entry.id, field, ...item, reason: result.redirectWarning })
        }
        result.values = {}
      }
    }

    if (!Object.keys(result.values).length) continue
    const updated = addFields(entry.text, result.values)
    if (updated === entry.text) continue
    if (!dryRun) fs.writeFileSync(entry.filePath, updated)
    report.updated++
    for (const [field, item] of Object.entries(result.values)) {
      report.changes.push({ id: entry.id, field, value: item.value, source: item.source, wikipedia: entry.wikipedia, title: page.title })
      console.log((dryRun ? "[dry run] " : "") + entry.id + ": " + field + " " + item.value)
    }
  }

  fs.writeFileSync(path.join(cacheDir, "last-run-report.json"), JSON.stringify(report, null, 2))
  console.log(
    "Wikipedia: " + report.linked + " linked entries, " + report.fetched + " pages fetched, " +
    report.cached + " cached, " + report.failed + " failed, " + report.updated +
    (dryRun ? " entries would be updated." : " entries updated.")
  )
  if (report.failed) process.exitCode = 1
  return report
}

module.exports = { crawlWikipedia, extract, parseLink, parseCreators, parseYear, addFields, canonicalLab, classifyNames, loadKnownLabs }

if (require.main === module) {
  crawlWikipedia({ id: process.argv[2] }).catch(error => {
    console.error(error.message || error)
    process.exitCode = 1
  })
}
