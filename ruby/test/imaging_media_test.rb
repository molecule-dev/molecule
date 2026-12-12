# frozen_string_literal: true

require 'base64'
require 'fileutils'
require 'json'
require 'minitest/autorun'
require 'open3'
require 'socket'
require 'tmpdir'
require_relative '../lib/molecule/bond'
require_relative '../lib/molecule/providers/imaging/sharp'
require_relative '../lib/molecule/providers/imaging/jimp'
require_relative '../lib/molecule/providers/imaging/compositor_handler'
require_relative '../lib/molecule/providers/imaging/canvas_handler'
require_relative '../lib/molecule/providers/templating/handlebars'
require_relative '../lib/molecule/providers/templating/mjml'
require_relative '../lib/molecule/providers/web_content/readability'
require_relative '../lib/molecule/providers/media_streaming/hls'

# Shared test helpers for imaging, canvas, templating, readability, and HLS parity tests.
module ImagingMediaSupport
  # Lightweight response recorder for framework-neutral HTTP handlers.
  class MockResponse
    attr_reader :headers, :status, :json, :buf_len

    def initialize
      @headers = {}
      @status = nil
      @json = nil
      @buf_len = nil
    end

    def set_header(key, val) = @headers[key] = val
    define_method(:set_status) { |code| @status = code }
    def send_buffer(buf) = @buf_len = buf.bytesize
    def send_json(payload) = @json = payload
  end

  # Spy Canvas2D context recording every call in order for canvas-render parity.
  class SpyCanvas2D
    PROP_MAP = {
      fill_style: 'fillStyle', stroke_style: 'strokeStyle', line_width: 'lineWidth',
      global_alpha: 'globalAlpha', font: 'font', text_align: 'textAlign', text_baseline: 'textBaseline'
    }.freeze

    def initialize(log) = @log = log

    PROP_MAP.each { |meth, label| define_method(:"#{meth}=") { |val| @log << [label, val] } }
    def save = @log << ['save']
    def restore = @log << ['restore']
    def translate(pos_x, pos_y) = @log << ['translate', pos_x, pos_y]
    def rotate(angle) = @log << ['rotate', (angle * 1e6).round / 1e6]
    def scale(scale_x, scale_y) = @log << ['scale', scale_x, scale_y]
    def begin_path = @log << ['beginPath']
    def close_path = @log << ['closePath']
    def rect(pos_x, pos_y, width, height) = @log << ['rect', pos_x, pos_y, width, height]
    def move_to(pos_x, pos_y) = @log << ['moveTo', pos_x, pos_y]
    def line_to(pos_x, pos_y) = @log << ['lineTo', pos_x, pos_y]
    def fill = @log << ['fill']
    def stroke = @log << ['stroke']
    def fill_text(text, pos_x, pos_y) = @log << ['fillText', text, pos_x, pos_y]
    def stroke_text(text, pos_x, pos_y) = @log << ['strokeText', text, pos_x, pos_y]
    def fill_rect(pos_x, pos_y, width, height) = @log << ['fillRect', pos_x, pos_y, width, height]
    def draw_image(_img, pos_x, pos_y, width, height) = @log << ['drawImage', 'object', pos_x, pos_y, width, height]

    def ellipse(center_x, center_y, rad_x, rad_y, *angles)
      rot, start_a, end_a = angles
      @log << ['ellipse', center_x, center_y, rad_x, rad_y, rot, start_a, (end_a * 1e6).round / 1e6]
    end
  end

  # Local HTTP server serving redirect, article, and oversized body routes for readability tests.
  class LocalReadabilityServer
    attr_reader :port

    def initialize(article_html)
      @article_html = article_html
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
      loop { handle(@server.accept) }
    end

    def handle(client)
      path = client.gets.to_s.split[1]
      while (line = client.gets) && !line.strip.empty?; end
      respond(client, path)
    ensure
      client.close
    end

    def respond(client, path)
      return write_redirect(client) if path == '/old'

      body, ctype = path == '/huge' ? ['x' * 2048, 'text/html'] : [@article_html, 'text/html; charset=utf-8']
      client.write("HTTP/1.1 200 OK\r\nContent-Type: #{ctype}\r\n" \
                   "Content-Length: #{body.bytesize}\r\nConnection: close\r\n\r\n#{body}")
    end

    def write_redirect(client)
      client.write("HTTP/1.1 302 Found\r\nLocation: /new\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
    end
  end

  module_function

  def capture_message
    yield
    nil
  rescue StandardError => e
    e.message
  end

  def stub_raster_codec
    obj = Object.new
    obj.define_singleton_method(:decode) { |buf| { data: buf.b.dup, width: 2, height: 2 } }
    obj.define_singleton_method(:encode) do |raw, fmt, quality = nil|
      JSON.generate(fmt:, q: quality, w: raw[:width], h: raw[:height], px: raw[:data].bytes)
    end
    obj.define_singleton_method(:resize_raw) do |_raw, width, height|
      { data: ("\x2A".b * (width * height * 4)), width:, height: }
    end
    obj
  end

  def spy_canvas_module(log)
    harness = self
    mod = Object.new
    mod.define_singleton_method(:create_canvas) { |width, height| harness.send(:build_spy_canvas, log, width, height) }
    mod.define_singleton_method(:load_image) { |_src| { loaded: 'string' } }
    mod
  end

  def build_spy_canvas(log, width, height)
    log << ['create', width, height]
    ctx = SpyCanvas2D.new(log)
    canvas = Object.new
    canvas.define_singleton_method(:get_context) { |_kind| ctx }
    canvas.define_singleton_method(:to_buffer) { |_mime| 'PNG'.b }
    canvas
  end
end

# Verification helpers for image-sharp and image-jimp parity tests.
module ImageCodecVerifiers
  private

  def dims_of(provider, bytes)
    meta = provider.get_metadata(bytes)
    [meta[:width], meta[:height]]
  end

  def verify_sharp_transforms(sharp, ref)
    png = ImagingMediaTest::SAMPLE_PNG
    verify_sharp_resizes(sharp, png, ref)
    ops = [sharp.crop(png, left: 2, top: 1, width: 4, height: 3), sharp.thumbnail(png, 4),
           sharp.rotate(png, angle: 90), sharp.flip(png), sharp.flop(png)]
    assert_equal([ref[:cropped], ref[:thumb], ref[:rot90], ref[:flipped], ref[:flopped]],
                 ops.map { |buf| dims_of(sharp, buf) })
  end

  def verify_sharp_resizes(sharp, png, ref)
    actual = [
      dims_of(sharp, sharp.resize(png, width: 4, height: 4, fit: 'cover')),
      dims_of(sharp, sharp.resize(png, width: 12, height: 4, fit: 'fill')),
      dims_of(sharp, sharp.resize(png, width: 10, height: 10, fit: 'contain', background: '#ffffff')),
      dims_of(sharp, sharp.resize(png, width: 20, height: 20, withoutEnlargement: true))
    ]
    assert_equal [ref[:resizedCover], ref[:resizedFill], ref[:resizedContain], ref[:resizedNoEnlarge]], actual
  end

  def verify_sharp_formats(sharp, ref)
    png = ImagingMediaTest::SAMPLE_PNG
    actual = %w[png jpeg webp gif tiff].to_h do |fmt|
      meta = sharp.get_metadata(sharp.convert(png, fmt, 80))
      [fmt.to_sym, { width: meta[:width], height: meta[:height], format: meta[:format] }]
    end
    assert_equal ref[:formats], actual
    opt = sharp.get_metadata(sharp.optimize(png, format: 'jpeg', quality: 75))
    assert_equal ref[:optJpg], [opt[:width], opt[:height], opt[:format]]
  end

  def verify_jimp_transforms(jimp, ref)
    expected = ref.values_at(:rW, :rWH, :cropM, :thumbM, :rotM, :flipM, :flopM)
    assert_equal(expected, jimp_transform_outputs(jimp).map { |buf| dims_of(jimp, buf) })
  end

  def jimp_transform_outputs(jimp)
    png = ImagingMediaTest::SAMPLE_PNG
    [jimp.resize(png, width: 4), jimp.resize(png, width: 6, height: 4),
     jimp.crop(png, left: 1, top: 1, width: 4, height: 3), jimp.thumbnail(png, 4),
     jimp.rotate(png, angle: 90), jimp.flip(png), jimp.flop(png)]
  end

  def verify_jimp_formats_and_errors(jimp, ref)
    png = ImagingMediaTest::SAMPLE_PNG
    actual = %w[png jpeg gif tiff].to_h { |fmt| [fmt.to_sym, meta_triple(jimp, jimp.convert(png, fmt, 75))] }
    assert_equal ref[:fmts], actual
    assert_equal ref[:optM], meta_triple(jimp, jimp.optimize(png, format: 'jpeg', quality: 70))
    verify_jimp_rejections(jimp, png, ref)
  end

  def meta_triple(provider, buf)
    meta = provider.get_metadata(buf)
    [meta[:width], meta[:height], meta[:format]]
  end

  def verify_jimp_rejections(jimp, png, ref)
    avif = [0, 0, 0, 16, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0, 0, 0, 0].pack('C*')
    specs = [
      ['out_webp', -> { jimp.convert(png, 'webp') }], ['out_avif', -> { jimp.optimize(png, format: 'avif') }],
      ['in_webp', -> { jimp.get_metadata(ImagingMediaTest::SAMPLE_WEBP) }],
      ['in_avif', -> { jimp.resize(avif, width: 4) }]
    ]
    assert_equal(ref[:errs], specs.map { |lbl, fn| [lbl, ImagingMediaSupport.capture_message(&fn)] })
  end
end

# Verification helpers for image-compositor and canvas-render parity tests.
module CompositorCanvasVerifiers
  private

  def verify_compositor_primitives(ref)
    colors = ref[:colors].map { |str, _| [str, Molecule::Providers::Imaging::CompositorColor.parse_css_color(str)] }
    assert_equal ref[:colors], colors
    blends = ref[:blends].map do |mode, src, dst, _|
      [mode, src, dst, Molecule::Providers::Imaging::CompositorBlend.blend_channel(mode, src, dst)]
    end
    assert_equal ref[:blends], blends
    lerp = Molecule::Providers::Imaging::CompositorColor.lerp_rgba(
      { r: 0, g: 100, b: 200, a: 0 }, { r: 255, g: 200, b: 0, a: 255 }, 0.25
    )
    assert_equal ref[:lerp], lerp
  end

  def verify_compositor_pipeline(ref)
    raster = ImagingMediaSupport.stub_raster_codec
    doc = build_compositor_doc
    comp = Molecule::Providers::Imaging::Compositor
    assert_equal ref[:flatPx], comp.composite_rgba(doc, raster)[:data].bytes
    enc = JSON.parse(comp.composite_image(doc, { format: 'webp', quality: 90 }, raster:), symbolize_names: true)
    enc2 = JSON.parse(comp.composite_image(doc, { format: 'jpeg', resize: { width: 2, height: 2 } }, raster:),
                      symbolize_names: true)
    assert_equal [ref[:encoded], ref[:encodedResized]], [enc, enc2]
    verify_compositor_bond_errors(ref)
  end

  def verify_compositor_bond_errors(ref)
    Molecule::Bond.reset
    assert_equal(ref[:noBondErr], ImagingMediaSupport.capture_message do
      Molecule::Providers::Imaging::Compositor.raster_codec
    end)
    Molecule::Bond.bond('image', Object.new)
    assert_equal(ref[:badBondErr], ImagingMediaSupport.capture_message do
      Molecule::Providers::Imaging::Compositor.raster_codec
    end)
    Molecule::Bond.reset
  end

  def build_compositor_doc
    { width: 4, height: 4, background: '#ffffff', layers: compositor_layers }
  end

  def compositor_layers
    mask_data = [255, 128, 0, 255].pack('C*')
    img_src = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 128].pack('C*')
    [
      { kind: 'fill', color: 'rgba(0, 100, 200, 0.5)', position: { x: 0, y: 0, width: 4, height: 4 },
        blendMode: 'multiply', opacity: 0.8 },
      linear_gradient_layer, radial_gradient_layer,
      { kind: 'image', src: img_src, position: { x: -1, y: 0, width: 2, height: 2 },
        mask: { data: mask_data, width: 2, height: 2 } }
    ]
  end

  def linear_gradient_layer
    { kind: 'gradient', position: { x: 1, y: 1, width: 3, height: 2 }, blendMode: 'screen', opacity: 0.6,
      gradient: { type: 'linear', x0: 0, y0: 0, x1: 1, y1: 0,
                  stops: [{ offset: 0, color: '#ff0000' }, { offset: 1, color: '#0000ff' }] } }
  end

  def radial_gradient_layer
    { kind: 'gradient', position: { x: 0, y: 2, width: 4, height: 2 }, blendMode: 'overlay',
      gradient: { type: 'radial', cx: 0.5, cy: 0.5, r: 0.5,
                  stops: [{ offset: 0, color: '#00ff00' }, { offset: 1, color: 'transparent' }] } }
  end

  def verify_compositor_handler(ref)
    actual = compositor_handler_cases.map { |lbl, body, opts| run_comp_handler(lbl, body, opts) }
    assert_equal ref[:handlerResults], actual
  end

  def compositor_handler_cases
    img_bytes = [255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 128]
    ok_doc = { width: 2, height: 2,
               layers: [{ kind: 'image', src: { type: 'Buffer', data: img_bytes }, position: { x: 0, y: 0 } }] }
    [['ok', { doc: ok_doc, options: { format: 'jpeg' } }, { filename: 'out' }], ['not_obj', nil, {}],
     ['no_doc', {}, {}], ['bad_layers', { doc: { width: 2, height: 2, layers: 'x' } }, {}],
     ['bad_fmt', { doc: { width: 2, height: 2, layers: [] }, options: { format: 'bmp' } }, {}],
     ['bad_layer', { doc: { width: 2, height: 2, layers: [{ kind: 'fill', position: { x: 0, y: 0 } }] } }, {}],
     ['validator_fail', { doc: { width: 2, height: 2, layers: [] } }, { validate: ->(_d, _o) { raise 'blocked' } }]]
  end

  def run_comp_handler(label, body, opts)
    handler = Molecule::Providers::Imaging::CompositorHandler.create_handler(
      deps: { raster: ImagingMediaSupport.stub_raster_codec }, **opts
    )
    res = ImagingMediaSupport::MockResponse.new
    handler.call({ body: }, res)
    { label:, status: res.status, headers: res.headers.transform_keys(&:to_sym), json: res.json, bufLen: res.buf_len }
  end
