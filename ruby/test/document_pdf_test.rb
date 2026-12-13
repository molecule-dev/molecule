# frozen_string_literal: true

require 'base64'
require 'json'
require 'minitest/autorun'
require 'open3'
require 'socket'
require_relative '../lib/molecule/analytics'
require_relative '../lib/molecule/bond'
require_relative '../lib/molecule/http'
require_relative '../lib/molecule/providers/pdf/molecule'
require_relative '../lib/molecule/providers/pdf/pdfkit'
require_relative '../lib/molecule/providers/pdf/puppeteer'
require_relative '../lib/molecule/providers/screenshots/puppeteer'
require_relative '../lib/molecule/providers/document_text/pdfjs'
require_relative '../lib/molecule/providers/ocr/teleocr'
require_relative '../lib/molecule/providers/ocr/tesseract'
require_relative '../lib/molecule/providers/ocr/textract'

Molecule::Bond.unexpect_bond(:uptime)

# Shared fakes for PDF, screenshot, and OCR parity tests.
module DocumentPdfTestSupport
  # Deterministic Molecule::HTTP mock recording posted payloads.
  class MockHttp
    attr_reader :calls

    def initialize(replies)
      @replies = replies.dup
      @calls = []
    end

    def post(url, body = nil, **opts)
      @calls << { url:, method: 'POST', auth: opts[:headers]['authorization'], body: }
      reply = @replies.shift
      raw = reply[:body].is_a?(String) ? reply[:body] : JSON.generate(reply[:body])
      res = { status: reply[:status], data: raw, headers: {} }
      return res if reply[:status].between?(200, 299)

      raise Molecule::HTTP::Error.new("HTTP #{reply[:status]}", request: {}, response: res)
    end
  end

  # In-memory Puppeteer browser and page spy matching the Node reference harness.
  class MockPage
    def initialize(log, fire_requests:, scroll_height:)
      @log = log
      @fire_requests = fire_requests
      @scroll_height = scroll_height
      @listeners = []
    end

    define_method(:set_default_timeout) { |msec| @log << ['timeout', msec] }
    define_method(:set_viewport) { |viewport| @log << ['viewport', viewport] }
    define_method(:set_request_interception) { |flag| @log << ['intercept', flag] }

    def on(event, listener)
      @listeners << listener if event == 'request'
    end

    def off(event, listener)
      @listeners.delete(listener) if event == 'request'
    end

    def goto(url, **opts)
      @log << ['goto', url, opts]
      @fire_requests&.call(@listeners)
    end

    def set_content(html, **opts)
      @log << ['setContent', html, opts]
      @fire_requests&.call(@listeners)
    end

    def evaluate_scroll_height = @scroll_height.call

    def pdf(opts)
      @log << ['pdf', opts]
      '%PDF-1.4 mock'.b
    end

    def screenshot(opts)
      @log << ['screenshot', opts]
      [137, 80, 78, 71, 13, 10, 26, 10].pack('C*')
    end

    def close = @log << ['pageClose']
  end

  # In-memory Puppeteer browser spy.
  class MockBrowser
    def initialize(log, fire_requests:, scroll_height:)
      @log = log
      @fire_requests = fire_requests
      @scroll_height = scroll_height
      @connected = true
    end

    def connected? = @connected

    def new_page
      MockPage.new(@log, fire_requests: @fire_requests, scroll_height: @scroll_height)
    end

    def close
      @connected = false
      @log << ['browserClose']
    end
  end

  # Minimal single-request local HTTP server for Textract SigV4 wire checks.
  class LocalTextractServer
    FIRST_BLOCKS = [
      { BlockType: 'PAGE', Text: 'ignored' },
      { BlockType: 'LINE', Text: 'Line One', Confidence: 99.0 },
      { BlockType: 'WORD', Text: 'Line' },
      { BlockType: 'LINE', Text: 'Line Two', Confidence: 91.0 }
    ].freeze

    attr_reader :calls, :port

    def initialize
      @calls = []
      @server = TCPServer.new('127.0.0.1', 0)
      @port = @server.addr[1]
      @thread = Thread.new { serve_loop }
    end

    def close
      @thread.kill
      @server.close
    end

    private

    def serve_loop
      loop { handle_client(@server.accept) }
    end

    def handle_client(client)
      headers, body = read_http_request(client)
      @calls << build_call_record(headers, body)
      status, payload = response_for(@calls.length)
      write_http_response(client, status, payload)
    ensure
      client.close
    end

    def read_http_request(client)
      client.gets
      headers = {}
      while (line = client.gets) && !line.strip.empty?
        key, val = line.split(':', 2)
        headers[key.downcase] = val.strip
      end
      len = headers['content-length'].to_i
      [headers, len.positive? ? client.read(len) : '']
    end

    def build_call_record(headers, body)
      {
        target: headers['x-amz-target'], contentType: headers['content-type'],
        signed: headers['authorization'].to_s.start_with?('AWS4-HMAC-SHA256 '),
        body: body.empty? ? {} : JSON.parse(body, symbolize_names: true)
      }
    end

    def response_for(idx)
      return [200, { Blocks: FIRST_BLOCKS }] if idx == 1
      return [200, { Blocks: [{ BlockType: 'LINE', Text: 'NoConf' }] }] if idx == 2

      [400, { __type: 'InvalidParameterException', message: 'Bad image' }]
    end

    def write_http_response(client, status, payload)
      json = JSON.generate(payload)
      client.write("HTTP/1.1 #{status} OK\r\nContent-Type: application/x-amz-json-1.1\r\n" \
                   "Content-Length: #{json.bytesize}\r\nConnection: close\r\n\r\n#{json}")
    end
  end

  module_function

  def capture_service_error
    yield
    nil
  rescue Molecule::Providers::Pdf::MoleculeServiceError => e
    { message: e.message, status: e.status, errorKey: e.error_key }
  end

  def capture_message
    yield
    nil
  rescue StandardError => e
    e.message
  end

  def make_launcher(log, fire_requests: nil, scroll_height: -> { 800 })
    lambda do |opts|
      log << ['launch', opts]
      MockBrowser.new(log, fire_requests:, scroll_height:)
    end
  end

  def make_request_firer(results)
    urls = ['data:text/plain,ok', 'blob:https://example.com/1', 'about:blank',
            'http://127.0.0.1/secret', 'file:///etc/passwd']
    ->(listeners) { urls.each { |url| fire_one_request(url, listeners, results) } }
  end

  def fire_one_request(url, listeners, results)
    action = nil
    req = Struct.new(:url).new(url)
    req.define_singleton_method(:continue) { action = 'continue' }
    req.define_singleton_method(:abort) { |reason| action = "abort:#{reason}" }
    listeners.each { |listener| listener.call(req) }
    results << [url, action]
  end

  def mock_ai(calls, events)
    obj = Object.new
    obj.define_singleton_method(:chat) do |params|
      calls << params
      events
    end
    obj
  end

  def mock_analytics(tracked)
    obj = Object.new
    obj.define_singleton_method(:track) { |**ev| tracked << ev }
    obj
  end
