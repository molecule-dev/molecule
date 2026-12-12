# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/utilities/formula_engine'
require_relative '../lib/molecule/utilities/qr_code'
require_relative '../lib/molecule/utilities/openapi'
require_relative '../lib/molecule/utilities/link_preview'
require_relative '../lib/molecule/utilities/oembed'
require_relative '../lib/molecule/utilities/imap'

module UtilitiesExtraFormulaHelpers
  FE = Molecule::Utilities::FormulaEngine

  SHEET_FORMULAS = {
    'B1' => '=SUM(A1:A3)', 'B2' => '=AVERAGE(A1:A3)', 'B3' => '=IF(B1>50, "high", "low")',
    'C1' => '=CONCAT("val=", B1, "-", LOWER("OK"))',
    'C2' => '=ROUND(3.5, 0) + FLOOR(2.9) + CEILING(2.1) + ABS(-4) + SQRT(9) + POWER(2, 3) + MOD(10, 3)',
    'C3' => '=DATEDIFF(DATE(2026, 1, 1), DATE(2026, 4, 1), "D")',
    'D1' => '=MIN(A1:A3) + MAX(A1:A3)', 'D2' => '=COUNT(A1:A3) + COUNTA(A1:A3, "x")',
    'D3' => '=SUMIF(A1:A3, ">15")', 'E1' => '=COUNTIF(A1:A3, ">=20")', 'E2' => '=1/0',
    'E3' => '=IFERROR(E2, 99)', 'F1' => '=F2+1', 'F2' => '=F1+1',
    'G1' => '=LEFT(TRIM("  hello world  "), 5)', 'G2' => '=RIGHT("abcdef", 2)', 'G3' => '=MID("abcdef", 2, 3)',
    'H1' => '=LEN("molecule")', 'H2' => '=AND(TRUE, NOT(FALSE), OR(FALSE, 1))', 'H3' => '=ISBLANK(Z9)'
  }.freeze

  def build_formula_sheet
    sheet = FE::Sheet.new
    { 'A1' => 10, 'A2' => 20, 'A3' => 30 }.each { |ref, val| sheet.set_value(ref, val) }
    SHEET_FORMULAS.each { |ref, formula| sheet.set_formula(ref, formula) }
    sheet
  end

  def verify_formula_primitives(ref)
    cols = %w[A Z AA].map { |col| FE.column_letters_to_index(col) } +
           [0, 25, 26].map { |idx| FE.column_index_to_letters(idx) }
    assert_equal ref['cols'], cols
    verify_formula_refs(ref['refs'])
    verify_formula_values(ref['values'])
  end

  def verify_formula_refs(expected)
    range = FE.parse_cell_range('A1:B2')
    actual = [
      FE.parse_cell_reference('B12'), FE.parse_cell_reference('$C$4'), FE.parse_cell_reference('bad'),
      FE.format_cell_reference({ col: 2, row: 3, absCol: true, absRow: false }),
      FE.coord_key({ col: 1, row: 5 }), range, FE.iterate_range(range).to_a
    ]
    assert_equal expected, JSON.parse(JSON.generate(actual))
  end

  def verify_formula_values(expected)
    serial = FE.date_to_serial(Time.utc(2026, 4, 1))
    actual = formula_coerced_values + formula_compare_and_date_values(serial)
    assert_equal expected, JSON.parse(JSON.generate(actual))
  end

  def formula_coerced_values
    [FE.to_number('42.5'), FE.to_number(true), FE.to_number('nope'),
     FE.to_string_value(12.0), FE.to_string_value(true), FE.to_boolean(1), FE.to_boolean(0)]
  end

  def formula_compare_and_date_values(serial)
    [FE.compare_values('abc', 'ABC'), FE.compare_values(2, 10),
     serial, FE.serial_to_date(serial).utc.iso8601(3), FE.error?(FE.make_error('#DIV/0!'))]
  end

  def verify_formula_graph(ref)
    tokens = FE.tokenize('=SUM(A1:A3)+10').map { |tok| { 'kind' => tok[:kind], 'value' => tok[:value] } }
    assert_equal ref['tokens'], tokens
    assert_equal ref['deps'], JSON.parse(JSON.generate(FE.collect_references(FE.parse_formula('=A1+SUM(B1:B2)'))))
    verify_formula_topo(ref)
  end

  def verify_formula_topo(ref)
    assert_equal ref['topo'], topo_summary({ 'A' => Set['B'], 'B' => Set['C'] }, %w[A B C])
    assert_equal ref['topoCycle'], topo_summary({ 'A' => Set['B'], 'B' => Set['A'] }, %w[A B])
  end

  def topo_summary(edges, nodes)
    sorted = FE.topological_sort(edges, nodes)
    { 'order' => sorted[:order], 'cycle' => sorted[:cycle].to_a.sort }
  end

  def verify_formula_sheet(ref)
    sheet = build_formula_sheet
    actual = ref['cells'].keys.to_h { |cell| [cell, sheet.get_value(cell)] }
    assert_equal ref['cells'], JSON.parse(JSON.generate(actual))
    custom_sheet = FE::Sheet.new
    custom_sheet.set_value('A1', 21)
    val = custom_sheet.evaluate_formula('=YEAR(TODAY()) + MONTH(NOW()) + A1', now: -> { Time.utc(2026, 4, 1, 12) })
    assert_equal ref['customEval'], val
  end