end

# Verification helpers for canvas-render parity tests.
module CanvasRenderVerifiers
  private

  def build_canvas_doc
    { width: 200, height: 100, background: '#f8fafc', layers: canvas_shape_layers + canvas_media_layers }
  end

  def canvas_shape_layers
    [
      { kind: 'rect', x: 10, y: 12.5, width: 80, height: 40, radius: 6, fill: '#3b82f6', stroke: '#1e3a8a',
        strokeWidth: 2, opacity: 0.9 },
      { kind: 'ellipse', x: 100, y: 10, width: 50, height: 30, fill: '#10b981', rotation: 15 },
      { kind: 'line', x1: 0, y1: 0, x2: 200, y2: 100, stroke: '#ef4444', strokeWidth: 1.5 },
      { kind: 'path', d: 'M 10 80 L 50 80 h 20 v -10 H 30 V 90 l 5 5 z', stroke: '#000' }
    ]
  end

  def canvas_media_layers
    [
      { kind: 'text', x: 20, y: 60, text: 'Hi <A&B>', fontFamily: 'Inter', fontSize: 18, fontWeight: 'bold',
        italic: true, fill: '#111', stroke: '#fff', strokeWidth: 0.5, align: 'center', baseline: 'middle' },
      { kind: 'image', x: 5, y: 5, width: 16, height: 12,
        data: "data:image/png;base64,#{Base64.strict_encode64(ImagingMediaTest::SAMPLE_PNG)}" },
      { kind: 'group', x: 5, y: 10, scaleX: 2, scaleY: 0.5,
        children: [{ kind: 'rect', x: 0, y: 0, width: 10, height: 10, fill: '#000' }] }
    ]
  end

  def verify_canvas_vector(doc, ref)
    svg_res = Molecule::Providers::Imaging::CanvasRender.render_canvas_document(doc, format: 'svg', width: 400,
                                                                                     height: 200)
    pdf_res = Molecule::Providers::Imaging::CanvasRender.render_canvas_document(doc, format: 'pdf')
    assert_equal ref[:svg], svg_res[:buffer].force_encoding('UTF-8')
    assert_equal Base64.decode64(ref[:pdfB64]), pdf_res[:buffer]
  end

  def verify_canvas_png(doc, ref)
    log = []
    cr = Molecule::Providers::Imaging::CanvasRender
    cr.canvas_module = ImagingMediaSupport.spy_canvas_module(log)
    cr.render_png(doc, format: 'png', dpi: 2)
    assert_equal ref[:spyLog], log
    cr.canvas_module = nil
    assert_equal [200, 100],
                 dims_of(Molecule::Providers::Imaging.create_sharp_provider, cr.render_png(doc, format: 'png', dpi: 1))
    verify_canvas_png_errors(doc, ref)
  end

  def verify_canvas_png_errors(doc, ref)
    assert_equal(ref[:limitErr], ImagingMediaSupport.capture_message do
      Molecule::Providers::Imaging::CanvasRender.render_png(doc, format: 'png', width: 40_000, height: 10)
    end)
    assert_equal(ref[:badFnameErr], ImagingMediaSupport.capture_message do
      Molecule::Providers::Imaging::CanvasHandler.create_handler(filename: '../evil')
    end)
  end

  def verify_canvas_handler(doc, ref)
    cases = [
      ['svg_ok', { doc:, options: { format: 'svg' } }], ['bad_fmt', { doc:, options: { format: 'gif' } }],
      ['bad_layer', { doc: { width: 10, height: 10, layers: [{ kind: 'nope' }] }, options: { format: 'svg' } }]
    ]
    assert_equal(ref[:hResults], cases.map { |label, body| run_canvas_handler_case(label, body) })
  end

  def run_canvas_handler_case(label, body)
    res = ImagingMediaSupport::MockResponse.new
    Molecule::Providers::Imaging::CanvasHandler.create_handler(filename: 'export').call({ body: }, res)
    { label:, status: res.status, headers: res.headers.transform_keys(&:to_sym), json: res.json, bufLen: res.buf_len }
  end
