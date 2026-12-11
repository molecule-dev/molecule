//! Standalone Node script embedded for reading Playwright `trace.zip` archives.

use super::trace_artifacts::{
    MAX_COUNT_MATCHES, MAX_COUNT_PATH_DEPTH, MAX_COUNT_TEXT_CHARS, MAX_TRACE_ARTIFACTS,
    MAX_TRACE_NOTE_REQUESTS, MAX_TRACED_ACTIONS, MAX_TRACED_BODY_CHARS, MAX_TRACED_CONSOLE,
    MAX_TRACED_REQUESTS, MAX_TRACED_WEBSOCKET_CHARS, TRACE_NOTE_LOOP_REPEATS,
};

/// Returns the standalone Node program that reads Playwright `trace.zip` archives under
/// a root directory and emits one `TRACE <json>` line per trace.
pub fn trace_artifacts_script() -> String {
    let header = format!(
        r#"
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')

const ROOT = process.argv[2] || '/workspace'
const MAX_TRACES = {MAX_TRACE_ARTIFACTS}
const MAX_REQUESTS = {MAX_TRACED_REQUESTS}
const MAX_NOTE = {MAX_TRACE_NOTE_REQUESTS}
const MAX_CONSOLE = {MAX_TRACED_CONSOLE}
const MAX_ACTIONS = {MAX_TRACED_ACTIONS}
const MAX_BODY = {MAX_TRACED_BODY_CHARS}
const MAX_WS = {MAX_TRACED_WEBSOCKET_CHARS}
const LOOP_REPEATS = {TRACE_NOTE_LOOP_REPEATS}
const MAX_COUNT_MATCHES = {MAX_COUNT_MATCHES}
const MAX_COUNT_TEXT = {MAX_COUNT_TEXT_CHARS}
const MAX_COUNT_PATH_DEPTH = {MAX_COUNT_PATH_DEPTH}
"#
    );
    format!("{header}{TRACE_ARTIFACTS_SCRIPT_BODY}")
}

const TRACE_ARTIFACTS_SCRIPT_BODY: &str = r##"// The serialized failure snapshot is capped: a page whose DOM exceeds this is not replayed, and the
// reading reports no readable snapshot instead of a partial page.
const MAX_SNAPSHOT_HTML = 4000000
// A locator.count() older than this before the failing assertion is not paired with it: the value
// match in countMismatchOf() is the strong evidence, this only bounds a trace whose count recorded
// no result.
const COUNT_LOOKBACK_MS = 180000
const MAX_URL = 200
const MOLECULE_CONSOLE = /@molecule\/|\[molecule[:\/][^\]]*\]|^\s*\[[a-z][a-z0-9-]*\]/
const SESSION_CONSOLE = /\b(?:auth(?:entication|enticated|orization|orized)?|session|token|sign(?:ed|ing)?[\s-]?out|log(?:ged|ging)?[\s-]?out|refresh(?:ed|ing)?\s+failed|no\s+provider)\b/i

function consoleSignal(text) {
  return MOLECULE_CONSOLE.test(text) || SESSION_CONSOLE.test(text)
}

function walk(dir, depth, out) {
  if (depth < 0) return
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch (e) { return }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) { walk(full, depth - 1, out); continue }
    if (entry.name !== 'trace.zip') continue
    let mtime = 0
    try { mtime = fs.statSync(full).mtimeMs } catch (e) { mtime = 0 }
    out.push({ file: full, mtime: mtime })
  }
}

function zipEntries(buf) {
  let eocd = -1
  const floor = Math.max(0, buf.length - 66000)
  for (let i = buf.length - 22; i >= floor; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd === -1) return []
  const count = buf.readUInt16LE(eocd + 10)
  let at = buf.readUInt32LE(eocd + 16)
  const out = []
  for (let n = 0; n < count; n++) {
    if (at + 46 > buf.length || buf.readUInt32LE(at) !== 0x02014b50) break
    const nameLen = buf.readUInt16LE(at + 28)
    const extraLen = buf.readUInt16LE(at + 30)
    const commentLen = buf.readUInt16LE(at + 32)
    out.push({
      name: buf.toString('utf8', at + 46, at + 46 + nameLen),
      method: buf.readUInt16LE(at + 10),
      size: buf.readUInt32LE(at + 20),
      at: buf.readUInt32LE(at + 42),
    })
    at += 46 + nameLen + extraLen + commentLen
  }
  return out
}

function zipData(buf, entry) {
  const at = entry.at
  if (at + 30 > buf.length || buf.readUInt32LE(at) !== 0x04034b50) return null
  const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28)
  const raw = buf.subarray(start, start + entry.size)
  if (entry.method === 0) return raw
  if (entry.method === 8) { try { return zlib.inflateRawSync(raw) } catch (e) { return null } }
  return null
}

function ndjson(buf) {
  const out = []
  if (!buf) return out
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line) continue
    try { out.push(JSON.parse(line)) } catch (e) { /* a partial final line */ }
  }
  return out
}

function messageOf(value) {
  let at = value
  for (let i = 0; i < 4 && at && typeof at === 'object'; i++) {
    if (typeof at.message === 'string') return at.message
    at = at.error
  }
  return null
}

const FILLING_ACTION = /\.(?:fill|type|pressSequentially|selectOption)$/