end

module UtilitiesExtraQrOpenApiHelpers
  QR = Molecule::Utilities::QrCode
  OA = Molecule::Utilities::OpenApi

  ITEM_SCHEMA = {
    type: 'object',
    properties: { name: { type: 'string', minLength: 2 }, count: { type: 'integer', minimum: 1 },
                  tag: { type: 'string', enum: %w[a b] } },
    required: %w[name count], additionalProperties: false
  }.freeze

  POST_ROUTE = {
    method: 'post', path: '/items/:itemId', summary: 'Create item', tags: ['items'].freeze,
    request: {
      params: { type: 'object', properties: { itemId: { type: 'string', minLength: 3 } }, required: ['itemId'] },
      query: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 },
                                             dryRun: { type: 'boolean' } } },
      body: ITEM_SCHEMA
    },
    response: { 201 => { description: 'Created', body: ITEM_SCHEMA },
                400 => { description: 'Bad', body: { '$ref' => '#/components/schemas/Err' } } }
  }.freeze

  def run_qr_handler(handler, req)
    out = { 'status' => nil, 'headers' => {}, 'body' => nil }
    handler.call(req, build_qr_res(out))
    out
  end

  def build_qr_res(out)
    base_qr_res(out).merge(
      sendBuffer: ->(buf) { out['body'] = qr_buffer_meta(buf) },
      sendText: ->(text) { out['body'] = text }, sendJson: ->(json) { out['body'] = JSON.parse(JSON.generate(json)) }
    )
  end

  def base_qr_res(out)
    { setHeader: ->(name, val) { out['headers'][name] = val }, setStatus: ->(code) { out['status'] = code } }
  end

  def qr_buffer_meta(buf) = { 'byteLength' => buf.bytesize, 'pngMagic' => png_magic(buf) }

  def png_magic(buf) = buf.byteslice(0, 8).unpack1('H*')

  def verify_qr_rendering(ref)
    matrix = QR.build_matrix('https://molecule.dev', 'M', 2)
    assert_equal ref['matrixInfo']['moduleCount'], matrix.module_count
    svg = QR.generate_qr_code('https://molecule.dev', format: 'svg', size: 200, margin: 2,
                                                      errorCorrection: 'M', fgColor: '#112233', bgColor: '#fff')
    assert svg.start_with?('<svg ') && svg.include?('fill="#112233"') && svg.include?('fill="#fff"')
    verify_qr_png_and_data_url(ref)
  end

  def verify_qr_png_and_data_url(ref)
    png = QR.generate_qr_code('https://molecule.dev', format: 'png', size: 120, margin: 2)
    assert_equal ref['pngMeta']['magic'], png_magic(png)
    assert_equal [120, 120], [png.byteslice(16, 4).unpack1('N'), png.byteslice(20, 4).unpack1('N')]
    assert QR.generate_qr_code('https://molecule.dev', format: 'dataUrl').start_with?(ref['dataUrlPrefix'])
  end

  def verify_qr_handlers(ref)
    handler = QR.create_qr_code_handler(defaultFormat: 'svg', defaultSize: 180, maxSize: 500)
    assert_equal ref['handlerMissing'], run_qr_handler(handler, { params: { value: '' }, query: {} })
    assert_equal ref['handlerBadSize'], run_qr_handler(handler, { params: { value: 'hello' },
                                                                  query: { 'size' => '9999' } })
    assert_equal ref['handlerBadFormat'], run_qr_handler(handler, { params: { value: 'hello' },
                                                                    query: { 'format' => 'bmp' } })
    verify_qr_handler_success(handler)
  end

  def verify_qr_handler_success(handler)
    svg_res = run_qr_handler(handler, { params: { value: 'hello' }, query: { 'format' => 'svg', 'size' => '150' } })
    png_res = run_qr_handler(handler, { params: { value: 'hello' }, query: { 'format' => 'png', 'size' => '100' } })
    assert_equal [200, QR::SVG_CONTENT_TYPE], [svg_res['status'], svg_res['headers']['Content-Type']]
    assert_equal [200, QR::PNG_CONTENT_TYPE, '89504e470d0a1a0a'],
                 [png_res['status'], png_res['headers']['Content-Type'], png_res['body']['pngMagic']]
  end

  def build_openapi_fixture
    err_schema = { type: 'object', properties: { error: { type: 'string' } }, required: %w[error] }
    doc = OA.define_open_api(info: { title: 'Test API', version: '1.0.0' },
                             servers: [{ url: 'https://api.example.com' }],
                             components: { schemas: { Err: err_schema } })
    post_op = register_openapi_routes(doc)
    [doc, post_op]
  end

  def register_openapi_routes(doc)
    post_op = OA.route_to_operation(POST_ROUTE)
    OA.annotate_operation(POST_ROUTE, post_op, doc)
    OA.add_route_to_doc(doc, POST_ROUTE, post_op)
    extra = { method: 'get', path: '/health', summary: 'Health', response: { 200 => { description: 'OK' } } }
    OA.add_route_to_doc(doc, extra, OA.route_to_operation(extra))
    post_op
  end

  def verify_openapi_validation(post_op, ref)
    valid = OA.validate_request(post_op, { params: { itemId: 'abc' }, query: { limit: 10, dryRun: true },
                                           body: { name: 'Widget', count: 3, tag: 'a' } })
    invalid = OA.validate_request(post_op, { params: { itemId: 'x' }, query: { limit: 999 },
                                             body: { name: 'a', count: 0 } })
    assert_equal [ref['validReq'], ref['invalidReq']], JSON.parse(JSON.generate([valid, invalid]))
  end

  def verify_openapi_handler(doc, expected)
    cap = { 'status' => nil, 'headers' => {}, 'body' => nil }
    res = { setHeader: ->(name, val) { cap['headers'][name] = val },
            status: ->(code) { cap['status'] = code },
            send: ->(body) { cap['body'] = JSON.parse(body) } }
    OA.create_open_api_handler(doc, pretty: true).call({ method: 'GET' }, res)
    assert_equal expected, cap
  end