end

# Verification helpers for Handlebars and MJML parity tests.
module TemplatingVerifiers
  MJML_TEMPLATE = '<mjml><mj-head><mj-title>{{title}}</mj-title><mj-preview>Prev</mj-preview></mj-head>' \
                  '<mj-body background-color="#f0f0f0"><mj-section><mj-column>' \
                  '<mj-text>Hello {{upper name}}</mj-text>' \
                  '<mj-button href="https://example.com">Go</mj-button>' \
                  '<mj-divider/>{{> footer}}</mj-column></mj-section></mj-body></mjml>'

  private

  def build_hbs_provider
    hp = Molecule::Providers::Templating.create_handlebars_provider(
      helpers: { upper: ->(str) { str.to_s.upcase }, add: ->(first, second) { (first.to_i + second.to_i).to_s } },
      partials: { badge: '[{{label}}:{{../site}}]' }
    )
    hp.register_helper('wrap', ->(val, opts) { wrap_tag(val, opts) })
    hp.register_partial('card', 'Card({{title}})')
    hp
  end

  def wrap_tag(val, opts) = "<#{opts[:hash]['tag']}>#{opts[:fn].call(val)}</#{opts[:hash]['tag']}>"

  def verify_hbs_cases(provider, ref)
    cases = hbs_basic_cases + hbs_each_cases + hbs_misc_block_cases
    assert_equal(ref[:rendered], cases.map { |lbl, tmpl, data, opts| [lbl, provider.render(tmpl, data, opts)] })
  end

  def hbs_basic_cases
    if_tmpl = '{{#if a}}A{{else if b}}B{{else}}C{{/if}}|{{#if z includeZero=true}}Z{{/if}}|{{#unless f}}U{{/unless}}'
    [['escape', '{{v}}', { v: '&<>"\'`=' }], ['triple', '{{{v}}}|{{&v}}', { v: '<b>ok</b>' }],
     ['no_escape_opt', '{{v}}', { v: '<b>raw</b>' }, { escape: false }],
     ['comment_ws', 'A  {{~! drop ~}}  B {{!-- big --}} C', {}],
     ['escaped_mustache', '\\{{literal}} {{x}}', { x: 1 }],
     ['if_else', if_tmpl, { a: false, b: true, z: 0, f: [] }]]
  end

  def hbs_each_cases
    each_tmpl = '{{#each items}}{{@index}}:{{this}}({{@first}},{{@last}},{{../prefix}}){{else}}none{{/each}}' \
                '|{{#each empty}}x{{else}}empty{{/each}}'
    [['each_arr', each_tmpl, { prefix: 'P', items: %w[a b], empty: [] }],
     ['each_obj', '{{#each map}}{{@key}}={{this}};{{/each}}', { map: { x: 1, y: 2 } }],
     ['block_params', '{{#each items as |it idx|}}{{idx}}={{it}};{{/each}}', { items: %w[p q] }],
     ['with_block', '{{#with user}}{{name}}/{{../role}}{{/with}}|{{#with missing}}x{{else}}no{{/with}}',
      { role: 'admin', user: { name: 'Ada' } }]]
  end

  def hbs_misc_block_cases
    [['helpers_subexpr', '{{upper (add 2 3)}}|{{upper name}}', { name: 'bob' }],
     ['partials', '{{> badge label="ok"}}|{{> card}}', { site: 'mol', title: 'Hi' }],
     ['local_override', '{{shout name}}|{{> localP}}', { name: 'hi' },
      { helpers: { shout: ->(str) { "#{str}!" } }, partials: { localP: 'LOC' } }],
     ['lookup', '{{lookup arr 1}}-{{lookup obj "k"}}', { arr: %w[x y], obj: { k: 'v' } }]]
  end

  def verify_mjml_render(provider, ref)
    html = provider.render(MJML_TEMPLATE, title: 'Welcome', name: 'Alice', year: 2026)
    compiled = provider.compile(MJML_TEMPLATE)
    comp_html = provider.render_compiled(compiled, title: 'Hi', name: 'Bob', year: 2026)
    flags = [html.downcase.start_with?('<!doctype html>'), html.include?('<title>Welcome</title>'),
             html.include?('Hello ALICE'), html.include?('https://example.com') && html.include?('Go'),
             html.include?('Footer 2026'), compiled[:id].start_with?('mjml-'), comp_html.include?('Hello BOB')]
    assert_equal ref.values_at(:hasDoctype, :hasTitle, :hasText, :hasBtn, :hasFooter, :compIdPrefix, :compHasText),
                 flags
  end

  def verify_mjml_strict(ref)
    strict = Molecule::Providers::Templating.create_mjml_provider(validationLevel: 'strict')
    bad = '<mjml><mj-body><mj-text>Not inside section</mj-text></mj-body></mjml>'
    err = ImagingMediaSupport.capture_message { strict.render(bad, {}) }
    assert_equal ref[:strictErrored], !err.nil? && err.include?('mj-text')
    comp = strict.compile(bad)
    assert_equal ref[:strictCompOk], strict.render_compiled(comp, {}).include?('Not inside section')
  end