function waitedTextOf(message) {
  if (!message) return null
  const text = String(message).replace(/\u001b\[[0-9;]*m/g, '')
  if (text.indexOf('strict mode violation') !== -1) return null
  if (text.indexOf('locator resolved to') !== -1) return null
  if (/element is not (?:enabled|visible|stable|attached)/.test(text)) return null
  if (/intercepts? pointer events/.test(text)) return null
  const notFound = /element\(s\) not found|element is not found/.test(text)
  const quoted = function (pattern) {
    const m = pattern.exec(text)
    return m === null ? null : m[2]
  }
  const hasText = quoted(/has-text\(\s*(['"])((?:(?!\1).)*)\1/)
  if (hasText !== null) return notFound ? hasText : null
  const byText = quoted(/getByText\(\s*(['"])((?:(?!\1).)*)\1/)
  if (byText !== null) return notFound ? byText : null
  if (text.indexOf('toContainText') === -1) return null
  return quoted(/Expected(?: string)?:\s*(["'])((?:(?!\1).)*)\1/)
}

function responseCarriesText(body, text) {
  if (!body || !text) return false
  if (jsonValueEquals(body, text)) return true
  if (text.length <= 2 || /^[0-9]+$/.test(text)) return false
  const alnum = function (ch) { return ch !== '' && /[A-Za-z0-9]/.test(ch) }
  let at = body.indexOf(text)
  while (at !== -1) {
    const before = at === 0 ? '' : body[at - 1]
    const after = at + text.length >= body.length ? '' : body[at + text.length]
    if (!alnum(before) && !alnum(after)) return true
    at = body.indexOf(text, at + 1)
  }
  return false
}

function jsonValueEquals(body, text) {
  let parsed
  try { parsed = JSON.parse(body) } catch (e) { return false }
  const walk = function (value, depth) {
    if (depth > 8 || value === null || value === undefined) return false
    if (typeof value === 'string') return value === text
    if (typeof value === 'number') return String(value) === text
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) if (walk(value[i], depth + 1)) return true
      return false
    }
    if (typeof value !== 'object') return false
    for (const key of Object.keys(value)) if (walk(value[key], depth + 1)) return true
    return false
  }
  return walk(parsed, 0)
}

function attrsOf(source) {
  const out = {}
  const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)')/g
  let match
  while ((match = pattern.exec(String(source || ''))) !== null)
    out[match[1].toLowerCase()] = match[3] !== undefined ? match[3] : match[4]
  return out
}

function subtreeText(node) {
  if (typeof node === 'string') return node.trim() !== ''
  if (!Array.isArray(node) || Array.isArray(node[0]) || typeof node[0] !== 'string') return false
  for (let i = 2; i < node.length; i++) if (subtreeText(node[i])) return true
  return false
}

function hasReferenceChild(node) {
  if (!Array.isArray(node)) return false
  for (let i = 2; i < node.length; i++) {
    const child = node[i]
    if (Array.isArray(child) && Array.isArray(child[0])) return true
  }
  return false
}

function elementChildren(node) {
  const out = []
  if (!Array.isArray(node)) return out
  for (let i = 2; i < node.length; i++) {
    const child = node[i]
    if (typeof child === 'string' || !Array.isArray(child)) continue
    if (Array.isArray(child[0]) || typeof child[0] !== 'string') continue
    out.push(child)
  }
  return out
}

function findElement(node, tag, id, cls) {
  if (typeof node === 'string' || !Array.isArray(node)) return null
  if (Array.isArray(node[0]) || typeof node[0] !== 'string') return null
  if (node[0].toLowerCase() === tag) {
    const attrs = node[1] && typeof node[1] === 'object' ? node[1] : {}
    const idMatch = id === '' || String(attrs.id || '') === id
    const classes = String(attrs.class || attrs.className || '').split(/\s+/)
    const classMatch = id !== '' || cls === '' || classes.indexOf(cls) !== -1
    if (idMatch && classMatch) return node
  }
  for (let i = 2; i < node.length; i++) {
    const deeper = findElement(node[i], tag, id, cls)
    if (deeper !== null) return deeper
  }
  return null
}

function hiddenBoxOf(message, frames) {
  if (!message) return null
  const text = String(message).replace(/\u001b\[[0-9;]*m/g, '')
  if (text.indexOf('strict mode violation') !== -1) return null
  if (!/Received:\s*hidden/.test(text) && text.indexOf('element is not visible') === -1) return null
  const resolved = /locator resolved to <([A-Za-z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/.exec(text)
  if (resolved === null) return null
  const tag = resolved[1].toLowerCase()
  const attrs = attrsOf(resolved[2])
  const id = attrs.id || ''
  const cls = String(attrs.class || attrs.className || '').split(/\s+/).filter(Boolean)[0] || ''
  const named = /Locator:\s*([^\n]+)/.exec(text)
  const reading = {
    locator: named !== null ? named[1].trim() : cls ? tag + '.' + cls : tag,
    tag: tag,
  }
  const snapshot = frames.length > 0 ? frames[frames.length - 1].snapshot : null
  const node = snapshot === null || snapshot === undefined ? null : findElement(snapshot, tag, id, cls)
  if (node === null) return null
  const own = node[1] && typeof node[1] === 'object' ? node[1] : {}
  if (typeof own.style === 'string' && own.style) reading.style = own.style.slice(0, 160)
  if (!subtreeText(node) && !hasReferenceChild(node)) {
    const children = elementChildren(node)
    if (children.length === 1 && children[0][0].toLowerCase() === 'img') {
      const image = children[0][1] && typeof children[0][1] === 'object' ? children[0][1] : {}
      reading.image = {}
      for (const key of ['src', 'width', 'height', 'style', 'alt']) {
        if (typeof image[key] === 'string' && image[key])
          reading.image[key] = image[key].slice(0, 120)
      }
      if (typeof image.class === 'string' && image.class) reading.image.className = image.class.slice(0, 120)
    } else if (children.length === 0) {
      reading.empty = true
    }
  }
  const hiddenStyle = /(?:^|;)\s*display\s*:\s*none|(?:^|;)\s*visibility\s*:\s*hidden/.test(
    typeof own.style === 'string' ? own.style : '',
  )
  if (!reading.image && !reading.empty && !hiddenStyle) return null
  return reading
}

function stripAnsi(text) {
  return String(text || '').replace(/\u001b\[[0-9;]*m/g, '')
}

function countNumbersOf(message) {
  const text = stripAnsi(message)
  const expected = /Expected:\s*(\d+)\s*(?:\n|$)/.exec(text)
  const received = /Received:\s*(\d+)\s*(?:\n|$)/.exec(text)
  if (expected === null || received === null) return null
  return { expected: Number(expected[1]), received: Number(received[1]) }
}

function locatorInError(message) {
  const text = stripAnsi(message)
  const named = /Locator:\s*(locator\([^\n]*?\))\s*(?:\n|$)/.exec(text)
  if (named === null) return null
  const inner = /^locator\(\s*(['"`])([\s\S]*)\1\s*\)$/.exec(named[1])
  if (inner === null) return { locator: named[1], selector: null }
  return { locator: named[1], selector: inner[2] }
}

function cssClassesOf(node) {
  return String(node.attrs.class || '').split(/\s+/).filter(Boolean)
}

function snapshotNodesOf(value) {
  const nodes = []
  const visit = function (n) {
    if (typeof n === 'string') { nodes.push(n); return }
    if (!Array.isArray(n) || typeof n[0] !== 'string') return
    for (let i = 2; i < n.length; i++) visit(n[i])
    nodes.push(n)
  }
  visit(value)
  return nodes
}

function frameSnapshotsOf(frame, allFrames) {
  if (typeof frame.frameId === 'string' && frame.frameId !== '') {
    const same = allFrames.filter(function (f) { return f.frameId === frame.frameId })
    if (same.length > 0) return same
  }
  return allFrames.filter(function (f) { return f.context === frame.context && f.pageId === frame.pageId })
}

function resolvedSnapshotTree(frame, allFrames) {
  if (frame === undefined || frame === null) return null
  const tree = frame.snapshot
  if (tree === undefined || tree === null) return null
  const shown = frameSnapshotsOf(frame, allFrames)
  const index = shown.indexOf(frame)
  if (index < 0) return null
  let budget = 60000
  let readable = true
  const build = function (value, at, depth) {
    if (!readable) return null
    if (budget-- < 0 || depth > 80) { readable = false; return null }
    if (typeof value === 'string') return { tag: null, text: value, attrs: {}, children: [], parent: null }
    if (!Array.isArray(value)) { readable = false; return null }
    if (Array.isArray(value[0])) {
      const delta = typeof value[0][0] === 'number' ? value[0][0] : -1
      const nodeIndex = typeof value[0][1] === 'number' ? value[0][1] : -1
      const refAt = at - delta
      if (delta < 0 || refAt < 0 || refAt >= shown.length || nodeIndex < 0) { readable = false; return null }
      const earlier = shown[refAt].snapshot
      const nodes = earlier === undefined || earlier === null ? [] : snapshotNodesOf(earlier)
      if (nodeIndex >= nodes.length) { readable = false; return null }
      return build(nodes[nodeIndex], refAt, depth + 1)
    }
    if (typeof value[0] !== 'string') { readable = false; return null }
    const node = {
      tag: String(value[0]).toLowerCase(),
      attrs: value[1] && typeof value[1] === 'object' ? value[1] : {},
      children: [],
      parent: null,
    }
    for (let i = 2; i < value.length; i++) {
      const child = build(value[i], at, depth + 1)
      if (child === null) { readable = false; return null }
      child.parent = node
      node.children.push(child)
    }
    return node
  }
  const root = build(tree, index, 0)
  return readable ? root : null
}

function elementTextOf(node) {
  let out = ''
  const visit = function (n) {
    if (out.length > MAX_COUNT_TEXT) return
    if (typeof n.text === 'string') { out += n.text; return }
    if (n.tag === 'script' || n.tag === 'style') return
    for (const child of n.children) visit(child)
  }
  visit(node)
  return out.replace(/\s+/g, ' ').trim().slice(0, MAX_COUNT_TEXT)
}

function elementPathOf(node) {
  const parts = []
  let at = node.parent
  while (at !== null && at.tag !== null && parts.length < MAX_COUNT_PATH_DEPTH) {
    const classes = cssClassesOf(at)
    parts.unshift(at.tag + (classes.length > 0 ? '.' + classes[0] : ''))
    at = at.parent
  }
  return parts.join(' > ').slice(0, 160)
}

function elementInForm(node) {
  let at = node.parent
  while (at !== null) {
    if (at.tag === 'form') return true
    at = at.parent
  }
  return false
}

function countMatchOf(node) {
  const match = { tag: node.tag }
  const classes = String(node.attrs.class || '').trim()
  if (classes) match.classes = classes.slice(0, 120)
  const text = elementTextOf(node)
  if (text) match.text = text
  const path = elementPathOf(node)
  if (path) match.path = path
  if (elementInForm(node)) match.inForm = true
  return match
}

function targetElementsOf(root) {
  const out = []
  const visit = function (node) {
    if (node.tag === null) return
    if (Object.prototype.hasOwnProperty.call(node.attrs, '__playwright_target__')) out.push(node)
    for (const child of node.children) visit(child)
  }
  visit(root)
  return out
}

const SNAPSHOT_NODE_ATTR = 'data-mol-snapshot-node'
const SNAPSHOT_TAG = /^[a-z][a-z0-9-]*$/i
const SNAPSHOT_ATTR = /^[-_A-Za-z][-_A-Za-z0-9:.]*$/
const SNAPSHOT_VOID = {
  area: 1, base: 1, br: 1, col: 1, embed: 1, hr: 1, img: 1, input: 1, link: 1,
  meta: 1, param: 1, source: 1, track: 1, wbr: 1
}
function snapshotHtmlOf(root) {
  const nodes = []
  let html = ''
  let failed = false
  function append(text) {
    if (failed) return
    if (html.length + text.length > MAX_SNAPSHOT_HTML) { failed = true; return }
    html += text
  }
  function escapeText(text) {
    return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  }
  function escapeAttr(text) {
    return String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')
  }
  function visit(node) {
    if (failed) return
    if (node.tag === null) { append(escapeText(node.text === undefined ? '' : node.text)); return }
    if (!SNAPSHOT_TAG.test(node.tag)) { failed = true; return }
    const index = nodes.length
    nodes.push(node)
    append('<' + node.tag)
    for (const name of Object.keys(node.attrs)) {
      if (!SNAPSHOT_ATTR.test(name) || name.toLowerCase() === SNAPSHOT_NODE_ATTR) continue
      const value = node.attrs[name]
      if (typeof value !== 'string') continue
      if (node.tag === 'meta' && name.toLowerCase() === 'http-equiv' && /refresh/i.test(value)) continue
      append(' ' + name + '="' + escapeAttr(value) + '"')
    }
    append(' ' + SNAPSHOT_NODE_ATTR + '="' + index + '">')
    if (SNAPSHOT_VOID[node.tag]) {
      if (node.children.length > 0) { failed = true; return }
      return
    }
    for (const child of node.children) visit(child)
    append('</' + node.tag + '>')
  }
  visit(root)
  if (failed || html === '') return null
  const documentHtml =
    root.tag === 'html' ? '<!doctype html>' + html
      : '<!doctype html><html><head></head><body>' + html + '</body></html>'
  return { nodes: nodes, documentHtml: documentHtml }
}

let playwrightModulePromise = null
function playwrightModule() {
  if (playwrightModulePromise === null) {
    playwrightModulePromise = Promise.resolve().then(function () {
      const paths = []
      if (ROOT) paths.push(ROOT)
      paths.push(process.cwd())
      for (const name of ['playwright', '@playwright/test']) {
        try {
          return require(require.resolve(name, { paths: paths }))
        } catch (_error) {
          // Not installed under this name at the project root: try the next module.
        }
      }
      return null
    })
  }
  return playwrightModulePromise
}

const replayBrowsers = {}
function replayBrowserFor(name) {
  const engineName = name || 'chromium'
  if (replayBrowsers[engineName] === undefined) {
    replayBrowsers[engineName] = playwrightModule().then(function (pw) {
      if (pw === null) return null
      const engine = pw[engineName]
      if (!engine || typeof engine.launch !== 'function') return null
      try {
        return engine.launch({ headless: true, timeout: 10000 }).catch(function (_error) {
          return null
        })
      } catch (_error) {
        return null
      }
    })
  }
  return replayBrowsers[engineName]
}
function closeReplayBrowsers() {
  return Promise.all(Object.keys(replayBrowsers).map(function (name) {
    return replayBrowsers[name].then(function (browser) {
      if (browser === null) return null
      return browser.close().catch(function (_error) { return null })
    })
  }))
}

async function replaySelector(selector, snapshot, browserName) {
  const browser = await replayBrowserFor(browserName)
  if (browser === null) return null
  let context = null
  try {
    context = await browser.newContext({
      javaScriptEnabled: false,
      offline: true,
      serviceWorkers: 'block',
    })
    await context.route('**/*', function (route) { return route.abort() })
    const page = await context.newPage()
    await page.setContent(snapshot.documentHtml, { waitUntil: 'domcontentloaded', timeout: 10000 })
    const found = await page.evaluate(function (args) {
      try {
        const elements = document.querySelectorAll(args.selector)
        const indices = []
        for (let i = 0; i < elements.length; i++) {
          indices.push(elements[i].getAttribute(args.marker))
        }
        return { ok: true, indices: indices }
      } catch (_error) {
        return { ok: false }
      }
    }, { selector: selector, marker: SNAPSHOT_NODE_ATTR })
    if (found === null || found === undefined || found.ok !== true || !Array.isArray(found.indices))
      return { unsupported: true }
    return { indices: found.indices }
  } catch (_error) {
    return null
  } finally {
    if (context !== null) await context.close().catch(function (_error) { return null })
  }
}

async function countMismatchOf(failedError, frames, allFrames, queryCounts, frameExpects, failedStep, browserName) {
  const numbers = countNumbersOf(failedError)
  if (numbers === null) return null
  const assertionStart =
    failedStep && typeof failedStep.startTime === 'number' ? failedStep.startTime : null
  const recent = function (entry) {
    if (assertionStart === null) return true
    return entry.start <= assertionStart + 1000 && assertionStart - entry.start <= COUNT_LOOKBACK_MS
  }
  const named = locatorInError(failedError)
  let locator = null
  let selector = null
  let source = null
  if (named !== null && named.selector !== null) {
    locator = named.locator
    selector = named.selector
    source = 'assertion'
  }
  if (locator === null) {
    const wanted = frameExpects
      .filter(function (entry) { return entry.expected === numbers.expected && recent(entry) })
      .sort(function (a, b) { return b.start - a.start })[0]
    if (wanted !== undefined) {
      locator = wanted.locator
      selector = wanted.selector
      source = 'assertion'
    }
  }
  if (locator === null) {
    const wanted = queryCounts
      .filter(function (entry) { return entry.value === numbers.received && recent(entry) })
      .sort(function (a, b) { return b.start - a.start })[0]
    if (wanted !== undefined) {
      locator = wanted.locator
      selector = wanted.selector
      source = 'locator-count'
    }
  }
  if (locator === null || source === null) return null
  const reading = {
    locator: locator.slice(0, 200),
    ...(selector === null ? {} : { selector: selector.slice(0, 200) }),
    expected: numbers.expected,
    received: numbers.received,
    source: source,
  }
  const tree = resolvedSnapshotTree(frames.length > 0 ? frames[frames.length - 1] : null, allFrames)
  if (tree === null) {
    reading.unreadable = 'no-snapshot'
    return reading
  }
  const targets = targetElementsOf(tree)
  if (targets.length === numbers.received) {
    reading.matched = targets.slice(0, MAX_COUNT_MATCHES).map(countMatchOf)
    reading.matchedTotal = targets.length
    reading.matchedFrom = 'snapshot-targets'
    return reading
  }
  if (selector === null) {
    reading.unreadable = 'unsupported-selector'
    return reading
  }
  const snapshot = snapshotHtmlOf(tree)
  if (snapshot === null) {
    reading.unreadable = 'no-snapshot'
    return reading
  }
  const replay = await replaySelector(selector, snapshot, browserName)
  if (replay === null) {
    reading.unreadable = 'browser-unavailable'
    return reading
  }
  if (replay.unsupported) {
    reading.unreadable = 'unsupported-selector'
    return reading
  }
  const elements = []
  let broken = false
  for (const index of replay.indices) {
    const at = typeof index === 'string' ? Number(index) : NaN
    const node =
      Number.isInteger(at) && at >= 0 && at < snapshot.nodes.length ? snapshot.nodes[at] : null
    if (node === null || node.tag === null) { broken = true; break }
    elements.push(node)
  }
  if (broken || elements.length !== numbers.received) {
    reading.unreadable = 'count-mismatch'
    return reading
  }
  reading.matched = elements.slice(0, MAX_COUNT_MATCHES).map(countMatchOf)
  reading.matchedTotal = elements.length
  reading.matchedFrom = 'selector-replay'
  return reading
}

function bodyText(buf, entries, value, max) {
  if (!value || typeof value !== 'object') return ''
  const inline = typeof value.text === 'string' ? value.text : ''
  if (inline) return inline.slice(0, max)
  if (typeof value._file !== 'string') return ''
  const entry = entries.find(function (e) { return e.name === value._file })
  if (!entry) return ''
  const data = zipData(buf, entry)
  if (!data) return ''
  const text = data.toString('utf8').slice(0, max)
  return text.indexOf('\u0000') === -1 ? text : ''
}

function websocketText(raw) {
  const errors = []
  const others = []
  for (const line of String(raw).split('\n')) {
    if (!line.trim()) continue
    let frame
    try { frame = JSON.parse(line) } catch (e) { continue }
    if (!frame || typeof frame.data !== 'string') continue
    let data = frame.data
    try { data = JSON.parse(frame.data) } catch (e) { /* a text frame: print the data as it is */ }
    const err = data && typeof data === 'object' && data.type === 'error' ? data.err : null
    if (err && typeof err.message === 'string') {
      let text = 'vite error: ' + err.message
      if (err.id !== undefined && err.id !== null && err.id !== '')
        text += ' (id: ' + String(err.id) + ')'
      const loc = err.loc
      if (loc && typeof loc === 'object') {
        const file = typeof loc.file === 'string' && loc.file ? loc.file : String(err.id || '')
        text += ' (loc: ' + file +
          (typeof loc.line === 'number' ? ':' + loc.line + ':' + (typeof loc.column === 'number' ? loc.column : 0) : '') +
          ')'
      } else if (typeof loc === 'string' && loc) text += ' (loc: ' + loc + ')'
      errors.push(text)
    } else if (typeof data === 'string') others.push(data)
    else others.push(JSON.stringify(data))
  }
  return errors.concat(others).join(' ')
}

function gotText(buf, entries, r) {
  if (r.type !== 'websocket') return bodyText(buf, entries, r.content, MAX_BODY)
  const raw = bodyText(buf, entries, r.content, 8000)
  return (websocketText(raw) || raw).slice(0, MAX_WS)
}

function booleanFieldsOf(text) {
  let parsed
  try { parsed = JSON.parse(text) } catch (e) { return null }
  const out = {}
  function walk(value, depth) {
    if (depth > 4 || value === null || typeof value !== 'object') return
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) walk(value[i], depth + 1)
      return
    }
    for (const key of Object.keys(value)) {
      const item = value[key]
      if (typeof item === 'boolean') {
        if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = item
      } else walk(item, depth + 1)
    }
  }
  walk(parsed, 0)
  return Object.keys(out).length > 0 ? out : null
}

function resourceBaseOf(path) {
  const clean = String(path).split(/[?#]/)[0]
  const parts = clean.split('/').filter(function (segment) { return segment !== '' })
  if (parts.length === 0) return clean
  parts.pop()
  return '/' + parts.join('/')
}

let origin = ''
function pathOf(url) {
  try {
    const parsed = new URL(url)
    return parsed.origin === origin ? parsed.pathname + parsed.search : url
  } catch (e) { return url }
}
function originOf(url) {
  try { return new URL(url).origin } catch (e) { return '' }
}
const SUITE_DIRS = ['e2e', 'specs', 'tests', 'test', '__tests__']
function specPathOf(file) {
  const parts = file.split('/')
  for (let i = 0; i < parts.length - 1; i++) {
    if (SUITE_DIRS.indexOf(parts[i]) !== -1) return parts.slice(i).join('/')
  }
  const rel = path.relative(ROOT, file)
  return rel && rel.slice(0, 2) !== '..' ? rel : file
}

const found = []
walk(ROOT, 5, found)
found.sort(function (a, b) { return b.mtime - a.mtime })

function traceContextOf(name) {
  if (name === 'test.trace') return 'test'
  if (name === 'trace.trace') return '0'
  const m = /^(.+)-trace\.trace$/.exec(name)
  return m === null ? null : m[1]
}
function networkContextOf(name) {
  if (name === 'trace.network') return '0'
  const m = /^(.+)-trace\.network$/.exec(name)
  return m === null ? null : m[1]
}

async function main() {
for (const one of found.slice(0, MAX_TRACES)) {
  let buf
  try { buf = fs.readFileSync(one.file) } catch (e) { continue }
  let entries
  try { entries = zipEntries(buf) } catch (e) { continue }
  const runner = []
  const contexts = []
  const contextById = {}
  function contextFor(id) {
    let ctx = contextById[id]
    if (!ctx) {
      ctx = { id: id, trace: [], network: [], requests: [], actions: [], frames: [] }
      contextById[id] = ctx
      contexts.push(ctx)
    }
    return ctx
  }
  for (const entry of entries) {
    const traceContext = traceContextOf(entry.name)
    if (traceContext === 'test') {
      runner.push.apply(runner, ndjson(zipData(buf, entry)))
      continue
    }
    if (traceContext !== null) {
      const ctx = contextFor(traceContext)
      ctx.trace.push.apply(ctx.trace, ndjson(zipData(buf, entry)))
      continue
    }
    const networkContext = networkContextOf(entry.name)
    if (networkContext !== null) {
      const ctx = contextFor(networkContext)
      ctx.network.push.apply(ctx.network, ndjson(zipData(buf, entry)))
    }
  }
  let browserName = ''
  for (const ctx of contexts) {
    for (const entry of ctx.trace) {
      if (entry && entry.type === 'context-options' && typeof entry.browserName === 'string' &&
        entry.browserName) {
        browserName = entry.browserName
        break
      }
    }
    if (browserName) break
  }
  const requestsAll = []
  for (const ctx of contexts) {
    for (const line of ctx.network) {
      if (!line || line.type !== 'resource-snapshot') continue
      const snapshot = line.snapshot || {}
      const request = snapshot.request || {}
      if (!request.url || !request.method) continue
      const response = snapshot.response || {}
      const type = String(snapshot._resourceType || '')
      if (!origin) origin = type === 'document' ? originOf(String(request.url)) : ''
      const headerList = Array.isArray(request.headers) ? request.headers : []
      const authHeader = headerList.find(function (h) {
        return h && typeof h.name === 'string' && /^authorization$/i.test(h.name)
      })
      const authValue =
        authHeader && typeof authHeader.value === 'string' ? String(authHeader.value).trim() : ''
      const authSpace = authValue.search(/\s/)
      const authWord = authSpace > 0 ? authValue.slice(0, authSpace) : ''
      const authScheme = /^[A-Za-z][A-Za-z0-9._~+/-]{0,23}$/.test(authWord) ? authWord : undefined
      const sentCookie = headerList.some(function (h) {
        return h && typeof h.name === 'string' && /^cookie$/i.test(h.name)
      })
      const parsed = {
        method: String(request.method).toUpperCase(),
        path: String(request.url).slice(0, MAX_URL),
        status: Number(response.status) || 0,
        failure: typeof response._failureText === 'string' ? response._failureText : undefined,
        type: type,
        sentAuthorization: authHeader !== undefined,
        authorization: authScheme,
        sentCookie: sentCookie,
        startedAt: typeof snapshot._monotonicTime === 'number' ? snapshot._monotonicTime : undefined,
        durationMs: snapshot.time,
        responseWaitMs: snapshot.timings && snapshot.timings.wait,
        waitOffsetMs: ['blocked', 'dns', 'connect', 'send'].reduce(function (sum, phase) {
          const ms = snapshot.timings && snapshot.timings[phase]
          return sum + (typeof ms === 'number' && ms > 0 ? ms : 0)
        }, 0),
        context: ctx.id,
        pageId: typeof snapshot.pageref === 'string' ? snapshot.pageref : undefined,
        postData: request.postData,
        content: response.content,
      }
      ctx.requests.push(parsed)
      requestsAll.push(parsed)
    }
  }
  if (!origin) {
    const first = requestsAll.find(function (r) { return r.type === 'document' }) || requestsAll[0]
    origin = first ? originOf(first.path) : ''
  }
  for (const r of requestsAll) r.path = pathOf(r.path).slice(0, MAX_URL)
  const actionsAll = []
  const framesAll = []
  const queryCounts = []
  const frameExpects = []
  const locatorByStep = {}
  for (const entry of runner) {
    if (!entry || entry.type !== 'before') continue
    const params = entry.params && typeof entry.params === 'object' ? entry.params : {}
    if (typeof entry.stepId === 'string' && typeof params.locator === 'string' && params.locator)
      locatorByStep[entry.stepId] = params.locator
  }
  for (const ctx of contexts) {
    const ended = {}
    const callValues = {}
    for (const entry of ctx.trace) {
      if (entry && entry.type === 'after' && typeof entry.callId === 'string' && typeof entry.endTime === 'number')
        ended[entry.callId] = entry.endTime
      if (entry && entry.type === 'after' && typeof entry.callId === 'string' &&
        entry.result && typeof entry.result.value === 'number')
        callValues[entry.callId] = entry.result.value
    }
    const pageByCall = {}
    for (const entry of ctx.trace) {
      if (!entry || entry.type !== 'frame-snapshot') continue
      const snap = entry.snapshot || {}
      if (typeof snap.callId === 'string' && typeof snap.pageId === 'string' && pageByCall[snap.callId] === undefined)
        pageByCall[snap.callId] = snap.pageId
      if (snap.isMainFrame === false) continue
      if (typeof snap.frameUrl !== 'string' || typeof snap.timestamp !== 'number') continue
      ctx.frames.push({
        url: pathOf(snap.frameUrl).slice(0, MAX_URL),
        at: snap.timestamp,
        context: ctx.id,
        pageId: typeof snap.pageId === 'string' ? snap.pageId : undefined,
        frameId: typeof snap.frameId === 'string' ? snap.frameId : undefined,
        snapshot: snap.html,
      })
    }
    for (const entry of ctx.trace) {
      if (!entry || entry.type !== 'before') continue
      if (typeof entry.class !== 'string' || typeof entry.method !== 'string') continue
      if (entry.class === 'Test' || typeof entry.startTime !== 'number') continue
      const api = entry.class + '.' + entry.method
      const params = entry.params && typeof entry.params === 'object' ? entry.params : {}
      const filling = FILLING_ACTION.test(api)
      const action = {
        api: api,
        start: entry.startTime,
        end: typeof ended[entry.callId] === 'number' ? ended[entry.callId] : null,
        context: ctx.id,
        pageId: typeof entry.callId === 'string' ? pageByCall[entry.callId] : undefined,
        frameId: undefined,
        stepId: typeof entry.stepId === 'string' ? entry.stepId : undefined,
        ...(filling && typeof params.selector === 'string' ? { selector: params.selector } : {}),
        ...(filling && typeof params.value === 'string' ? { value: params.value } : {}),
      }
      if (action.pageId !== undefined) {
        for (const frame of ctx.frames) {
          if (frame.pageId !== action.pageId) continue
          action.frameId = frame.frameId
          break
        }
      }
      ctx.actions.push(action)
      const locator =
        (typeof entry.stepId === 'string' ? locatorByStep[entry.stepId] : undefined) ||
        'locator(' + JSON.stringify(params.selector) + ')'
      const end = typeof ended[entry.callId] === 'number' ? ended[entry.callId] : null
      if (api === 'Frame.queryCount' && typeof params.selector === 'string') {
        queryCounts.push({
          start: entry.startTime,
          end: end,
          selector: params.selector,
          value: typeof callValues[entry.callId] === 'number' ? callValues[entry.callId] : undefined,
          locator: locator,
          pageId: action.pageId,
          stepId: action.stepId,
        })
      }
      if (
        api === 'Frame.expect' &&
        /count/i.test(String(params.expression || '')) &&
        typeof params.selector === 'string'
      ) {
        frameExpects.push({
          start: entry.startTime,
          end: end,
          selector: params.selector,
          expected: typeof params.expectedNumber === 'number' ? params.expectedNumber : undefined,
          locator: locator,
          pageId: action.pageId,
          stepId: action.stepId,
        })
      }
    }
    ctx.actions.sort(function (a, b) { return a.start - b.start })
    ctx.frames.sort(function (a, b) { return a.at - b.at })
    for (const action of ctx.actions) actionsAll.push(action)
    for (const frame of ctx.frames) framesAll.push(frame)
  }
  let failedStepId = null
  let failedStep = null
  let failedEnd = null
  let failedError = ''
  let failureSpec = null
  let failureLine = 0
  let lastSpec = null
  let lastSpecLine = 0
  for (const entry of runner) {
    if (!entry) continue
    if (entry.type === 'after' && entry.error && typeof entry.callId === 'string' && failedStepId === null) {
      failedStepId = entry.callId
      failedEnd = typeof entry.endTime === 'number' ? entry.endTime : null
      failedError = messageOf(entry.error) || ''
    }
  }
  for (const traceEntries of [runner].concat(contexts.map(function (ctx) { return ctx.trace }))) {
    for (const entry of traceEntries) {
      if (!entry || entry.type !== 'before' || !Array.isArray(entry.stack)) continue
      for (const frame of entry.stack) {
        if (typeof frame.file !== 'string' || !/\.(?:spec|test)\.[cm]?[jt]sx?$/.test(frame.file)) continue
        lastSpec = specPathOf(frame.file)
        lastSpecLine = Number(frame.line) || 0
        break
      }
    }
  }
  if (failedStepId !== null) {
    for (const entry of runner) {
      if (!entry || entry.type !== 'before' || entry.callId !== failedStepId) continue
      failedStep = entry
      if (!Array.isArray(entry.stack)) break
      for (const frame of entry.stack) {
        if (typeof frame.file !== 'string' || !/\.(?:spec|test)\.[cm]?[jt]sx?$/.test(frame.file)) continue
        failureSpec = specPathOf(frame.file)
        failureLine = Number(frame.line) || 0
        break
      }
      break
    }
  }
  const spec = failureSpec !== null ? failureSpec : lastSpec
  const line = failureSpec !== null ? failureLine : lastSpecLine
  let failedPageIds = []
  if (failedStepId !== null) {
    for (const action of actionsAll) {
      if (action.stepId !== failedStepId || action.pageId === undefined) continue
      if (failedPageIds.indexOf(action.pageId) === -1) failedPageIds.push(action.pageId)
    }
    if (failedPageIds.length === 0 && failedStep !== null && typeof failedStep.startTime === 'number') {
      for (const action of actionsAll) {
        if (action.pageId === undefined) continue
        if (action.start < failedStep.startTime - 1) continue
        if (failedEnd !== null && action.start > failedEnd + 1) continue
        if (failedPageIds.indexOf(action.pageId) === -1) failedPageIds.push(action.pageId)
      }
    }
  }
  let failedPage = failedPageIds.length === 1 ? failedPageIds[0] : null
  const usedContexts = contexts.filter(function (ctx) {
    return ctx.actions.length > 0 || ctx.requests.length > 0 || ctx.frames.length > 0
  })
  if (failedPage === null && usedContexts.length === 1) {
    const pages = []
    for (const frame of framesAll) {
      if (frame.pageId !== undefined && pages.indexOf(frame.pageId) === -1) pages.push(frame.pageId)
    }
    if (pages.length === 1) failedPage = pages[0]
  }
  let failedContext = null
  if (failedPage !== null) {
    for (const frame of framesAll) {
      if (frame.pageId !== failedPage) continue
      failedContext = frame.context
      break
    }
    if (failedContext === null) {
      for (const action of actionsAll) {
        if (action.pageId !== failedPage) continue
        failedContext = action.context
        break
      }
    }
    if (failedContext === null) {
      for (const r of requestsAll) {
        if (r.pageId !== failedPage) continue
        failedContext = r.context
        break
      }
    }
  }
  const unattributed = failedPage === null && usedContexts.length > 1
  const actions = failedPage === null ? actionsAll : actionsAll.filter(function (a) { return a.pageId === failedPage })
  const frames = failedPage === null ? (usedContexts.length === 1 ? framesAll : []) : framesAll.filter(function (f) { return f.pageId === failedPage })
  let requests = failedPage === null ? requestsAll : requestsAll.filter(function (r) { return r.pageId === failedPage })
  if (failedPage !== null && requests.length === 0 && failedContext !== null)
    requests = requestsAll.filter(function (r) { return r.context === failedContext })
  const navigationOpen = actions.some(function (a) { return /\.goto$/.test(a.api) && a.end === null })
  const SHELL_TYPE = { font: 1, image: 1, stylesheet: 1, script: 1, manifest: 1 }
  function shellPath(path) {
    var p = path
    try { p = new URL(path, 'http://trace.local').pathname } catch (e) { p = String(path).split(/[?#]/)[0] }
    return /^\/(?:sw|service-worker)\.js(?:[?#]|$)|\/manifest\.webmanifest(?:[?#]|$)|\/favicon[^/]*(?:[?#]|$)|\/fonts?\//.test(p) ||
      /^\/(?:assets|@vite|__mol)\//.test(p) ||
      /^\/workbox-[^/]*\.js(?:[?#]|$)/.test(p) ||
      /^\/icons\//.test(p) ||
      /^\/(?:apple-touch-icon|og-image|splash)[^/]*(?:[?#]|$)/.test(p)
  }
  function shellRequest(r) {
    if (r.type === 'document') return false
    return SHELL_TYPE[r.type] === 1 || shellPath(r.path)
  }
  function incidentalShell(r) {
    if (r.type === 'document') return false
    if (r.type === 'font' || r.type === 'manifest') return true
    var p = r.path
    try { p = new URL(r.path, 'http://trace.local').pathname } catch (e) { p = String(r.path).split(/[?#]/)[0] }
    return /^\/(?:sw|service-worker)\.js(?:[?#]|$)|\/manifest\.webmanifest(?:[?#]|$)|\/favicon[^/]*(?:[?#]|$)|\/fonts?\//.test(p) ||
      /^\/workbox-[^/]*\.js(?:[?#]|$)/.test(p) ||
      /^\/icons\//.test(p) ||
      /^\/(?:apple-touch-icon|og-image|splash)[^/]*(?:[?#]|$)/.test(p)
  }
  function requestPathOf(r) {
    return String(r.path).split(/[?#]/)[0]
  }
  function repeatedOf(list) {
    const groups = {}
    const order = []
    for (const r of list) {
      if (shellRequest(r)) continue
      const p = requestPathOf(r)
      const key = r.method + ' ' + p
      let group = groups[key]
      if (group === undefined) {
        group = { method: r.method, path: p, count: 0, status: r.status, type: r.type || undefined, first: undefined, last: undefined }
        groups[key] = group
        order.push(key)
      }
      group.count += 1
      group.status = r.status
      if (typeof r.startedAt === 'number') {
        if (group.first === undefined || r.startedAt < group.first) group.first = r.startedAt
        if (group.last === undefined || r.startedAt > group.last) group.last = r.startedAt
      }
    }
    const out = []
    for (const key of order) {
      const group = groups[key]
      if (group.count < LOOP_REPEATS) continue
      out.push({
        method: group.method,
        path: group.path,
        count: group.count,
        ...(group.status > 0 ? { status: group.status } : {}),
        ...(group.type ? { type: group.type } : {}),
        ...(group.first !== undefined && group.last !== undefined
          ? { ms: Math.max(0, Math.round(group.last - group.first)) }
          : {}),
      })
    }
    out.sort(function (a, b) { return b.count - a.count })
    return out.slice(0, 3)
  }
  function dedupeByPath(list) {
    const seen = {}
    const out = []
    for (const r of list) {
      const key = r.method + ' ' + requestPathOf(r)
      if (seen[key] === true) continue
      seen[key] = true
      out.push(r)
    }
    return out
  }
  function failedRequest(r) {
    if (shellRequest(r) && r.status === 404) return false
    return r.status >= 400 || (r.status <= 0 && typeof r.failure === 'string')
  }
  function neverFinished(r) {
    return r.status <= 0 && typeof r.failure !== 'string'
  }
  function leadCandidate(r) {
    if (r.status <= 0 && typeof r.failure !== 'string') return false
    if (r.type === 'document') return true
    if (r.type !== 'fetch' && r.type !== 'xhr') return false
    var p = r.path
    try { p = new URL(r.path, 'http://trace.local').pathname } catch (e) { p = String(r.path).split(/[?#]/)[0] }
    return !shellPath(p)
  }
  const USER_ACTION = /\.(?:click|dblclick|tap|fill|press|pressSequentially|selectOption|check|uncheck|setInputFiles|goto|type)$/
  const userActions = actions.filter(function (a) { return USER_ACTION.test(a.api) })
  const lastAction = unattributed || userActions.length === 0 ? null : userActions[userActions.length - 1]
  function causedIndexes(action) {
    const out = []
    for (let i = 0; i < requests.length; i++) {
      const r = requests[i]
      if (typeof r.startedAt !== 'number' || r.startedAt < action.start - 1) continue
      if (shellRequest(r) && !(navigationOpen && neverFinished(r) && !incidentalShell(r))) continue
      out.push(i)
    }
    return out
  }
  function causedOrder(indexes) {
    const stalled = []
    const apiCalls = []
    const documents = []
    const other = []
    for (const i of indexes) {
      const r = requests[i]
      if (r.type === 'document') documents.push(i)
      else if (navigationOpen && neverFinished(r) && !incidentalShell(r)) stalled.push(i)
      else if (r.type === 'fetch' || r.type === 'xhr') apiCalls.push(i)
      else other.push(i)
    }
    return stalled.concat(apiCalls, documents, other)
  }
  const actionIndexes = lastAction === null ? [] : causedOrder(causedIndexes(lastAction))
  for (const i of actionIndexes) {
    const r = requests[i]
    const sent = bodyText(buf, entries, r.postData, MAX_BODY)
    const got = gotText(buf, entries, r)
    if (sent) r.sent = sent
    if (got) r.got = got
  }
  for (const r of requests) {
    if (r.status < 400 || r.status >= 500) continue
    if (/^https?:/i.test(r.path)) continue
    const sent = bodyText(buf, entries, r.postData, MAX_BODY)
    const got = gotText(buf, entries, r)
    if (sent) r.sent = sent
    if (got) r.got = got
  }
  function snapshotShowed(frame) {
    const tree = frame.snapshot
    if (tree === undefined || tree === null) return null
    const shown = frameSnapshotsOf(frame, framesAll)
    const index = shown.indexOf(frame)
    const out = []
    let visited = 0
    let readable = true
    const visit = function (n) {
      if (++visited > 400000) { readable = false; return }
      if (typeof n === 'string') { out.push(n); return }
      if (!Array.isArray(n)) return
      if (Array.isArray(n[0])) {
        const ref = n[0]
        const at = Array.isArray(ref) && typeof ref[0] === 'number' ? ref[0] : -1
        const node = Array.isArray(ref) && typeof ref[1] === 'number' ? ref[1] : -1
        const refAt = index - at
        const earlier = at >= 0 && refAt >= 0 && refAt < shown.length && shown[refAt].snapshot != null ? shown[refAt].snapshot : null
        const nodes = earlier === null ? [] : snapshotNodesOf(earlier)
        if (node < 0 || node >= nodes.length) { readable = false; return }
        visit(nodes[node])
        return
      }
      if (typeof n[0] !== 'string') return
      const name = n[0].toUpperCase()
      if (name === 'SCRIPT' || name === 'STYLE') return
      for (let i = 2; i < n.length; i++) visit(n[i])
    }
    visit(tree)
    return readable ? out.join('') : null
  }
  const waitedText = waitedTextOf(failedError)
  let missingText = null
  if (waitedText !== null && !unattributed) {
    let lastNavigation = null
    for (const a of actions) {
      if (!/\.(?:goto|reload|goBack|goForward)$/.test(a.api)) continue
      if (lastNavigation === null || a.start > lastNavigation) lastNavigation = a.start
    }
    let best = null
    let bestGet = null
    for (const r of requests) {
      if (r.type !== 'fetch' && r.type !== 'xhr') continue
      if (r.status < 200 || r.status >= 400) continue
      const got = gotText(buf, entries, r)
      if (!got || !responseCarriesText(got, waitedText)) continue
      if (best === null || got.length < best.got.length) best = { request: r, got: got }
      if (r.method !== 'GET') continue
      if (lastNavigation === null || typeof r.startedAt !== 'number' || r.startedAt <= lastNavigation) continue
      if (bestGet === null || got.length < bestGet.got.length) bestGet = { request: r, got: got }
    }
    if (best !== null) {
      const named = bestGet === null ? best : bestGet
      let dropped = false
      if (bestGet !== null && frames.length > 0) {
        const shown = snapshotShowed(frames[frames.length - 1])
        dropped = shown !== null && shown.indexOf(waitedText) === -1
      }
      missingText = {
        text: waitedText,
        method: named.request.method,
        path: named.request.path,
        ...(dropped ? { dropped: true } : {}),
      }
    }
  }
  const hiddenBox = hiddenBoxOf(failedError, frames)
  const countMismatch = await countMismatchOf(
    failedError, frames, framesAll, queryCounts, frameExpects, failedStep, browserName
  )
  function wire(r) {
    return {
      method: r.method,
      path: r.path,
      status: r.status,
      failure: r.failure,
      ...(r.sent ? { sent: r.sent } : {}),
      ...(r.got ? { got: r.got } : {}),
      type: r.type || undefined,
      ...(typeof r.startedAt === 'number' ? { startedAt: r.startedAt } : {}),
      ...(r.sentAuthorization ? { sentAuthorization: true } : {}),
      ...(r.authorization ? { authorization: r.authorization } : {}),
      ...(r.sentCookie ? { sentCookie: true } : {}),
      ...(r.context ? { context: r.context } : {}),
      ...(r.pageId ? { pageId: r.pageId } : {}),
    }
  }
  let last = null
  if (lastAction !== null) {
    let pageBefore
    for (const frame of frames) { if (frame.at <= lastAction.start) pageBefore = frame.url }
    if (pageBefore === undefined && frames.length > 0) pageBefore = frames[0].url
    const pageAfter = frames.length > 0 ? frames[frames.length - 1].url : undefined
    last = {
      api: lastAction.api,
      start: lastAction.start,
      end: lastAction.end,
      requests: dedupeByPath(actionIndexes.map(function (i) { return requests[i] })).slice(0, MAX_NOTE).map(function (r) { return wire(r) }),
      ...(pageBefore === undefined ? {} : { pageBefore: pageBefore }),
      ...(pageAfter === undefined ? {} : { pageAfter: pageAfter }),
    }
  }
  let lead = null
  for (const i of actionIndexes) {
    if (leadCandidate(requests[i])) { lead = wire(requests[i]); break }
  }
  if (!unattributed && lead === null && lastAction === null) {
    let leadIndex = -1
    for (let i = requests.length - 1; i >= 0; i--) {
      const r = requests[i]
      if ((r.type === 'fetch' || r.type === 'xhr') && leadCandidate(r)) { leadIndex = i; break }
    }
    if (leadIndex === -1) {
      for (let i = requests.length - 1; i >= 0; i--) {
        if (requests[i].type === 'document' && leadCandidate(requests[i])) { leadIndex = i; break }
      }
    }
    if (leadIndex !== -1) {
      const r = requests[leadIndex]
      const sent = bodyText(buf, entries, r.postData, MAX_BODY)
      const got = gotText(buf, entries, r)
      lead = wire(r)
      if (sent) lead.sent = sent
      if (got) lead.got = got
    }
  }
  function readContradictionOf() {
    const writes = []
    for (let i = 0; i < requests.length; i++) {
      const r = requests[i]
      if (!/^(?:POST|PUT|PATCH|DELETE)$/.test(r.method)) continue
      if (r.status < 200 || r.status >= 300) continue
      if (r.type !== 'fetch' && r.type !== 'xhr') continue
      writes.push({ index: i, request: r })
    }
    for (let w = 0; w < writes.length; w++) {
      const write = writes[w].request
      const writeGot = gotText(buf, entries, write)
      const writeFields = writeGot ? booleanFieldsOf(writeGot) : null
      if (!writeFields) continue
      const base = resourceBaseOf(write.path)
      let read = null
      let readFields = null
      for (let j = writes[w].index + 1; j < requests.length; j++) {
        const candidate = requests[j]
        if (candidate.method !== 'GET') continue
        if (candidate.status < 200 || candidate.status >= 300) continue
        if (candidate.type !== 'fetch' && candidate.type !== 'xhr') continue
        if (candidate.pageId !== undefined && write.pageId !== undefined &&
          candidate.pageId !== write.pageId) continue
        if (candidate.context !== undefined && write.context !== undefined &&
          candidate.context !== write.context) continue
        if (typeof candidate.startedAt === 'number' && typeof write.startedAt === 'number' &&
          candidate.startedAt <= write.startedAt) continue
        if (String(candidate.path).split(/[?#]/)[0] !== base) continue
        const got = gotText(buf, entries, candidate)
        const fields = got ? booleanFieldsOf(got) : null
        if (!fields) continue
        read = candidate
        readFields = fields
        break
      }
      if (read === null || readFields === null) continue
      for (const key of Object.keys(writeFields)) {
        if (!Object.prototype.hasOwnProperty.call(readFields, key)) continue
        if (readFields[key] === writeFields[key]) continue
        write.got = writeGot
        read.got = gotText(buf, entries, read)
        return {
          field: key,
          writeValue: writeFields[key],
          readValue: readFields[key],
          write: wire(write),
          read: wire(read),
        }
      }
    }
    return null
  }
  const readContradiction = readContradictionOf()
  const failing = []
  const api = []
  const pending = []
  const rest = []
  for (let i = 0; i < requests.length; i++) {
    const r = requests[i]
    if (shellRequest(r) && !failedRequest(r) && !(navigationOpen && neverFinished(r) && !incidentalShell(r))) continue
    if (failedRequest(r)) failing.push(i)
    else if (r.type === 'fetch' || r.type === 'xhr' || r.type === 'document') api.push(i)
    else if (navigationOpen && neverFinished(r)) pending.push(i)
    else rest.push(i)
  }
  const actionSet = new Set(actionIndexes)
  const keep = failing.slice(-MAX_REQUESTS).concat(actionIndexes.slice(0, MAX_NOTE))
    .concat(api.slice(-MAX_REQUESTS))
    .concat(pending.slice(-MAX_REQUESTS)).concat(rest.slice(-2))
  const chosen = []
  const seen = new Set()
  for (const i of keep.sort(function (a, b) {
    function rank(index) {
      if (failedRequest(requests[index])) return 0
      return actionSet.has(index) ? 1 : 2
    }
    const left = rank(a)
    const right = rank(b)
    return left === right ? a - b : left - right
  })) {
    const r = requests[i]
    const key = r.method + ' ' + r.path + ' ' + r.status
    if (seen.has(key)) continue
    seen.add(key)
    chosen.push(wire(r))
  }
  const consoleErrors = []
  const consoleSignals = []
  const consoleWarnings = []
  const consoleTraces =
    failedContext === null
      ? contexts.map(function (ctx) { return ctx.trace })
      : contexts.filter(function (ctx) { return ctx.id === failedContext }).map(function (ctx) { return ctx.trace })
  for (const traceEntries of consoleTraces) {
    for (const entry of traceEntries) {
      if (!entry) continue
      if (entry.type === 'console' && typeof entry.text === 'string') {
        if (entry.messageType === 'error') consoleErrors.push(entry.text)
        else if (consoleSignal(entry.text)) consoleSignals.push(entry.text)
        else if (entry.messageType === 'warning' || entry.messageType === 'warn')
          consoleWarnings.push(entry.text)
      } else if (entry.type === 'event' && entry.method === 'pageError') {
        const message = messageOf(entry.params)
        if (message) consoleErrors.push(message)
      }
    }
  }
  const otherContexts = []
  if (failedContext !== null) {
    for (const ctx of usedContexts) {
      if (ctx.id === failedContext) continue
      const picked = []
      for (const r of ctx.requests) {
        if (shellRequest(r)) continue
        const sent = bodyText(buf, entries, r.postData, MAX_BODY)
        const got = gotText(buf, entries, r)
        if (sent) r.sent = sent
        if (got) r.got = got
        picked.push(r)
      }
      if (picked.length === 0 && ctx.actions.length === 0) continue
      picked.sort(function (a, b) {
        const left = failedRequest(a) ? 0 : 1
        const right = failedRequest(b) ? 0 : 1
        return left === right ? (a.startedAt || 0) - (b.startedAt || 0) : left - right
      })
      otherContexts.push({ context: ctx.id, requests: picked.slice(0, MAX_NOTE).map(wire) })
    }
  }
  const specific = consoleErrors.filter(function (text) { return !/^Failed to load resource/.test(text) })
  const keptConsole = specific.concat(consoleSignals, consoleWarnings)
  if (specific.length === 0) keptConsole.push.apply(keptConsole, consoleErrors)
  if (
    chosen.length === 0 &&
    keptConsole.length === 0 &&
    actions.length === 0 &&
    hiddenBox === null &&
    countMismatch === null
  )
    continue
  const repeated = repeatedOf(requests)
  function timeoutTimingOf() {
    const timeout = runner.map(function (entry) {
      return entry && entry.type === 'error' ? /Test timeout of (\d+)ms exceeded/.exec(messageOf(entry) || '') : null
    }).find(Boolean)
    if (!timeout) return null
    const budget = Number(timeout[1])
    const clock = runner.find(function (entry) {
      return entry && entry.type === 'context-options' && Number.isFinite(entry.monotonicTime)
    })
    if (!clock || !(budget > 0)) return null
    const start = clock.monotonicTime, end = start + budget
    const browserActions = actionsAll.filter(function (action) {
      return /^(?:Frame|Page|Locator)\./.test(action.api) && action.start >= start && action.start < end
    })
    const last = browserActions.sort(function (a, b) { return b.start - a.start })[0]
    if (!last || last.start < end - budget * 0.2 || repeated.length) return null
    if (requestsAll.some(failedRequest) || contexts.some(function (ctx) {
      return ctx.trace.some(function (entry) { return entry && entry.type === 'event' && entry.method === 'pageError' })
    })) return null
    const measured = requestsAll.filter(function (r) {
      return (r.type === 'fetch' || r.type === 'xhr' || r.type === 'document') &&
        r.status >= 200 && r.status < 400 && Number.isFinite(r.startedAt) &&
        typeof r.responseWaitMs === 'number' && Number.isFinite(r.responseWaitMs) && r.responseWaitMs >= 0 &&
        typeof r.durationMs === 'number' && Number.isFinite(r.durationMs) && r.durationMs >= r.responseWaitMs &&
        r.waitOffsetMs + r.responseWaitMs <= r.durationMs + 1 &&
        r.startedAt >= start && r.startedAt + r.durationMs <= end
    })
    const intervals = measured.map(function (r) {
      return [r.startedAt + r.waitOffsetMs, Math.min(end, r.startedAt + r.waitOffsetMs + r.responseWaitMs)]
    }).filter(function (span) { return span[1] > span[0] }).sort(function (a, b) { return a[0] - b[0] })
    let total = 0, through = start
    for (const span of intervals) {
      total += Math.max(0, span[1] - Math.max(through, span[0]))
      through = Math.max(through, span[1])
    }
    const slowest = measured.sort(function (a, b) { return b.responseWaitMs - a.responseWaitMs }).slice(0, 3)
    if (total < budget * 0.5 || !slowest.length || slowest[0].responseWaitMs < 1000) return null
    return {
      budgetMs: budget,
      responseWaitMs: Math.round(total),
      slowest: slowest.map(function (r) {
        return { method: r.method, path: r.path.split(/[?#]/)[0], status: r.status,
          waitMs: Math.round(r.responseWaitMs), totalMs: Math.round(r.durationMs) }
      }),
    }
  }
  const timeoutTiming = timeoutTimingOf()
  process.stdout.write('TRACE ' + JSON.stringify({
    dir: path.relative(ROOT, path.dirname(one.file)),
    spec: spec,
    line: line,
    lead: lead,
    lastAction: last,
    requests: chosen.slice(0, MAX_REQUESTS),
    ...(timeoutTiming === null ? {} : { timeoutTiming: timeoutTiming }),
    ...(repeated.length === 0 ? {} : { repeated: repeated }),
    ...(missingText === null ? {} : { missingText: missingText }),
    ...(readContradiction === null ? {} : { readContradiction: readContradiction }),
    ...(hiddenBox === null ? {} : { hiddenBox: hiddenBox }),
    ...(countMismatch === null ? {} : { countMismatch: countMismatch }),
    console: keptConsole.slice(0, MAX_CONSOLE).map(function (text) { return text.slice(0, 300) }),
    actions: actions.slice(-MAX_ACTIONS),
    ...(unattributed ? { unattributed: true } : {}),
    ...(otherContexts.length > 0 ? { otherContexts: otherContexts } : {}),
  }) + '\n')
}
}

main().catch(function (error) {
  process.stderr.write('trace read failed: ' +
    String(error && error.message ? error.message : error) + '\n')
}).then(closeReplayBrowsers)
"##;