end

module UtilitiesExtraWebHelpers
  LP = Molecule::Utilities::LinkPreview
  OE = Molecule::Utilities::OEmbed

  SAMPLE_HTML = <<~HTML
    <!doctype html><html><head>
      <title>Fallback Title</title>
      <meta property="og:title" content="OG Title" />
      <meta property="og:description" content="OG Description" />
      <meta property="og:image" content="/images/hero.png" />
      <meta property="og:site_name" content="Example Site" />
      <meta property="og:type" content="article" />
      <link rel="canonical" href="/posts/42" />
      <link rel="icon" href="/favicon.ico" />
      <link rel="alternate" type="application/json+oembed" href="/oembed?url=42" />
    </head><body></body></html>
  HTML

  V4_SAMPLES = %w[127.0.0.1 10.0.0.1 172.16.0.1 192.168.1.1 169.254.169.254 100.64.0.1 93.184.216.34].freeze
  V6_SAMPLES = %w[::1 fc00::1 fe80::1 ::ffff:127.0.0.1 2606:2800:220:1:248:1893:25c8:1946].freeze
  OEMBED_URLS = [
    'https://www.youtube.com/watch?v=abc', 'https://youtu.be/abc', 'https://vimeo.com/12345',
    'https://x.com/user/status/99', 'https://open.spotify.com/track/123',
    'https://codepen.io/a/pen/b', 'https://example.com/nothing'
  ].freeze

  def verify_link_preview_ssrf(ref)
    assert_equal(ref['v4Private'], V4_SAMPLES.map { |ip| LP.private_ipv4?(ip) })
    assert_equal(ref['v6Private'], V6_SAMPLES.map { |ip| LP.private_ipv6?(ip) })
    assert_equal(ref['addrPrivate'], %w[127.0.0.1 ::1 93.184.216.34].map { |ip| LP.private_address?(ip) })
    verify_link_preview_hosts(ref)
  end

  def verify_link_preview_hosts(ref)
    assert_equal(ref['hostPrivate'], %w[localhost foo.local bar.internal example.com].map { |h| LP.private_host?(h) })
    assert_equal(ref['ipLiteral'], %w[127.0.0.1 [::1] example.com].map { |h| LP.ip_literal?(h) })
    verify_link_preview_dns(ref)
  end

  def verify_link_preview_dns(ref)
    dns = ->(_) { [{ address: '93.184.216.34' }] }
    assert_equal [ref['blockedPrivate'], ref['blockedPublic']],
                 [LP.host_blocked?('127.0.0.1', dns), LP.host_blocked?('example.com', dns)]
  end

  def verify_link_preview_fetch(ref)
    resolved = ['/images/hero.png', 'javascript:alert(1)', 'https://cdn.example.com/a.png'].map do |raw|
      LP.resolve_url(raw, 'https://example.com/article')
    end
    assert_equal ref['resolvedUrls'], resolved
    preview = LP.get_link_preview('https://example.com/old', fetch: link_preview_stub_fetch,
                                                             dns_lookup: ->(_) { [{ address: '93.184.216.34' }] })
    assert_equal ref['preview'], JSON.parse(JSON.generate(preview))
  end

  def link_preview_stub_fetch
    lambda do |url, _|
      return { status: 301, headers: { 'location' => '/article' }, body: '' } if url == 'https://example.com/old'

      { status: 200, headers: { 'content-type' => 'text/html; charset=utf-8' }, body: SAMPLE_HTML }
    end
  end

  def verify_link_preview_errors(expected)
    blocked = assert_raises(LP::Error) { LP.validate_url('http://127.0.0.1/secret', false) }
    proto = assert_raises(LP::Error) { LP.validate_url('ftp://example.com/file', false) }
    assert_equal expected['blocked'], { 'code' => blocked.code, 'message' => blocked.message }
    assert_equal expected['proto'], { 'code' => proto.code, 'message' => proto.message }
  end

  def fake_oembed_fetch
    lambda do |url, _init|
      return yt_oembed_response if url.start_with?('https://www.youtube.com/oembed')
      return blog_oembed_html if url == 'https://blog.example.com/post'

      discovered_oembed_json
    end
  end

  def blog_oembed_html
    html = '<html><head><link rel="alternate" type="application/json+oembed" href="/api/oembed.json" /></head></html>'
    { status: 200, headers: { 'content-type' => 'text/html' }, body: html }
  end

  def discovered_oembed_json
    body = JSON.generate({ type: 'rich', version: '1.0', title: 'Discovered Card',
                           html: '<p>Hello <a href="javascript:bad()">x</a></p>' })
    { status: 200, headers: { 'content-type' => 'application/json' }, body: }
  end

  def yt_oembed_response
    iframe = '<iframe src="https://www.youtube.com/embed/abc" width="640" height="360" onclick="evil()"></iframe>'
    body = JSON.generate({ type: 'video', version: '1.0', title: 'Demo Video', width: '640', height: 360,
                           html: "#{iframe}<script>alert(1)</script>" })
    { status: 200, headers: { 'content-type' => 'application/json' }, body: }
  end

  def verify_oembed_sanitize_and_fetch(ref)
    assert_equal ref['discovered'], OE.discover_oembed_url(SAMPLE_HTML, 'https://example.com/article')
    assert_equal ref['sanitized'], sanitize_oembed_samples
    verify_oembed_fetches(ref)
  end

  def sanitize_oembed_samples
    vimeo = '<iframe src="https://player.vimeo.com/video/1" width="640" onclick="x()"></iframe><script>evil()</script>'
    [vimeo, '<iframe src="javascript:alert(1)"></iframe>',
     '<a href="https://example.com" onmouseover="bad()">ok</a>'].map { |raw| OE.sanitize_html(raw) }
  end

  def verify_oembed_fetches(ref)
    yt = OE.oembed(OEMBED_URLS[0], fetch: fake_oembed_fetch, allow_private_networks: true, max_width: 640)
    disc = OE.oembed('https://blog.example.com/post', fetch: fake_oembed_fetch, allow_private_networks: true,
                                                      max_height: 400)
    assert_equal [ref['ytResult'], ref['discoveredResult']], JSON.parse(JSON.generate([yt, disc]))
  end