end

# Verification helpers for pdf-molecule and pdf-pdfkit parity tests.
module PdfProviderVerifiers
  private

  def verify_pdf_molecule_urls(ref)
    actual = ref[:urlErrors].map do |url, _|
      [url, DocumentPdfTestSupport.capture_message do
        Molecule::Providers::Pdf.create_molecule_provider(apiKey: 'k', servicesUrl: url)
      end]
    end
    assert_equal ref[:urlErrors], actual
    ref[:okUrls].each { |url| assert Molecule::Providers::Pdf.create_molecule_provider(apiKey: 'k', servicesUrl: url) }
  end

  def verify_pdf_molecule_http(ref)
    mock = DocumentPdfTestSupport::MockHttp.new(molecule_http_replies(Base64.strict_encode64(DocumentPdfTest::PDF1)))
    Molecule::HTTP.client = mock
    prov = Molecule::Providers::Pdf.create_molecule_provider(apiKey: 'mk_test', servicesUrl: 'https://api.test/v1/')
    verify_pdf_molecule_happy(prov, ref)
    errs = Array.new(6) { DocumentPdfTestSupport.capture_service_error { prov.from_html('<p>Err</p>') } }
    assert_equal ref[:calls], mock.calls
    assert_equal ref[:httpErrors], errs
  end

  def verify_pdf_molecule_happy(prov, ref)
    assert_equal ref[:fromHtmlLen], prov.from_html('<p>Hi</p>', format: 'A4').bytesize
    assert_equal ref[:mergedLen], prov.merge([DocumentPdfTest::PDF1, DocumentPdfTest::PDF2]).bytesize
    assert_equal ref[:wmLen], prov.add_watermark(DocumentPdfTest::PDF1, 'DRAFT', opacity: 0.2).bytesize
  end

  def molecule_http_replies(b64)
    ok = { status: 200, body: { data: b64, mimeType: 'application/pdf', pageCount: 1, bytes: DocumentPdfTest::PDF1.bytesize } }
    [ok, ok.merge(body: ok[:body].merge(pageCount: 2)), ok,
     { status: 401, body: { error: 'bad key', errorKey: 'auth.bad' } },
     { status: 402, body: { error: 'quota' } }, { status: 413, body: { error: 'huge' } },
     { status: 429, body: { error: 'slow' } }, { status: 503, body: { error: 'paused' } },
     { status: 502, body: 'not json' }]
  end

  def verify_pdf_molecule_validation(ref)
    prov = Molecule::Providers::Pdf.create_molecule_provider(apiKey: 'mk_test', servicesUrl: 'https://api.test/v1/')
    no_key = Molecule::Providers::Pdf.create_molecule_provider(apiKey: '', servicesUrl: 'https://api.test/v1')
    assert_equal ref[:validationErrors], molecule_validation_cases(prov, no_key)
    assert_equal ref[:localPageCount], prov.get_page_count(DocumentPdfTest::MERGED)
    meta = prov.get_metadata(DocumentPdfTest::PDF1)
    assert_equal ref[:localMeta],
                 { pageCount: meta[:pageCount], creator: meta[:creator], hasDate: meta[:creationDate].is_a?(Time) }
  end

  def molecule_validation_cases(prov, no_key)
    specs = molecule_html_merge_specs(prov) + molecule_wm_key_specs(prov, no_key)
    specs.map { |lbl, fn| [lbl, DocumentPdfTestSupport.capture_service_error(&fn)] }
  end

  def molecule_html_merge_specs(prov)
    many = Array.new(21, DocumentPdfTest::PDF1)
    [['empty_html', -> { prov.from_html('') }], ['from_template', -> { prov.from_template('<p>{{a}}</p>', { a: 1 }) }],
     ['empty_merge', -> { prov.merge([]) }], ['too_many_merge', -> { prov.merge(many) }],
     ['empty_merge_entry', -> { prov.merge([''.b]) }]]
  end

  def molecule_wm_key_specs(prov, no_key)
    pdf1 = DocumentPdfTest::PDF1
    [['empty_wm_pdf', -> { prov.add_watermark(''.b, 'X') }], ['blank_wm_text', -> { prov.add_watermark(pdf1, '   ') }],
     ['long_wm_text', -> { prov.add_watermark(pdf1, 'a' * 201) }], ['no_key', -> { no_key.from_html('<p>x</p>') }]]
  end

  def verify_pdfkit_outputs(provider, ref, bufs)
    verify_pdfkit_counts(provider, ref, bufs)
    verify_pdfkit_meta_and_text(provider, ref, bufs)
  end

  def verify_pdfkit_counts(provider, ref, bufs)
    custom = Molecule::Providers::Pdf.create_pdfkit_provider(
      defaultFont: 'Times-Roman', defaultFontSize: 14, lineHeight: 1.5,
      templateOpenDelimiter: '<%', templateCloseDelimiter: '%>'
    )
    c_buf = custom.from_template('<h2>Hello <% name %></h2><hr/><ol><li>A</li><li>B</li></ol>', { name: 'Bob & Co' },
                                 format: 'Letter', landscape: true,
                                 margin: { top: '1in', bottom: '1cm', left: '10mm', right: '20px' })
    assert_equal [ref[:pageCount1], ref[:pageCountMerged], ref[:pageCountWm], ref[:pageCountCustom]],
                 [provider.get_page_count(bufs[0]), provider.get_page_count(bufs[1]),
                  provider.get_page_count(bufs[2]), custom.get_page_count(c_buf)]
  end

  def verify_pdfkit_meta_and_text(provider, ref, bufs)
    meta = provider.get_metadata(DocumentPdfTest::PDF1)
    assert_equal ref[:meta1],
                 { pageCount: meta[:pageCount], creator: meta[:creator], hasDate: meta[:creationDate].is_a?(Time) }
    doc_text = Molecule::Providers::DocumentText.create_provider
    assert_includes doc_text.extract(data: bufs[1])[:text], '<Alice>'
    assert_includes doc_text.extract(data: bufs[2])[:text], 'CONFIDENTIAL'
  end