end

# Verification helpers for Readability and HLS parity tests.
module ReadabilityHlsVerifiers
  private

  def verify_readability_extract(ref)
    prov = Molecule::Providers::WebContent.create_provider
    verify_readability_markdown(prov, ref)
    verify_readability_text_and_trunc(prov, ref)
  end

  def verify_readability_markdown(prov, ref)
    md = prov.extract({ html: ImagingMediaTest::ARTICLE_HTML, baseUrl: 'https://example.com/blog/post' },
                      format: 'markdown', includeLinks: true)
    actual = md.slice(:url, :title, :description, :format, :links, :truncated, :bytes)
               .merge(hasStrong: md[:content].include?('**bold terms**'), hasCode: md[:content].include?('`code()`'))
    assert_equal ref[:exMd], actual
  end

  def verify_readability_text_and_trunc(prov, ref)
    txt = prov.extract({ html: ImagingMediaTest::ARTICLE_HTML, baseUrl: 'https://example.com/blog/post' },
                       format: 'text')
    assert_equal ref[:exTxt],
                 { title: txt[:title], format: txt[:format],
                   hasText: txt[:content].include?('detailed opening paragraph') }
    verify_readability_frag_and_trunc(prov, ref)
  end

  def verify_readability_frag_and_trunc(prov, ref)
    frag = prov.extract(html: '<div>Short fragment words</div>')
    assert_equal ref[:exFrag], { content: frag[:content], truncated: frag[:truncated] }
    trunc = Molecule::Providers::WebContent.extract_readable(ImagingMediaTest::ARTICLE_HTML, maxContentChars: 20)
    assert_equal ref[:exTrunc], { len: trunc[:content].length, truncated: trunc[:truncated] }
  end

  def verify_readability_errors(ref)
    prov = Molecule::Providers::WebContent.create_provider
    cases = readability_input_errors(prov) + readability_opt_errors(prov)
    assert_equal(ref[:errs], cases.map { |lbl, fn| [lbl, ImagingMediaSupport.capture_message(&fn)] })
  end

  def readability_input_errors(prov)
    [
      ['both', -> { prov.extract(url: 'https://example.com', html: '<p>x</p>') }],
      ['neither', -> { prov.extract({}) }], ['empty_html', -> { prov.extract(html: '') }],
      ['bad_url', -> { prov.fetch(url: 'ftp://example.com') }],
      ['bad_base', -> { prov.extract(html: '<p>x</p>', baseUrl: 'not-a-url') }]
    ]
  end

  def readability_opt_errors(prov)
    [
      ['browser_mode', -> { prov.extract({ html: '<p>x</p>' }, mode: 'browser') }],
      ['bad_format', -> { prov.extract({ html: '<p>x</p>' }, format: 'html') }],
      ['bad_links', -> { prov.extract({ html: '<p>x</p>' }, includeLinks: 'yes') }],
      ['bad_settle', -> { prov.extract({ html: '<p>x</p>' }, settleMs: 9999) }],
      ['pos_settle', -> { prov.extract({ html: '<p>x</p>' }, settleMs: 100) }],
      ['private_ip', -> { prov.fetch(url: 'http://127.0.0.1/secret') }]
    ]
  end

  def verify_readability_fetch(ref)
    server = ImagingMediaSupport::LocalReadabilityServer.new(ImagingMediaTest::ARTICLE_HTML)
    verify_readability_server_calls(server, ref)
  ensure
    server&.close
  end

  def verify_readability_server_calls(server, ref)
    priv = Molecule::Providers::WebContent.create_provider(allowPrivateNetworks: true, maxFetchBytes: 1024 * 1024)
    fetched = priv.fetch({ url: "http://127.0.0.1:#{server.port}/old" }, format: 'text')
    assert_equal ref[:fetched], fetched.slice(:statusCode, :contentType, :title, :bytes)
                                       .merge(finalPath: URI(fetched[:finalUrl]).path)
    verify_readability_huge_limit(server, ref)
  end

  def verify_readability_huge_limit(server, ref)
    small = Molecule::Providers::WebContent.create_provider(allowPrivateNetworks: true, maxFetchBytes: 1024)
    assert_equal(ref[:hugeErr], ImagingMediaSupport.capture_message do
      small.fetch(url: "http://127.0.0.1:#{server.port}/huge")
    end)
  end