end

module UtilitiesExtraImapHelpers
  IMAP = Molecule::Utilities::Imap

  IMAP_BODY_TREE = {
    type: 'multipart/mixed',
    childNodes: [
      { type: 'multipart/alternative', childNodes: [
        { type: 'text/plain', size: 12, parameters: { charset: 'utf-8' } },
        { type: 'text/html', size: 24, parameters: { charset: 'utf-8' } }
      ].freeze }.freeze,
      { type: 'application/pdf', disposition: 'attachment',
        dispositionParameters: { filename: 'report.pdf' }.freeze, size: 2048 }.freeze
    ].freeze
  }.freeze

  def build_imap_body_tree = IMAP_BODY_TREE

  def build_imap_mock_driver(body_tree)
    sample = {
      uid: 42, flags: Set['\\Seen', '$Important'],
      envelope: { messageId: '<msg-42@example.com>', subject: 'Hello',
                  from: [{ name: 'Alice', address: 'alice@example.com' }],
                  to: [{ address: 'bob@example.com' }], date: Time.utc(2026, 4, 1, 12, 0, 0) },
      bodyStructure: body_tree, headers: "From: alice@example.com\r\nSubject: Hello\r\n\r\n"
    }
    UtilitiesExtraMockImapDriver.new(sample)
  end

  def verify_imap_parts(ref, tree)
    flat = IMAP.flatten_body_structure(tree)
    assert_equal ref['flatParts'], JSON.parse(JSON.generate(flat))
    classes = flat.map do |part|
      { 'part' => part[:part], 'text' => IMAP.classify_text_part(part), 'attach' => IMAP.attachment_part?(part) }
    end
    assert_equal ref['classifications'], classes
    assert_equal ref['hasAttachments'], IMAP.attachments?(tree)
  end

  def verify_imap_client(expected, tree)
    client = IMAP.connect_imap(
      { host: 'imap.example.com', port: 993, secure: true, auth: { user: 'u', pass: 'p' } },
      factory: ->(_) { build_imap_mock_driver(tree) }
    )
    payload = { folders: client.list_folders,
                messages: normalize_imap_messages(client.list_messages(folder: 'INBOX', limit: 10)),
                fullMsg: normalize_imap_full(client.fetch_message(42)) }
    client.disconnect
    assert_equal expected, JSON.parse(JSON.generate(payload))
  end

  def normalize_imap_messages(messages)
    messages.map { |msg| msg.merge(date: msg[:date].utc.iso8601(3)) }
  end

  def normalize_imap_full(full)
    atts = full[:attachments].map { |att| att.merge(content: att[:content].force_encoding('UTF-8')) }
    full.merge(date: full[:date].utc.iso8601(3), attachments: atts)
  end