end

# Verification helpers for Puppeteer PDF, screenshots, and pdfjs parity tests.
module BrowserAndPdfjsVerifiers
  private

  def run_pdf_puppeteer_calls(provider, log, firer)
    provider.from_html('<b>Hi</b>', format: 'Letter', landscape: true, margin: { top: '10mm' },
                                    headerTemplate: '<span>H</span>', printBackground: true, scale: 0.9)
    provider.from_template('<p>{{x}}</p>', { x: '<img src=x>' })
    priv = Molecule::Providers::Pdf.create_puppeteer_provider(
      reuseBrowser: false, allowPrivateNetworks: true,
      launcher: DocumentPdfTestSupport.make_launcher(log, fire_requests: firer)
    )
    priv.from_html('<p>Priv</p>')
  end

  def verify_pdf_puppeteer_raster(provider, ref)
    pngs = provider.to_images(DocumentPdfTest::MERGED, dpi: 72, format: 'png', pages: [2, 99, 1])
    jpegs = provider.to_images(DocumentPdfTest::PDF1, dpi: 72, format: 'jpeg', quality: 75)
    assert_equal [ref[:pngCount], ref[:jpegCount]], [pngs.length, jpegs.length]
    assert_equal(ref[:pngDims], pngs.map { |buf| Molecule::Providers::Screenshots.image_dimensions(buf) })
    assert_equal(ref[:jpegDims], jpegs.map { |buf| Molecule::Providers::Screenshots.image_dimensions(buf) })
    verify_pdf_puppeteer_raster_errors(provider, ref)
  end

  def verify_pdf_puppeteer_raster_errors(provider, ref)
    specs = [['low_dpi', { dpi: 0 }], ['high_dpi', { dpi: 1201 }], ['bad_q', { format: 'jpeg', quality: 101 }]]
    errs = specs.map { |lbl, opt| [lbl, DocumentPdfTestSupport.capture_message { provider.to_images(DocumentPdfTest::PDF1, opt) }] }
    assert_equal ref[:rasterErrors], errs
    assert_equal ref[:mergedPages], provider.get_page_count(provider.merge([DocumentPdfTest::PDF1, DocumentPdfTest::PDF2]))
  end

  def verify_screenshots_happy(log)
    prov = Molecule::Providers::Screenshots.create_provider(
      timeout: 4000, reuseBrowser: false, allowPrivateNetworks: true,
      launcher: DocumentPdfTestSupport.make_launcher(log, scroll_height: -> { 1500 })
    )
    prov.capture({ html: '<h1>Shot</h1>' }, width: 800, height: 600, fullPage: true, format: 'jpeg', quality: 70)
    prov.capture({ url: 'http://127.0.0.1:8080/page' }, width: 640, height: 480, scale: 2, format: 'png')
  end

  def verify_screenshots_errors(log, ref)
    tall = Molecule::Providers::Screenshots.create_provider(
      timeout: 4000, reuseBrowser: false, allowPrivateNetworks: true,
      launcher: DocumentPdfTestSupport.make_launcher(log, scroll_height: -> { 25_000 })
    )
    strict = Molecule::Providers::Screenshots.create_provider(timeout: 4000,
                                                              launcher: DocumentPdfTestSupport.make_launcher(log))
    actual = screenshot_error_cases(strict, tall).map { |lbl, fn| [lbl, DocumentPdfTestSupport.capture_message(&fn)] }
    assert_equal ref[:errs], actual
  end

  def screenshot_error_cases(strict, tall)
    screenshot_source_errors(strict) + screenshot_option_errors(strict, tall)
  end

  def screenshot_source_errors(strict)
    [
      ['both', -> { strict.capture({ url: 'https://example.com', html: '<p>x</p>' }) }],
      ['neither', -> { strict.capture({}) }], ['empty_html', -> { strict.capture({ html: '' }) }],
      ['bad_url', -> { strict.capture({ url: 'ftp://example.com' }) }],
      ['bad_width', -> { strict.capture({ html: '<p>x</p>' }, width: 10) }],
      ['bad_height', -> { strict.capture({ html: '<p>x</p>' }, height: 5000) }],
      ['bad_scale', -> { strict.capture({ html: '<p>x</p>' }, scale: 4) }]
    ]
  end

  def screenshot_option_errors(strict, tall)
    [
      ['bad_format', -> { strict.capture({ html: '<p>x</p>' }, format: 'gif') }],
      ['bad_quality', -> { strict.capture({ html: '<p>x</p>' }, quality: 0) }],
      ['bad_fullpage', -> { strict.capture({ html: '<p>x</p>' }, fullPage: 'yes') }],
      ['bad_delay', -> { strict.capture({ html: '<p>x</p>' }, delayMs: 6000) }],
      ['budget', -> { strict.capture({ html: '<p>x</p>' }, width: 3840, height: 3840, scale: 3) }],
      ['private_url', -> { strict.capture({ url: 'http://127.0.0.1/admin' }) }],
      ['fullpage_budget',
       -> { tall.capture({ html: '<p>tall</p>' }, width: 2000, height: 800, scale: 2, fullPage: true) }]
    ]
  end

  def verify_screenshots_dimensions(ref)
    assert_equal ref[:dimsPng], Molecule::Providers::Screenshots.image_dimensions(Base64.decode64(ref[:samplePngB64]))
    assert_equal ref[:dimsJpg], Molecule::Providers::Screenshots.image_dimensions(Base64.decode64(ref[:sampleJpgB64]))
    assert_nil Molecule::Providers::Screenshots.image_dimensions('not an image')
  end