end

# Verification helpers for HLS media streaming parity tests.
module HlsVerifiers
  private

  def verify_hls_playlists(ref)
    hls = Molecule::Providers::MediaStreaming
    segs = [{ index: 0, duration: 6, uri: '/s1/seg-000.ts' }, { index: 1, duration: 4.5, uri: '/s1/seg-001.ts' }]
    assert_equal ref[:mediaM3u8],
                 hls.generate_media_playlist(segs, version: 3, targetDuration: 6, mediaSequence: 2,
                                                   playlistType: 'event')
    assert_equal ref[:mediaDefault], hls.generate_media_playlist(segs)
    variants = [{ profile: '720p', uri: '/s1/720p/index.m3u8', width: 1280, height: 720, bitrate: 2_500_000 },
                { profile: '480p', uri: '/s1/480p/index.m3u8', width: 854, height: 480, bitrate: 1_000_000 }]
    assert_equal ref[:masterM3u8], hls.generate_master_playlist(variants)
  end

  def verify_hls_validation(ref)
    hls = Molecule::Providers::MediaStreaming
    cases = [
      ['empty_comp', -> { hls.assert_safe_path_component('', 'stream id') }],
      ['dotdot_comp', -> { hls.assert_safe_path_component('..', 'stream id') }],
      ['slash_comp', -> { hls.assert_safe_path_component('a/b', 'profile name') }],
      ['neg_idx', -> { hls.assert_segment_index(-1) }], ['float_idx', -> { hls.assert_segment_index(1.5) }],
      ['escape_base', -> { hls.resolve_within_base('/tmp/base', '..', 'etc') }]
    ]
    assert_equal(ref[:valErrs], cases.map { |lbl, fn| [lbl, ImagingMediaSupport.capture_message(&fn)] })
  end

  def verify_hls_ffmpeg_flow(ref)
    Dir.mktmpdir('hls-ruby-') do |dir|
      logged = []
      prov = Molecule::Providers::MediaStreaming.create_provider(
        outputBasePath: dir, segmentDuration: 5, hlsVersion: 4, runner: make_fake_ffmpeg_runner(logged)
      )
      verify_hls_stream_and_segments(prov, dir, ref)
      verify_hls_transcode_and_ssrf(prov, dir, logged, ref)
    end
  end

  def verify_hls_stream_and_segments(prov, dir, ref)
    manifest = prov.create_stream('fake-mp4'.b)
    meta = { protocol: manifest[:protocol], duration: manifest[:duration], segCount: manifest[:segments].length }
    assert_equal [ref[:manifestMeta], ref[:seg0]], [meta, prov.get_segment(manifest[:id], 0)]
    disk = Molecule::Providers::MediaStreaming.create_provider(outputBasePath: dir)
    assert_equal ref[:seg1Disk], disk.get_segment(manifest[:id], 1)
  end

  def make_fake_ffmpeg_runner(logged)
    lambda do |_bin, args|
      logged << args.join(' ')
      out_dir = File.dirname(args.last)
      File.binwrite(File.join(out_dir, 'seg-000.ts'), 'SEG0')
      File.binwrite(File.join(out_dir, 'seg-001.ts'), 'SEG1')
      File.write(args.last, "#EXTM3U\n")
    end
  end

  def verify_hls_transcode_and_ssrf(provider, dir, logged, ref)
    trans = provider.transcode('fake-mp4'.b, [{ name: '720p', width: 1280, height: 720, videoBitrate: 2_500_000,
                                                audioBitrate: 128_000, codec: 'h264' }])
    assert_equal(ref[:transVariants], trans[:variants].map { |var| var.slice(:profile, :width, :height, :bitrate) })
    assert_equal ref[:masterHas720],
                 File.read(File.join(dir, trans[:id], 'master.m3u8')).include?('RESOLUTION=1280x720,NAME="720p"')
    verify_hls_ssrf_and_logs(provider, logged, ref)
  end

  def verify_hls_ssrf_and_logs(provider, logged, ref)
    ssrf = ['http://169.254.169.254/meta', 'http:evil/x', 'relative/file.mp4'].map do |url|
      [url, ImagingMediaSupport.capture_message { provider.create_stream(url) }]
    end
    assert_equal ref[:ssrfErrs], ssrf
    assert_equal(ref[:usesWhitelist], logged.all? { |line| line.start_with?('-protocol_whitelist file,crypto -i ') })
    assert_equal ref[:usesLibx264],
                 logged[1].include?('-c:v libx264 -b:v 2500000 -c:a aac -b:a 128000 -vf scale=1280:720')
  end
