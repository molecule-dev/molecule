# frozen_string_literal: true

Molecule::Core::AiTools::Playwright::TraceArtifacts::Script.const_set(:BODY, <<~'JS'.chomp)
  // The serialized failure snapshot is capped: a page whose DOM exceeds this is not replayed, and the
  // reading reports no readable snapshot instead of a partial page.
  const MAX_SNAPSHOT_HTML = 4000000
  // A locator.count() older than this before the failing assertion is not paired with it: the value
  // match in countMismatchOf() is the strong evidence, this only bounds a trace whose count recorded
  // no result.
  const COUNT_LOOKBACK_MS = 180000
  const MAX_URL = 200
  // A console line that is not an error but still has to reach the note (m148): one a molecule
  // package wrote — it names the package, the `[molecule/…]` prefix, or the `[scope]` prefix
  // molecule's own logger writes for a named module ([auth], [http], [i18n]) — or one that names a
  // session decision in the page's own words. `@molecule/app-auth` logged "Token refresh failed,
  // logging out" at WARNING level, and this reader kept error entries only, so every trace note
  // carried the browser's generic "Failed to load resource: 401" while the platform's own package was
  // saying, in words, that it had signed the user out.
  const MOLECULE_CONSOLE = /@molecule\/|\[molecule[:\/][^\]]*\]|^\s*\[[a-z][a-z0-9-]*\]/
  const SESSION_CONSOLE = /\b(?:auth(?:entication|enticated|orization|orized)?|session|token|sign(?:ed|ing)?[\s-]?out|log(?:ged|ging)?[\s-]?out|refresh(?:ed|ing)?\s+failed|no\s+provider)\b/i

  // Whether a console line belongs in the note even though it is not at error level.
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

  // A fill/type/selectOption records what the test typed; the note compares it with the body the
  // page submitted (m173: the Settings form sent bio:"" although the test had just typed a value).
  // Only those actions keep it, so a click's selector does not ride every row.
  const FILLING_ACTION = /\.(?:fill|type|pressSequentially|selectOption)$/

  // The text a failing assertion waited for, named by its own error: a `has-text(…)` CSS
  // pseudo-class, a `getByText(…)` locator, or a `toContainText(…)` expectation — and only when
  // the failure IS an absence of that text. A strict-mode violation is not this shape (two elements
  // DID match), and neither is a wait on a selector with no text argument.
  //
  // A locator that RESOLVED is not an absent element either: Playwright names the element it matched
  // and then says why the action could not run (m194's disabled button carried the very title the
  // note called missing). A disabled, invisible, unstable, detached or intercepted control is a
  // control problem, not a rendering one, so none of those shapes may produce a missing-text reading.
  // The ANSI colouring Playwright leaves in the message is dropped before the read, or the quotes it
  // wraps around a locator would never parse.
  function waitedTextOf(message) {
    if (!message) return null
    const text = String(message).replace(/\u001b\[[0-9;]*m/g, '')
    if (text.indexOf('strict mode violation') !== -1) return null
    if (text.indexOf('locator resolved to') !== -1) return null
    if (/element is not (?:enabled|visible|stable|attached)/.test(text)) return null
    if (/intercepts? pointer events/.test(text)) return null
    // Playwright's own not-found marker is what an absence assertion leaves behind; a text
    // expectation that failed on an element it DID find is the other absence shape (its received
    // text lacks the expected one).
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

  // Whether a response body CARRIES an awaited text as a value of its own rather than as a substring.
  // m208's pagination assertion waited for the page-link text "2", and that one character occurs
  // inside every tag name the tags response returned (`pag1792394785820`): the note led with
  // "The response GET /api/tags contained \"2\".", a fact with no lead in it, and the trace row that
  // did explain the failure (a page size of 20 where the suite paginates 10) came after it. A
  // response counts only when the text is a whole JSON string (or number) value it returned, or a
  // word with a non-alphanumeric on both sides. A text of 2 characters or fewer, or one made of
  // digits only, is not a word — it must be a whole JSON value, or no response is named at all and
  // the note leads with its next finding.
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

  // Whether the body is JSON that holds `text` as a whole string value, or as a number whose written
  // form is `text` (`{"page":2}` carries "2"). A body the trace read cut short does not parse and so
  // proves nothing: only the word-bounded reading above is left, and a short text gets no match.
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

  // The attributes of one serialized element's opening tag (`class="a b" id="c"`). The trace's
  // snapshots carry them as an object already; the ASSERTION's error prints the tag as text.
  function attrsOf(source) {
    const out = {}
    const pattern = /([A-Za-z_:][-A-Za-z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)')/g
    let match
    while ((match = pattern.exec(String(source || ''))) !== null)
      out[match[1].toLowerCase()] = match[3] !== undefined ? match[3] : match[4]
    return out
  }

  // Whether a serialized subtree carries text of its own. A text node is a string; an element is
  // `[tag, attrs, …children]`. A reference to an earlier snapshot is not followed here: the caller
  // only makes a claim when every child is readable in place.
  function subtreeText(node) {
    if (typeof node === 'string') return node.trim() !== ''
    if (!Array.isArray(node) || Array.isArray(node[0]) || typeof node[0] !== 'string') return false
    for (let i = 2; i < node.length; i++) if (subtreeText(node[i])) return true
    return false
  }

  // Whether any child is a REFERENCE to an earlier snapshot (`[[snapshotIndex, nodeIndex]]`).
  // Playwright stores an unchanged subtree that way, so an element with a reference child has
  // content this reader cannot see — and no "no text, no children" claim may be made about it.
  function hasReferenceChild(node) {
    if (!Array.isArray(node)) return false
    for (let i = 2; i < node.length; i++) {
      const child = node[i]
      if (Array.isArray(child) && Array.isArray(child[0])) return true
    }
    return false
  }

  // The serialized element children of a node, in document order (references skipped).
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

  // The first element in a serialized DOM tree with this tag and (when given) id or first class.
  // Playwright's snapshot serializes elements as `[tag, attrs, …children]`.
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

  // A locator that RESOLVED whose box Playwright calls hidden. Playwright reports "hidden" for an
  // element with a zero-size box even when it is painted, so the interesting question is why the
  // box is empty — and the trace's own frame snapshot carries the element's children, the only
  // evidence the run would otherwise have to probe for (xr-molecule-flash-m197: `a.navbar-brand`
  // was 0x4 px because its only child was an <img> with no CSS size, and the note said only that
  // "the cause is in the page"; the run spent 4.5 minutes rasterising an SVG to PNG).
  // Only what the snapshot proves is reported: an inline display:none/visibility:hidden, a lone
  // <img> child, or a textless element with no children. Anything else says nothing.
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

  // --- count assertions (xr-molecule-flash-m321) -------------------------------
  // A count assertion reports only numbers ("Expected: 3 / Received: 4"). The trace holds the rest:
  // `locator.count()` is a Frame.queryCount entry carrying params.selector and the result value,
  // `expect(locator).toHaveCount(n)` is a Frame.expect entry carrying the selector and the expected
  // number, and the failure snapshot is the page's DOM at that moment. Two things name the matched
  // elements: the `__playwright_target__` marks Playwright leaves on an assertion's own matches, and
  // a replay of the recorded selector in the browser's own DOM against the snapshot (resolved from
  // the project's Playwright; no hand-written CSS grammar). Everything else fails closed — a selector
  // the browser rejects, a missing browser, an unreadable snapshot, or a replay whose count disagrees
  // with the recorded one names no elements rather than inventing them.

  function stripAnsi(text) {
    return String(text || '').replace(/\u001b\[[0-9;]*m/g, '')
  }

  // The two numbers a count assertion prints, when the failure is one. A string assertion's
  // `Expected: "…"` and a comparison's `Expected: > 3` both parse to null.
  function countNumbersOf(message) {
    const text = stripAnsi(message)
    const expected = /Expected:\s*(\d+)\s*(?:\n|$)/.exec(text)
    const received = /Received:\s*(\d+)\s*(?:\n|$)/.exec(text)
    if (expected === null || received === null) return null
    return { expected: Number(expected[1]), received: Number(received[1]) }
  }

  // The locator a count assertion printed (`Locator:  locator('.card…')`), and its inner selector.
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

  // The post-order node list Playwright's own `snapshotNodes` builds: text nodes in place, each
  // element pushed after its children. A subtree reference is not a node and is not followed here.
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

  // The frame's own snapshots, in recording order — the list Playwright's subtree references index
  // into. Main frames only (the reader drops subframe snapshots), matched by frameId when present.
  function frameSnapshotsOf(frame, allFrames) {
    if (typeof frame.frameId === 'string' && frame.frameId !== '') {
      const same = allFrames.filter(function (f) { return f.frameId === frame.frameId })
      if (same.length > 0) return same
    }
    return allFrames.filter(function (f) { return f.context === frame.context && f.pageId === frame.pageId })
  }

  // One snapshot's DOM as { tag, attrs, children, parent } nodes, with subtree references expanded
  // against the frame's earlier snapshots (reference `[delta, nodeIndex]` = the snapshot `at - delta`,
  // exactly as the trace viewer resolves it). Null when any reference cannot be resolved or the tree
  // is too large: an incomplete snapshot is not evidence about the page.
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

  // An element's own text, whitespace-collapsed and bounded. Script and style bodies are skipped, as
  // the trace viewer skips them: code is not what the page showed.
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

  // The element's ancestors, outermost first, for the row's "where it sits" (`body >
  // section.comments > div.card`).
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

  // Every element carrying Playwright's own assertion-target mark, in document order.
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

  // The failure snapshot as HTML, so a real browser can parse it and answer the selector with the
  // standard DOMParser/querySelectorAll instead of a hand-written grammar. Each element carries its
  // node index, so a match maps back to the RECORDED element (text, classes, ancestors) rather than a
  // re-derivation. Bounded, and every unsupported shape fails the serialization instead of producing
  // a partial page: an incomplete DOM is not evidence about the page.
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
        // A meta refresh is a navigation, not rendered content. The replay only needs the DOM the
        // failure snapshot shows, so it is dropped and the isolated context stays inert.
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
    // A snapshot rooted at <html> IS the document; anything else is body content.
    const documentHtml =
      root.tag === 'html' ? '<!doctype html>' + html
        : '<!doctype html><html><head></head><body>' + html + '</body></html>'
    return { nodes: nodes, documentHtml: documentHtml }
  }

  // Playwright, resolved from the project whose traces these are (the sandbox installs it for the e2e
  // run the trace came from). The trace reader itself stays dependency-free: when the module or the
  // recorded browser's executable cannot be resolved, the replay says so and names no elements.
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

  // One browser per recorded engine, launched on the first selector replay and reused. A resolution
  // or launch failure is cached as null, so a project without the browser does not pay for it once per
  // trace.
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
            // No executable for this engine: the replay reports unavailable, never a guess.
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

  // Replay one selector against the recorded snapshot with the browser's own DOM. The context is
  // isolated and has JavaScript disabled (nothing in the snapshot can execute), is offline, and
  // aborts every request (nothing it references can be fetched). null = no browser available;
  // { unsupported: true } = the browser rejected the selector (a Playwright engine, chaining).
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
      // The context could not hold the snapshot (launch failure, a malformed serialization): the
      // replay is unavailable for this assertion, and no element is named.
      return null
    } finally {
      if (context !== null) await context.close().catch(function (_error) { return null })
    }
  }

  // The count assertion this failure is, with the locator the trace recorded and the elements its
  // failure snapshot matched. Null when the failure is not a count, when no locator can be attributed
  // to it, or when both numbers cannot be read.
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
    // expect(locator).toHaveCount(n): the trace records the selector and the expected number.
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
    // locator.count() then expect(count).toBe(n): the value the trace recorded IS the received one.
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
    // Playwright marks an assertion's own matches in the snapshot recorded with it. Only a mark set
    // whose count IS the received count belongs to this assertion.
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
    // The recorded selector is replayed against the recorded snapshot by the browser's own DOM: no
    // hand-written CSS grammar, and every standard selector the engine the test ran in supports.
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
    // The replay is evidence only when it agrees, element for element, with the count the run
    // recorded; a stale or partial snapshot names nothing.
    if (broken || elements.length !== numbers.received) {
      reading.unreadable = 'count-mismatch'
      return reading
    }
    reading.matched = elements.slice(0, MAX_COUNT_MATCHES).map(countMatchOf)
    reading.matchedTotal = elements.length
    reading.matchedFrom = 'selector-replay'
    return reading
  }

  // A request/response body exactly as Playwright stored it: inline on the value, or in a resource
  // entry the value names. Bounded, and binary is dropped — a JSON body is what this is for, and a
  // multipart upload would print bytes.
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

  // A websocket's content is a JSONL stream of frames (`{type, time, opcode, data}`), and the data
  // is the page's own message. The envelope is ~35 characters on every frame, so cutting the raw
  // stream lands inside it and never reaches the text that names a cause: xr-molecule-flash-m157's
  // Vite HMR error frame was `{"type":"receive","time":…,"opcode":1,"data":"{\"type\":\"error\",
  // \"err\":{\"message\":\"Cannot import non-asset file /styles.css which is inside /public …` and
  // every note stopped at `{"type":"error","err":{"message":"Cannot…`. Read the frames and print
  // what they carry — a Vite error's message, id and loc, or the JSON a frame sends — so the cut
  // lands in the message itself.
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

  // What a request got back, as the note reads it: a websocket's frames are read as the messages
  // they carry (m157), every other request's body as stored.
  function gotText(buf, entries, r) {
    if (r.type !== 'websocket') return bodyText(buf, entries, r.content, MAX_BODY)
    const raw = bodyText(buf, entries, r.content, 8000)
    return (websocketText(raw) || raw).slice(0, MAX_WS)
  }

  // The boolean-valued fields a response body carries, however deeply its entity is wrapped
  // ({"profile":{…,"following":true}}) — what a read of the same field can contradict.
  // A body that does not parse (the trace read bounds what it keeps) names no field.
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

  // The resource a write acts on: its last path segment is the action (follow, favorite), so
  // /api/profiles/alice/follow is the resource a GET /api/profiles/alice reads.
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

  // A trace.zip holds ONE trace member per browser context the test used (1-trace.trace,
  // 3-trace.trace, …) beside the test runner's own test.trace. The archive ORDER of those members
  // is not the test's chronology: xr-molecule-flash-m160's helper context was written after the
  // primary page's, so the concatenation's last user action was the helper's editor click and the
  // last frame snapshot was /editor, while the assertion had failed on the primary page at
  // /profile/:username. Each member is read as its own context, and everything below attributes a
  // request, an action and a frame snapshot to the page and context that recorded it.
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

  // The reading is async only for the browser selector replay; every other fact is plain Node.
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
    // The browser the test ran in, from the trace's own context-options: a selector replay uses the
    // same engine's DOM rather than assuming one. A trace that records none defaults to chromium.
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
      // What the request carried for CREDENTIALS — never the secret itself. A 401 on the app's own
      // API cannot be read without this: m148's favorite POST answered 401 with no Authorization
      // header at all, so the client never attached the token, and the note sent the run to the
      // API handler instead (xr-molecule-flash-m148 +29:18). Presence is recorded as a boolean and
      // only the scheme WORD (`Bearer`, `Token`) is kept; the value is a live credential and never
      // leaves the trace. A first word that does not parse as a scheme (`Authorization: <raw jwt>`)
      // is recorded as presence only, so a pasted token can never ride along as a "scheme".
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
          // The HAR entry carries the monotonic clock the trace's action entries use, so a request
          // can be attributed to the action that caused it (see `lastAction` below).
          startedAt: typeof snapshot._monotonicTime === 'number' ? snapshot._monotonicTime : undefined,
          durationMs: snapshot.time,
          responseWaitMs: snapshot.timings && snapshot.timings.wait,
          // HAR ssl is included in connect. Unknown phases (-1) are not added as negative time.
          waitOffsetMs: ['blocked', 'dns', 'connect', 'send'].reduce(function (sum, phase) {
            const ms = snapshot.timings && snapshot.timings[phase]
            return sum + (typeof ms === 'number' && ms > 0 ? ms : 0)
          }, 0),
          // The context member and the page ref the HAR entry records: a request made by the test's
          // helper context is not the failing page's, however late the archive wrote it (m160).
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
    // The page's own actions, timed. before/after pair on the call id, and only the LIBRARY
    // traces carry a class and a method (Frame.goto, Locator.fill); the test runner's own
    // trace times its hooks and fixtures with class Test, which is not a page action. Each action
    // keeps the context it came from and the page/frame its frame snapshot names, so the failing
    // assertion's own page can be selected below (m160).
    const actionsAll = []
    const framesAll = []
    // The count entries a failing assertion can be paired with (m321): `locator.count()` and
    // `expect(locator).toHaveCount(n)` are the two ways a test compares a selector's match count.
    const queryCounts = []
    const frameExpects = []
    // The readable locator a runner step names (`getByRole('button', { name: 'Post Comment' })`),
    // keyed by the step id the library trace repeats on the entry it recorded for that step.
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
        // A count's own answer, on the trace's clock: the `locator.count()` entry records
        // `result.value`, and that number is the "Received:" the failing assertion printed.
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
          // The snapshot's own DOM tree, kept by reference (the trace line already holds it). The
          // note reads its text only when it has to prove an awaited value was absent from the page
          // (m194's false "dropped before rendering" lead). Playwright serializes text nodes as
          // strings and elements as [tag, attrs, ...children].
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
        // The entries a count assertion can be attributed to (m321). A `getByRole`-style locator is
        // readable only through the runner step's own `params.locator`; the library entry's
        // `params.selector` is the internal engine string, kept for the CSS replay.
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
      // Monotonic time, not archive order: two contexts interleave in the zip, and one context's
      // own actions still have to be read in the order the page performed them.
      ctx.actions.sort(function (a, b) { return a.start - b.start })
      ctx.frames.sort(function (a, b) { return a.at - b.at })
      for (const action of ctx.actions) actionsAll.push(action)
      for (const frame of ctx.frames) framesAll.push(frame)
    }
    // The step the runner itself reports as failed, and the location it names. The runner writes
    // the error on the failed step's `after` entry; taking the LAST step with a spec stack instead
    // named the afterEach's `context.close()` (m160's social.spec.ts:13) rather than the strict-mode
    // assertion at :90. The first error is the test's own failure — an afterEach that also fails
    // runs after it.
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
    // The fallback location — the last step that names a spec — is read from every member, runner
    // and library alike: a trace written without a test.trace (a synthetic fixture, an older
    // Playwright) still names its spec on the library entries, and dropping that would leave the
    // row placeless.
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
    // The page the failing step ran on. The library trace records the runner's step id on every
    // action it performed for that step, and each action's frame snapshot carries its pageId — so
    // the failing assertion's page is the step's own page, never the last page any context left
    // behind (m160: the helper context's /editor won because its member came later in the zip).
    let failedPageIds = []
    if (failedStepId !== null) {
      for (const action of actionsAll) {
        if (action.stepId !== failedStepId || action.pageId === undefined) continue
        if (failedPageIds.indexOf(action.pageId) === -1) failedPageIds.push(action.pageId)
      }
      // A step with no library action of its own (a plain `page.waitForTimeout`, a runner-only
      // step) falls back to the actions that ran inside its own interval.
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
    // A member with no action, request or frame is not a context the test used: Playwright writes
    // a trace entry for a context it opened and closed without a page, and counting that as a
    // second context would make every ordinary trace unattributable.
    const usedContexts = contexts.filter(function (ctx) {
      return ctx.actions.length > 0 || ctx.requests.length > 0 || ctx.frames.length > 0
    })
    // One context, one page: nothing to attribute, and no second context to merge.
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
    // Two used contexts and no identified page: the note makes no causal claim rather than
    // merging them (m160's rule). With one used context everything in it belongs to the test's page.
    const unattributed = failedPage === null && usedContexts.length > 1
    const actions = failedPage === null ? actionsAll : actionsAll.filter(function (a) { return a.pageId === failedPage })
    const frames = failedPage === null ? (usedContexts.length === 1 ? framesAll : []) : framesAll.filter(function (f) { return f.pageId === failedPage })
    let requests = failedPage === null ? requestsAll : requestsAll.filter(function (r) { return r.pageId === failedPage })
    // A trace whose HAR entries carry no page ref: the failing context's own requests are still
    // its page's, because a context in a test with one page has nowhere else to send them.
    if (failedPage !== null && requests.length === 0 && failedContext !== null)
      requests = requestsAll.filter(function (r) { return r.context === failedContext })
    // A `page.goto` that has no end time: the page never finished loading. When that is the
    // failure, a document subresource with no response is the reason — the navigation waits for
    // its stylesheets and scripts — and it is evidence, not the aborted noise a finished
    // navigation leaves behind (xr-molecule-flash-m135: three goto timeouts on a deployed app
    // where one 88 KB stylesheet fetch stalled 27 s, and the trace of each held the pending CSS).
    const navigationOpen = actions.some(function (a) { return /\.goto$/.test(a.api) && a.end === null })
    // The page shell's own requests (a service worker probe, a manifest, a font) are not the
    // failing step's dependencies: a 404 on one, or no response at all, is not a cause and takes
    // no row (xr-molecule-flash-m125 +29:33 — "GET /sw.js; GET /fonts/ionicons.woff" sent the
    // model to write a caching service worker into the app). A document's OWN stylesheet or
    // script is not shell noise: the navigation blocks on it.
    const SHELL_TYPE = { font: 1, image: 1, stylesheet: 1, script: 1, manifest: 1 }
    // The PWA worker's own hashed script (`/workbox-d8ed3718.js`), the manifest's touch icons
    // (`/icons/splash-*.svg`), the favicons and fonts: the shell's files. They are typed `other` or
    // `fetch` by the worker and the shell rather than `script`/`image`, so the type alone never
    // caught them — on xr-molecule-flash-m148 they took three of the note's four slots on every
    // failing test and pushed the register `POST /api/users` out.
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
    // The shell requests that stay noise even when they never finished: the PWA worker, the
    // manifest, a favicon, a font, the worker's own script and the manifest's icons. A pending
    // `/assets/*.css` is NOT one of these — the navigation blocks on it (m135).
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
    // The request's identity for the loop count and the action's own list: the path without its
    // query, so 2,106 GETs of the same article are ONE group.
    function requestPathOf(r) {
      return String(r.path).split(/[?#]/)[0]
    }
    // Method+path repeated at least LOOP_REPEATS times by ONE page: a render loop, not a retry
    // (m215). Counted over every network entry of the failing page, BEFORE the per-trace cap and
    // dedupe, so the note can name the real number instead of the four copies the cap kept.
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
    // One entry per method+path, in recording order: a loop's four copies are one line in the row.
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
    // A failed request: a 4xx/5xx, or no response at all WITH Playwright's error text (a refused
    // connection). No response and no text is an aborted/pending request, not a failure. A 404 on
    // the page shell is excepted, for the reason above.
    function failedRequest(r) {
      if (shellRequest(r) && r.status === 404) return false
      return r.status >= 400 || (r.status <= 0 && typeof r.failure === 'string')
    }
    // No response and no error text at all — still in flight when the test ended.
    function neverFinished(r) {
      return r.status <= 0 && typeof r.failure !== 'string'
    }
    // Whether a request can lead a row: it got an answer (or failed for its own recorded reason),
    // and it is the app's own call — a fetch/xhr of the page, or its document — never the page
    // shell's own probe (a refused `/sw.js` is not the step's request — m125 +29:33).
    //
    // It ranks the requests the test's last action caused (see `lastAction` below), and it is the
    // whole rule on a trace with no action clock (the fallback lead: the page's LAST call to the
    // app's own origin, else the document load). That fallback is right for a click that changed
    // nothing — xr-molecule-flash-m135 clicked Follow and sent a DELETE (its `following` state was
    // stale) — and wrong for an assertion after a navigation (m148), which is why the action's
    // clock, when the trace has one, decides.
    //
    // Never a request that is still in flight (no response, no error text): it says nothing about
    // what came back, and the note has its own honest row for it (m112 +30:45).
    function leadCandidate(r) {
      if (r.status <= 0 && typeof r.failure !== 'string') return false
      if (r.type === 'document') return true
      if (r.type !== 'fetch' && r.type !== 'xhr') return false
      // The request the page makes for its own shell is not the step's (m125 +29:33). The recorded
      // path can be an absolute URL when the probe's origin differs from the document's, so judge
      // its pathname.
      var p = r.path
      try { p = new URL(r.path, 'http://trace.local').pathname } catch (e) { p = String(r.path).split(/[?#]/)[0] }
      return !shellPath(p)
    }
    // The test's LAST user action before the failing assertion, and the requests it caused.
    //
    // The old lead was "the page's LAST call to the app's own origin", which is right for a click
    // that changed nothing (m135) and wrong for an assertion after a navigation: the last call
    // belongs to the page the app landed on (xr-molecule-flash-m148's `GET /api/tags` on Home),
    // not to the action the test took. The trace records both clocks — the action's `startTime`
    // and each HAR entry's `_monotonicTime` — so the requests that started after the last action
    // are exactly the ones it caused, and the register `POST /api/users` (answered 201, the page
    // then rendering signed-out) leads instead of the Home page's own fetch.
    const USER_ACTION = /\.(?:click|dblclick|tap|fill|press|pressSequentially|selectOption|check|uncheck|setInputFiles|goto|type)$/
    const userActions = actions.filter(function (a) { return USER_ACTION.test(a.api) })
    // With two contexts and no identified page there is no causal claim to make: the last action
    // of the concatenation could belong to the helper's page (m160).
    const lastAction = unattributed || userActions.length === 0 ? null : userActions[userActions.length - 1]
    // A request the action caused started after it (a millisecond of clock slack) and before the
    // assertion — which is everything later in the trace. A request that started before it is the
    // page's own load, not the action's; the page shell's files are never the step's, except a
    // document subresource the open navigation is waiting on (m135).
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
    // API requests first, then the navigation the page made; a stalled asset outranks both when the
    // navigation it belongs to never finished (m135's goto timeout was waiting on the CSS).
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
    // Both the action's own requests and a 4xx from the app's own API keep what the page sent and
    // what came back. The action's requests keep the RESPONSE whatever its status — an answered
    // `POST /api/users → 201` and its body is the fact that explains a signed-out page.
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
    // The text a frame snapshot SHOWED, so a page that still carried the awaited value is never
    // described as having dropped it. Playwright serializes the DOM as strings (text nodes) and
    // [tag, attrs, ...children] elements, with a subtree reference ([delta, nodeIndex]) to a node an
    // EARLIER snapshot of the same frame carried — the reference is relative to this snapshot's own
    // index in the frame's list, which is how the trace viewer resolves it (`snapshotIndex - delta`).
    // `script`/`style` bodies are skipped, as the trace viewer skips them: code is not what the page
    // showed. Null when the snapshot is absent or a reference cannot be resolved — an unreadable
    // snapshot proves nothing.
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
    // The text the failing assertion waited for, and a response the SAME page received that carried
    // it (m169). The assertion's own error names the text; the network log says whether it ever
    // reached the browser. Only an answered fetch/xhr can say the API returned it — a 4xx body is an
    // error message, not data. The most focused response wins (smallest body): an articles list also
    // carries tag names in its `tagList`, while the tags response is the collection whose membership
    // the assertion tests.
    //
    // The text must be a VALUE the response held, not a substring of one (m208): a one-character
    // awaited text ("2", the page link the pagination assertion waits for) occurs inside every
    // `pag…` tag name, and the note led with "The response GET /api/tags contained \"2\"." while the
    // row that explained the failure said the page size was 20. {@link responseCarriesText} decides,
    // and when no response holds it that way no response is named.
    //
    // The "page drops it before rendering" claim is made only when the trace PROVES it: a successful
    // GET of the collection that STARTED AFTER the last navigation, and the awaited text absent from
    // the page's own failure snapshot. A creation POST says nothing about what a collection render
    // drops — m194's button failure was labelled missing while its title was on the page and the
    // only carrier was `POST /api/articles` — and a snapshot that still shows the text says the
    // opposite. Without that proof the note only says a response contained the text.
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
        // The collection read the claim may rest on: a GET that started after the last navigation
        // (a request that started before it belongs to the page load, not to the failure).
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
    // A visibility failure whose element RESOLVED but has an empty box: the snapshot's own DOM says
    // what the element is made of, so the note names the cause instead of sending the run at the
    // selector (m197 — an <img> with no CSS size collapsed inside its link).
    const hiddenBox = hiddenBoxOf(failedError, frames)
    // A count assertion whose locator and matched elements the trace itself holds (m321): the
    // locator from `locator.count()`/`toHaveCount`, the elements from the failure snapshot.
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
        // The trace's own clock, so the note can tell a request the navigation was waiting on from
        // one that was already pending before it started (m135/m153).
        ...(typeof r.startedAt === 'number' ? { startedAt: r.startedAt } : {}),
        ...(r.sentAuthorization ? { sentAuthorization: true } : {}),
        ...(r.authorization ? { authorization: r.authorization } : {}),
        ...(r.sentCookie ? { sentCookie: true } : {}),
        ...(r.context ? { context: r.context } : {}),
        ...(r.pageId ? { pageId: r.pageId } : {}),
      }
    }
    // The failing page's own frame snapshots, timed: what the page showed when the action ran, and
    // where it ended up. They are the snapshots of the assertion's page only — another context's
    // editor page is not where this page went (m160) — and they are ordered by the trace's clock.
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
    // The lead stays for traces that carry no action clock: the last answered fetch/xhr, else the
    // document. With an action, its first answered request is the lead.
    let lead = null
    for (const i of actionIndexes) {
      if (leadCandidate(requests[i])) { lead = wire(requests[i]); break }
    }
    // The fallback lead stays for traces with no action clock. With an action, only a request it
    // caused is the lead; an action that sent none leaves the page's own load to the row's
    // "also answered" bucket, not to a lead that would hide it. With two contexts and no identified
    // page there is no causal lead at all (m160).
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
    // A write that answered a boolean field and a LATER GET of the same resource that answered the
    // opposite — the read route never saw the viewer (m181's follow: the write answered
    // {"following":true}, the next profile GET answered false). Both bodies are the trace's own
    // facts; the note leads with them and sends the run to the route's middleware, not the page.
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
          // The same page only: another context's read is not this page's answer.
          if (candidate.pageId !== undefined && write.pageId !== undefined &&
            candidate.pageId !== write.pageId) continue
          if (candidate.context !== undefined && write.context !== undefined &&
            candidate.context !== write.context) continue
          // LATER, on the trace's own clock when it recorded one.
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
      // An answered/aborted shell request is no evidence at all — do not spend a kept row on it.
      // The exception is a document subresource that never finished while the navigation was
      // still open: that IS what the timeout waited on.
      if (shellRequest(r) && !failedRequest(r) && !(navigationOpen && neverFinished(r) && !incidentalShell(r))) continue
      if (failedRequest(r)) failing.push(i)
      else if (r.type === 'fetch' || r.type === 'xhr' || r.type === 'document') api.push(i)
      else if (navigationOpen && neverFinished(r)) pending.push(i)
      else rest.push(i)
    }
    // The action's own requests are kept whatever the cap: they are the row's first line.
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
    // The console lines of the page the assertion ran on; with no identified page, of every context.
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
    // Evidence from the OTHER browser contexts the test opened — kept apart from the failing page's
    // requests and labelled as set-up work, never as the failing action's effect (m160).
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
        // Failures first, then by the trace's clock: a 401 from the helper context is worth naming
        // even when its later answered calls would fill the bound.
        picked.sort(function (a, b) {
          const left = failedRequest(a) ? 0 : 1
          const right = failedRequest(b) ? 0 : 1
          return left === right ? (a.startedAt || 0) - (b.startedAt || 0) : left - right
        })
        otherContexts.push({ context: ctx.id, requests: picked.slice(0, MAX_NOTE).map(wire) })
      }
    }
    // Chromium reports every failed request as a console error too; where the page logged something
    // of its own about it, that is the line worth reading. Errors lead, then the lines that name a
    // session decision or come from a molecule package (m148), then any other warning — the browser's
    // resource error is last, because it is evidence of a failed request, not of a cause, and the
    // platform's own package saying "logging out" must not be ranked below it.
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
    // Counted over the page's EVERY network entry, before the cap and dedupe above (m215).
    const repeated = repeatedOf(requests)
    // Only an actual whole-test timeout pays for attribution. The runner and HAR entries are
    // from THIS archive, never a later retry, another test, source text or a suite's title.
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
      // A locator waiting through a large part of the budget is still an app/test diagnosis.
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
      // Failures first, per the sort above; the keep-window is the HEAD of that order. Taking the
      // tail here dropped every failed request as soon as a page made more than MAX_REQUESTS of them
      // plus the answered ones (xr-molecule-flash-m112's note listed only -1s and 200s).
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
JS