end

# Verification helpers for pdfjs document-text extraction parity tests.
module PdfjsVerifiers
  private

  def verify_pdfjs_extractions(provider, ref)
    verify_pdfjs_primary(provider, ref)
    verify_pdfjs_limits(provider, ref)
  end

  def verify_pdfjs_primary(provider, ref)
    res1 = provider.extract(data: DocumentPdfTest::PDF1)
    assert_equal [ref[:r1][:pageCount], ref[:r1][:info]], [res1[:pageCount], res1[:info]]
    assert_equal compact_ws(ref[:r1][:text]), compact_ws(res1[:text])
    verify_pdfjs_merged(provider, ref)
  end

  def verify_pdfjs_merged(provider, ref)
    assert_equal ref[:rMerged][:pageCount], provider.extract(data: DocumentPdfTest::MERGED)[:pageCount]
  end

  def compact_ws(text) = text.gsub(/\s+/, ' ').strip

  def verify_pdfjs_limits(provider, ref)
    max1 = provider.extract({ data: DocumentPdfTest::MERGED }, maxPages: 1)
    no_pages = provider.extract({ data: DocumentPdfTest::MERGED }, includePages: false)
    assert_equal [ref[:rMax1][:pagesOmitted], [], ref[:rNoPages][:pagesOmitted]],
                 [max1[:pagesOmitted], no_pages[:pages], no_pages[:pagesOmitted]]
    trunc = Molecule::Providers::DocumentText.create_provider(maxTextChars: 10).extract(data: DocumentPdfTest::PDF1)
    assert_equal [true, 10], [trunc[:truncated], trunc[:text].length]
  end

  def verify_pdfjs_errors(provider, ref)
    pdf1 = DocumentPdfTest::PDF1
    cases = [
      ['empty_data', -> { provider.extract(data: ''.b) }],
      ['empty_pw', -> { provider.extract(data: pdf1, password: '') }],
      ['long_pw', -> { provider.extract(data: pdf1, password: 'x' * 257) }],
      ['bad_max_pages', -> { provider.extract({ data: pdf1 }, maxPages: 0) }],
      ['bad_include', -> { provider.extract({ data: pdf1 }, includePages: 'yes') }]
    ]
    assert_equal(ref[:errs], cases.map { |lbl, fn| [lbl, DocumentPdfTestSupport.capture_message(&fn)] })
  end