end

class ImagingMediaTest < Minitest::Test
  include ImageCodecVerifiers
  include CompositorCanvasVerifiers
  include CanvasRenderVerifiers
  include TemplatingVerifiers
  include ReadabilityHlsVerifiers
  include HlsVerifiers

  Imaging = Molecule::Providers::Imaging
  Templating = Molecule::Providers::Templating
  WebContent = Molecule::Providers::WebContent
  Hls = Molecule::Providers::MediaStreaming

  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/imaging_media.mjs'))
  raise 'Published imaging/media reference script failed' unless status.success?

  REF = JSON.parse(raw.force_encoding('UTF-8'), symbolize_names: true)
  SAMPLE_PNG = Base64.decode64(REF.fetch(:samplePngB64))
  SAMPLE_WEBP = Base64.decode64(REF.fetch(:sampleWebpB64))

  ARTICLE_HTML = '<!doctype html><html><head><title>Deep Dive</title>' \
                 '<meta name="description" content="A clear summary."></head><body>' \
                 '<nav><a href="/home">Home</a></nav><article><h1>Deep Dive</h1>' \
                 '<p>This is a detailed opening paragraph about modern systems engineering, distributed storage, ' \
                 'and careful architecture design that carries enough words for readability scoring.</p>' \
                 '<p>Here is a second substantive paragraph with <strong>bold terms</strong>, ' \
                 'a <a href="/docs/guide">helpful guide</a>, and inline <code>code()</code> ' \
                 'so markdown conversion is exercised properly.</p>' \
                 '<p>Finally, a third concluding paragraph explaining why clean extraction matters ' \
                 'for downstream tooling and search indexing.</p></article>' \
                 '<footer><a href="https://example.com/about">About</a>' \
                 '<a href="mailto:test@example.com">Email</a></footer></body></html>'

  def teardown
    Molecule::Bond.reset
    Imaging::CanvasRender.canvas_module = nil
  end

  def test_image_sharp
    ref = REF.fetch(:imageSharp)
    sharp = Imaging.create_sharp_provider(defaultJpegQuality: 85)
    meta = sharp.get_metadata(SAMPLE_PNG)
    assert_equal ref[:meta], meta.slice(:width, :height, :format, :size, :hasAlpha, :channels)
    verify_sharp_transforms(sharp, ref)
    verify_sharp_formats(sharp, ref)
  end

  def test_image_jimp
    ref = REF.fetch(:imageJimp)
    jimp = Imaging.create_jimp_provider(defaultJpegQuality: 80)
    assert_equal ref[:supported], Imaging.jimp_supported_formats
    assert_equal ref[:meta], jimp.get_metadata(SAMPLE_PNG)
    verify_jimp_transforms(jimp, ref)
    verify_jimp_formats_and_errors(jimp, ref)
  end

  def test_image_compositor
    ref = REF.fetch(:imageCompositor)
    verify_compositor_primitives(ref)
    verify_compositor_pipeline(ref)
    verify_compositor_handler(ref)
  end

  def test_canvas_render
    ref = REF.fetch(:canvasRender)
    doc = build_canvas_doc
    verify_canvas_vector(doc, ref)
    verify_canvas_png(doc, ref)
    verify_canvas_handler(doc, ref)
  end

  def test_templating_handlebars
    ref = REF.fetch(:templatingHandlebars)
    provider = build_hbs_provider
    verify_hbs_cases(provider, ref)
    compiled = provider.compile('Hello {{name}}!')
    assert_equal ref[:compOut], [compiled[:id].start_with?('hbs-'), provider.render_compiled(compiled, name: 'World')]
    assert_equal ref[:noEscOut],
                 Templating.create_handlebars_provider(escape: false).render('{{html}}', html: '<em>x</em>')
  end

  def test_templating_mjml
    ref = REF.fetch(:templatingMjml)
    provider = Templating.create_mjml_provider(
      helpers: { upper: ->(str) { str.to_s.upcase } },
      partials: { footer: '<mj-text>Footer {{year}}</mj-text>' }
    )
    verify_mjml_render(provider, ref)
    verify_mjml_strict(ref)
  end

  def test_web_content_readability
    ref = REF.fetch(:webContentReadability)
    assert_equal ref[:limits], WebContent::WEB_CONTENT_LIMITS
    assert_equal ref[:fetchLimits], WebContent::FETCH_LIMITS
    verify_readability_extract(ref)
    verify_readability_errors(ref)
    verify_readability_fetch(ref)
  end

  def test_media_streaming_hls
    ref = REF.fetch(:mediaStreamingHls)
    verify_hls_playlists(ref)
    verify_hls_validation(ref)
    verify_hls_ffmpeg_flow(ref)
  end
end