end

class UtilitiesExtraMockImapDriver
  def initialize(sample)
    @sample = sample
  end

  def connect = nil
  def logout = nil
  def mailbox_open(_name) = nil
  def search(_query, **_opts) = [42]
  def fetch_all(_uids, _fields, **_opts) = [@sample]
  def fetch_one(_uid, _fields, **_opts) = @sample

  def list
    [{ path: 'INBOX', name: 'INBOX', delimiter: '/', flags: Set['\\HasNoChildren'], specialUse: '\\Inbox' }]
  end

  def download_many(_uid, _parts, **_opts)
    {
      '1.1.1' => { content: 'Hi Bob!'.b, meta: { contentType: 'text/plain', charset: 'utf-8' } },
      '1.1.2' => { content: '<p>Hi Bob!</p>'.b, meta: { contentType: 'text/html', charset: 'utf-8' } },
      '1.2' => { content: '%PDF-1.4'.b, meta: { contentType: 'application/pdf', filename: 'report.pdf' } }
    }
  end
end

class UtilitiesExtraTest < Minitest::Test
  include UtilitiesExtraFormulaHelpers
  include UtilitiesExtraQrOpenApiHelpers
  include UtilitiesExtraWebHelpers
  include UtilitiesExtraImapHelpers

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/utilities_extra.mjs'))
  raise 'Published utilities_extra reference unavailable' unless status.success?

  REF = JSON.parse(output)

  def test_formula_engine
    ref = REF['formulaEngine']
    verify_formula_primitives(ref)
    verify_formula_graph(ref)
    assert_equal ref['directEval'], FE.evaluate(FE.parse_formula('=10+2*3-4/2'), ->(_) {})
    verify_formula_sheet(ref)
  end

  def test_qr_code
    ref = REF['qrCode']
    assert_equal ref['contentTypes'], { 'svg' => QR::SVG_CONTENT_TYPE, 'png' => QR::PNG_CONTENT_TYPE }
    bad_err = assert_raises(ArgumentError) { QR.parse_color('bad-color') }.message
    assert_equal ref['colors'], [QR.parse_color('#f0a'), QR.parse_color('#112233'), bad_err]
    verify_qr_rendering(ref)
    verify_qr_handlers(ref)
  end

  def test_openapi
    ref = REF['openapi']
    paths = [OA.normalize_path('/items/:id'), OA.normalize_path('users/:userId/posts/:postId')]
    assert_equal ref['normalizePaths'], paths
    doc, post_op = build_openapi_fixture
    verify_openapi_doc(doc, ref)
    verify_openapi_validation(post_op, ref)
    verify_openapi_handler(doc, ref['handlerCapture'])
  end

  def verify_openapi_doc(doc, ref)
    resolved = JSON.parse(JSON.generate(OA.resolve_ref(doc, '#/components/schemas/Err')))
    assert_equal [ref['schemaChecks']['refResolved'], ref['doc']], [resolved, JSON.parse(JSON.generate(doc))]
  end

  def test_link_preview
    ref = REF['linkPreview']
    assert_equal ref['userAgent'], LP::DEFAULT_USER_AGENT
    verify_link_preview_ssrf(ref['ssrf'])
    parsed = JSON.parse(JSON.generate(LP.parse_html(SAMPLE_HTML, 'https://example.com/article')))
    assert_equal ref['parsed'], parsed
    verify_link_preview_fetch(ref)
    verify_link_preview_errors(ref['errors'])
  end

  def test_oembed
    ref = REF['oembed']
    assert_equal [ref['userAgent'], ref['providerCount']], [OE::DEFAULT_USER_AGENT, OE::BUILTIN_PROVIDERS.length]
    assert_equal(ref['matches'], OEMBED_URLS.map { |url| OE.find_provider(url)&.fetch(:name) })
    assert_equal ref['builtEndpoint'], build_first_oembed_endpoint
    verify_oembed_sanitize_and_fetch(ref)
  end

  def build_first_oembed_endpoint
    OE.build_provider_endpoint(OE.find_provider(OEMBED_URLS[0]), OEMBED_URLS[0], 640, 360)
  end

  def test_imap
    ref = REF['imap']
    raw = "From: Alice <alice@example.com>\r\nSubject: =?UTF-8?B?SGVsbG8gV29ybGQ=?=\r\n " \
          "folded line\r\nX-Custom: one\r\nX-Custom: two\r\n\r\n"
    assert_equal ref['headers'], IMAP.parse_headers(raw)
    tree = build_imap_body_tree
    verify_imap_parts(ref, tree)
    verify_imap_client(ref['client'], tree)
  end
end