end

# Verification helpers for TeleOCR, Tesseract, and Textract parity tests.
module OcrProviderVerifiers
  private

  def verify_teleocr_defaults(ref)
    defs = ref[:defaults]
    ocr = Molecule::Providers::Ocr
    assert_equal [defs[:model], defs[:maxTokens], defs[:system]],
                 [ocr::DEFAULT_TELEOCR_MODEL, ocr::DEFAULT_TELEOCR_MAX_OUTPUT_TOKENS, ocr::TELEOCR_SYSTEM_PROMPT]
    assert_equal [defs[:prompts], defs[:layoutSize], defs[:otslTokens]],
                 [ocr::TELEOCR_PROMPTS, ocr::TELEOCR_LAYOUT_IMAGE_SIZE, ocr::Otsl::OTSL_TOKENS]
  end

  def verify_teleocr_calls(ref)
    ai_calls = []
    events = [{ type: 'text', content: '  Hello ' }, { type: 'text', content: 'TeleOCR  ' },
              { type: 'done', usage: { inputTokens: 10, outputTokens: 12 } }]
    prov = Molecule::Providers::Ocr.create_teleocr_provider(ai: DocumentPdfTestSupport.mock_ai(ai_calls, events))
    assert_equal ref[:res], prov.recognize(data: 'img-bytes', mimeType: 'image/png')
    verify_teleocr_trunc_error(ai_calls, ref)
    verify_teleocr_model_error(ai_calls, ref)
    assert_equal ref[:aiCalls], ai_calls
  end

  def verify_teleocr_trunc_error(ai_calls, ref)
    events = [{ type: 'text', content: 'partial ' }, { type: 'usage', usage: { inputTokens: 1, outputTokens: 5 } }]
    prov = Molecule::Providers::Ocr.create_teleocr_provider(
      ai: DocumentPdfTestSupport.mock_ai(ai_calls, events), maxOutputTokens: 5, model: 'custom/tele'
    )
    err = assert_raises(Molecule::Providers::Ocr::TeleOcrTruncatedError) { prov.recognize(data: 'x', mimeType: 'image/jpeg') }
    assert_equal ref[:truncErr], { name: 'TeleOcrTruncatedError', message: err.message, partialText: err.partial_text,
                                   maxOutputTokens: err.max_output_tokens }
  end

  def verify_teleocr_model_error(ai_calls, ref)
    prov = Molecule::Providers::Ocr.create_teleocr_provider(
      ai: DocumentPdfTestSupport.mock_ai(ai_calls, [{ type: 'error', message: 'OOM', errorKey: 'ai.oom' }])
    )
    err = assert_raises(Molecule::Providers::Ocr::TeleOcrModelError) { prov.recognize(data: 'x', mimeType: 'image/png') }
    assert_equal ref[:modelErr], { message: err.message, errorKey: err.error_key }
  end

  def verify_teleocr_otsl(ref)
    assert_equal(ref[:otslCases], ref[:otslCases].map do |src, _|
      [src, Molecule::Providers::Ocr.convert_otsl_to_html(src)]
    end)
    assert_equal(ref[:formulaCases], ref[:formulaCases].map do |src, _|
      [src, Molecule::Providers::Ocr.format_formula(src)]
    end)
  end

  def build_tess_factory(log)
    fail_once = true
    lambda do |lang, oem, opts|
      log << ['create', lang, oem, opts]
      if fail_once && lang == 'fail_once'
        fail_once = false
        raise 'transient download failure'
      end
      build_tess_worker(log, lang)
    end
  end

  def build_tess_worker(log, lang)
    worker = Object.new
    worker.define_singleton_method(:recognize) do |buf|
      log << ['recognize', lang, buf.bytesize]
      lang == 'no_conf' ? { data: { text: 'plain' } } : { data: { text: "hello #{lang}", confidence: 87.5 } }
    end
    worker.define_singleton_method(:terminate) do
      log << ['terminate', lang]
      raise 'already dead' if lang == 'bad_term'
    end
    worker
  end

  def verify_tesseract_flow(provider, log, ref)
    assert_equal [ref[:r1], ref[:r2], ref[:r3]],
                 [provider.recognize(data: 'abc', mimeType: 'image/png'),
                  provider.recognize(data: 'defg', mimeType: 'image/png'),
                  provider.recognize({ data: 'hi', mimeType: 'image/png' }, language: 'no_conf')]
    verify_tesseract_retry_and_dispose(provider, log, ref)
  end

  def verify_tesseract_retry_and_dispose(provider, log, ref)
    assert_equal(ref[:retryErr], DocumentPdfTestSupport.capture_message do
      provider.recognize({ data: 'x', mimeType: 'image/png' }, language: 'fail_once')
    end)
    assert_equal ref[:rRetry], provider.recognize({ data: 'x', mimeType: 'image/png' }, language: 'fail_once')
    provider.recognize({ data: 'x', mimeType: 'image/png' }, language: 'bad_term')
    provider.dispose
    assert_equal ref[:log], log
  end

  def verify_tesseract_bad_langs(provider, ref)
    actual = ref[:badLangs].map do |lang, _|
      [lang, DocumentPdfTestSupport.capture_message do
        provider.recognize({ data: 'x', mimeType: 'image/png' }, language: lang)
      end]
    end
    assert_equal ref[:badLangs], actual
  end
end

# Verification helpers for AWS Textract OCR parity tests.
module TextractVerifiers
  private

  def verify_textract_flow(server, tracked, ref)
    prov = build_textract_provider(server)
    assert_equal [ref[:ok1], ref[:ok2]],
                 [prov.recognize(data: 'pngbytes', mimeType: 'image/png'),
                  prov.recognize(data: 'jpgbytes', mimeType: 'image/jpg')]
    err = DocumentPdfTestSupport.capture_message { prov.recognize(data: 'bad', mimeType: 'image/jpeg') }
    assert_equal ref[:failErr], err
    assert_equal [ref[:wireCalls], ref[:trackedCount]], [server.calls, tracked.length]
    verify_textract_validation(prov, ref)
  end

  def build_textract_provider(server)
    Molecule::Providers::Ocr.create_textract_provider(
      region: 'us-west-2', endpoint: "http://127.0.0.1:#{server.port}",
      credentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }
    )
  end

  def verify_textract_validation(provider, ref)
    cases = [['bad_mime', { data: 'x', mimeType: 'image/webp' }],
             ['oversize', { data: "\0" * ((5 * 1024 * 1024) + (512 * 1024)), mimeType: 'image/png' }]]
    assert_equal(ref[:validationErrs], cases.map do |lbl, inp|
      [lbl, DocumentPdfTestSupport.capture_message do
        provider.recognize(inp)
      end]
    end)
    assert_equal ref[:regions], [Molecule::Providers::Ocr.resolve_region(region: 'eu-west-1'),
                                 Molecule::Providers::Ocr.resolve_region({})]
  end
end

class DocumentPdfTest < Minitest::Test
  include PdfProviderVerifiers
  include BrowserAndPdfjsVerifiers
  include PdfjsVerifiers
  include OcrProviderVerifiers
  include TextractVerifiers

  Pdf = Molecule::Providers::Pdf
  Shots = Molecule::Providers::Screenshots
  DocText = Molecule::Providers::DocumentText
  Ocr = Molecule::Providers::Ocr
  Support = DocumentPdfTestSupport

  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/document_pdf.mjs'))
  raise 'Published document/PDF/OCR reference script failed' unless status.success?

  REF = JSON.parse(raw.force_encoding('UTF-8'), symbolize_names: true)
  PDF1 = Base64.decode64(REF.dig(:pdfPdfkit, :pdf1B64))
  PDF2 = Base64.decode64(REF.dig(:pdfPdfkit, :pdf2B64))
  MERGED = Base64.decode64(REF.dig(:pdfPdfkit, :mergedB64))

  def teardown
    Molecule::Bond.reset
    Molecule::Analytics.reset_failure_throttle
  end

  def test_pdf_molecule
    ref = REF.fetch(:pdfMolecule)
    assert_equal ref[:defaultUrl], Pdf::DEFAULT_SERVICES_URL
    assert_equal ref[:limits], Pdf::PDF_SERVICE_LIMITS
    verify_pdf_molecule_urls(ref)
    verify_pdf_molecule_http(ref)
    verify_pdf_molecule_validation(ref)
  end

  def test_pdf_pdfkit
    ref = REF.fetch(:pdfPdfkit)
    pk = Pdf.create_pdfkit_provider(defaultFont: 'Helvetica', defaultFontSize: 12)
    b1 = pk.from_html('<h1>Invoice #1</h1><p>Hello <b>World</b> &amp; friends</p><ul><li>One</li><li>Two</li></ul>')
    b2 = pk.from_template('<p>Hi {{user.name}} &lt;ok&gt;</p>', { user: { name: '<Alice>' } })
    merged = pk.merge([b1, b2])
    wm = pk.add_watermark(b1, 'CONFIDENTIAL', fontSize: 36, rotation: -30, opacity: 0.25, color: '#ff0000')
    verify_pdfkit_outputs(pk, ref, [b1, merged, wm])
  end

  def test_pdf_puppeteer
    ref = REF.fetch(:pdfPuppeteer)
    log = []
    req_results = []
    firer = Support.make_request_firer(req_results)
    p1 = Pdf.create_puppeteer_provider(timeout: 5000, reuseBrowser: true,
                                       launcher: Support.make_launcher(log, fire_requests: firer))
    run_pdf_puppeteer_calls(p1, log, firer)
    assert_equal ref[:log], log
    assert_equal ref[:reqResults], req_results
    verify_pdf_puppeteer_raster(p1, ref)
  end

  def test_screenshots_puppeteer
    ref = REF.fetch(:screenshotsPuppeteer)
    assert_equal ref[:limits], Shots::SCREENSHOT_LIMITS
    log = []
    verify_screenshots_happy(log)
    verify_screenshots_errors(log, ref)
    assert_equal ref[:log], log
    verify_screenshots_dimensions(ref)
  end

  def test_document_text_pdfjs
    ref = REF.fetch(:documentTextPdfjs)
    assert_equal ref[:limits], DocText::DOCUMENT_TEXT_LIMITS
    dp = DocText.create_provider
    verify_pdfjs_extractions(dp, ref)
    verify_pdfjs_errors(dp, ref)
  end

  def test_ocr_teleocr
    ref = REF.fetch(:ocrTeleocr)
    verify_teleocr_defaults(ref)
    verify_teleocr_calls(ref)
    verify_teleocr_otsl(ref)
  end

  def test_ocr_tesseract
    ref = REF.fetch(:ocrTesseract)
    log = []
    tp = Ocr.create_tesseract_provider(language: 'eng', langPath: '/tess', cachePath: '/cache', gzip: false,
                                       worker_factory: build_tess_factory(log))
    verify_tesseract_flow(tp, log, ref)
    verify_tesseract_bad_langs(tp, ref)
  end

  def test_ocr_textract
    ref = REF.fetch(:ocrTextract)
    tracked = []
    Molecule::Analytics.provider = Support.mock_analytics(tracked)
    server = Support::LocalTextractServer.new
    verify_textract_flow(server, tracked, ref)
  ensure
    server&.close
  end
end
