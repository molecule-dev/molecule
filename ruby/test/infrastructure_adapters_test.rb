# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'stringio'
require_relative '../lib/molecule/analytics'
require_relative '../lib/molecule/bond'
require_relative '../lib/molecule/config'
require_relative '../lib/molecule/core/error_tracking'
require_relative '../lib/molecule/database'
require_relative '../lib/molecule/emails'
require_relative '../lib/molecule/infrastructure/bonds_default'
require_relative '../lib/molecule/infrastructure/server_default'
require_relative '../lib/molecule/jwt'
require_relative '../lib/molecule/middleware/adapters/fastify'
require_relative '../lib/molecule/middleware/adapters/nestjs'
require_relative '../lib/molecule/password'
require_relative '../lib/molecule/process_lifecycle'
require_relative '../lib/molecule/rate_limit'

%w[database datastore email entitlements two-factor jwt password rate-limit].each do |slot|
  Molecule::Bond.unexpect_bond(slot)
end

# Shared test doubles and multipart fixture builders for Fastify/NestJS adapter tests.
module AdapterTestHelpers
  QUIET_LOGGER = Object.new.tap do |log|
    %i[trace debug info warn error].each { |lvl| log.define_singleton_method(lvl) { |*| nil } }
  end

  # In-memory upload storage double recording uploads, aborts, and deletions.
  class FakeStorage
    attr_reader :stored, :deleted, :aborted

    def initialize(fail_with: nil)
      @stored = []
      @deleted = []
      @aborted = []
      @fail_with = fail_with
    end

    def upload(field, io, info)
      raise @fail_with if @fail_with

      entry = { id: "file-#{@stored.size + 1}", field:, filename: info[:filename],
                mimeType: info[:mimeType], size: io.size, data: io.read }
      @stored << entry
      entry
    end

    def abort_upload(file) = @aborted << file[:id]
    def delete_file(id) = @deleted << id
  end

  def build_multipart(parts, boundary: '----MolTestBoundary')
    chunks = parts.map { |part| format_multipart_part(part, boundary) }
    { content_type: "multipart/form-data; boundary=#{boundary}", body: "#{chunks.join}--#{boundary}--\r\n" }
  end

  def format_multipart_part(part, boundary)
    return text_part(part, boundary) unless part[:filename]

    "--#{boundary}\r\n" \
      "Content-Disposition: form-data; name=\"#{part[:name]}\"; filename=\"#{part[:filename]}\"\r\n" \
      "Content-Type: #{part[:type]}\r\n\r\n#{part[:content]}\r\n"
  end

  def text_part(part, boundary)
    "--#{boundary}\r\nContent-Disposition: form-data; name=\"#{part[:name]}\"\r\n\r\n#{part[:value]}\r\n"
  end

  def make_req(method: 'POST', url: '/test', headers: {}, body: nil, raw: nil)
    Molecule::Infrastructure::ServerExchange::Request.new(method:, url:, headers:, body:, raw:)
  end

  def make_res(req = nil) = Molecule::Infrastructure::ServerExchange::ResourceResponse.new(req)

  def run_mw(middleware, req, res = make_res(req))
    forwarded = nil
    called_next = false
    middleware.call(req, res, lambda { |err = nil|
      called_next = true
      forwarded = err
    })
    { called_next:, forwarded:, res:, req: }
  end

  def install_error_capture
    captured = []
    tracker = Object.new
    tracker.define_singleton_method(:capture_exception) { |err, ctx| captured << { message: err.message, ctx: } }
    Molecule::ErrorTracking.provider = tracker
    captured
  end

  def install_analytics_capture
    events = []
    sink = Object.new
    sink.define_singleton_method(:track) { |ev| events << ev }
    Molecule::Analytics.provider = sink
    events
  end
end

# Body-parser contract assertions shared between Fastify and NestJS middleware bonds.
module BodyParserAdapterContracts
  def assert_body_parser_contract(mod, expected_bond_name)
    assert_body_predicates(mod)
    assert_global_json_and_form(mod)
    assert_json_and_raw_factories(mod)
    assert_upload_parser_contract(mod, expected_bond_name)
  end

  def assert_body_predicates(mod)
    assert mod.url_encoded?('application/x-www-form-urlencoded; charset=utf-8')
    refute mod.url_encoded?('application/json')
    assert mod.multipart_body?('multipart/form-data; boundary=abc')
    refute mod.multipart_body?('application/json')
    assert_type_and_limit_helpers(mod)
  end

  def assert_type_and_limit_helpers(mod)
    assert_equal ['1.5 MB', '512 B'], [mod.format_byte_limit((1.5 * 1024 * 1024).to_i), mod.format_byte_limit(512)]
    assert mod.accepts_type?(['image/*'], 'image/png; charset=utf-8')
    refute mod.accepts_type?(['image/png'], 'application/pdf')
  end

  def assert_global_json_and_form(mod)
    out = run_mw(mod.provider, make_req(headers: { 'content-type' => 'application/json' }, raw: '{"name":"Mol"}'))
    assert_equal [true, { 'name' => 'Mol' }, '{"name":"Mol"}'], [out[:called_next], out[:req].body, out[:req].raw_body]
    assert_form_and_multipart_skip(mod)
  end

  def assert_form_and_multipart_skip(mod)
    form_req = make_req(headers: { 'content-type' => 'application/x-www-form-urlencoded' }, raw: 'a=1&b=hello&c=true')
    assert_equal({ 'a' => 1, 'b' => 'hello', 'c' => true }, run_mw(mod.provider, form_req)[:req].body)
    stream = StringIO.new('--mp--')
    mp_req = make_req(headers: { 'content-type' => 'multipart/form-data; boundary=x' }, raw: stream)
    run_mw(mod.provider, mp_req)
    assert_equal [0, {}], [stream.pos, mp_req.body]
  end

  def assert_json_and_raw_factories(mod)
    assert_raises(RangeError) { mod.json_parser_factory(limit: '0kb') }
    custom = mod.json_parser_factory(limit: '32b', strict: true, type: 'application/*+json')
    assert_json_factory_cases(custom)
    assert_raw_parser_behavior(mod)
  end

  def assert_json_factory_cases(custom)
    hdr = { 'content-type' => 'application/vnd.api+json' }
    assert_equal({ 'ok' => 1 }, run_mw(custom, make_req(headers: hdr, raw: '{"ok":1}'))[:req].body)
    assert_body_error(custom, hdr, '"scalar"', 400, 'middleware.error.badRequest')
    assert_body_error(custom, hdr, "{\"x\":\"#{'a' * 40}\"}", 413, 'middleware.error.payloadTooLarge')
  end

  def assert_body_error(middleware, headers, raw, status, key)
    err = run_mw(middleware, make_req(headers:, raw:))[:forwarded]
    assert_equal [status, key], [err.status_code, err.error_key]
  end

  def assert_raw_parser_behavior(mod)
    raw_mw = mod.raw_parser_factory(limit: '16b', type: 'application/octet-stream')
    hdr = { 'content-type' => 'application/octet-stream' }
    ok = run_mw(raw_mw, make_req(headers: hdr, raw: 'bin-data'))
    assert_equal %w[bin-data bin-data], [ok[:req].body, ok[:req].raw_body]
    assert_equal 413, run_mw(raw_mw, make_req(headers: hdr, raw: 'x' * 32))[:forwarded].status_code
  end

  def assert_upload_parser_contract(mod, expected_bond_name)
    assert_upload_success_and_cleanup(mod)
    assert_upload_refusals(mod)
    assert_upload_storage_failure_telemetry(mod, expected_bond_name)
  end

  def assert_upload_success_and_cleanup(mod)
    storage = AdapterTestHelpers::FakeStorage.new
    mw = mod.upload_parser_factory(field: 'avatar', storage: -> { storage }, types: ['image/*'], maxFileBytes: 1024)
    mp = build_multipart([{ name: 'note', value: 'hi' },
                          { name: 'avatar', filename: 'a.png', type: 'image/png', content: 'PNGDATA' }])
    req = make_req(headers: { 'content-type' => mp[:content_type],
                              'content-length' => mp[:body].bytesize.to_s }, raw: mp[:body])
    out = run_mw(mw, req)
    assert_upload_attached_and_cleaned(out, req, storage)
  end

  def assert_upload_attached_and_cleaned(out, req, storage)
    assert out[:called_next]
    assert_equal [{ 'note' => 'hi' }, 1], [req.body, req.uploads['avatar'].size]
    out[:res].status(500).end
    assert_equal ['file-1'], storage.deleted
  end

  def assert_upload_refusals(mod)
    storage = AdapterTestHelpers::FakeStorage.new
    mw = mod.upload_parser_factory(field: 'avatar', storage: -> { storage }, types: ['image/png'], maxFileBytes: 4)
    assert_refusal(mw, make_req(headers: { 'content-type' => 'application/json' }, raw: '{}'),
                   415, 'middleware.error.notMultipart')
    assert_multipart_refusal(mw, [{ name: 'avatar', filename: 'x.txt', type: 'text/plain', content: 'hi' }],
                             415, 'middleware.error.fileTypeNotAllowed')
    assert_multipart_refusal(mw, [{ name: 'avatar', filename: 'x.png', type: 'image/png', content: '123456' }],
                             413, 'middleware.error.fileTooLarge')
  end

  def assert_multipart_refusal(middleware, parts, status, key)
    mp = build_multipart(parts)
    assert_refusal(middleware, make_req(headers: { 'content-type' => mp[:content_type] }, raw: mp[:body]), status, key)
  end

  def assert_refusal(middleware, req, status, key)
    res = run_mw(middleware, req)[:res]
    assert_equal [status, key], [res.status_code, JSON.parse(res.body)['errorKey']]
  end

  def assert_upload_storage_failure_telemetry(mod, expected_bond_name)
    events = install_analytics_capture
    mw = mod.upload_parser_factory(field: 'avatar', storage: -> { raise 'no s3' })
    mp = build_multipart([{ name: 'avatar', filename: 'a.png', type: 'image/png', content: 'x' }])
    out = run_mw(mw, make_req(headers: { 'content-type' => mp[:content_type] }, raw: mp[:body]))
    assert_equal ['no s3', expected_bond_name], [out[:forwarded].message, events.last[:properties][:bond]]
  end
end

# Cookie-parser and CORS contract assertions shared between Fastify and NestJS bonds.
module CookieAndCorsAdapterContracts
  def assert_cookie_parser_contract(mod)
    assert_cookie_signing_and_serialization(mod)
    assert_cookie_parsing_and_validation(mod)
  end

  def assert_cookie_signing_and_serialization(mod)
    signed = mod.sign_cookie('hello', 'sec-1')
    assert signed.start_with?('s:hello.')
    assert_equal ['hello', false, false],
                 [mod.unsign_cookie(signed.delete_prefix('s:'), %w[sec-2 sec-1]),
                  mod.unsign_cookie(signed.delete_prefix('s:'), ['wrong']),
                  mod.unsign_cookie('no-dot', ['sec-1'])]
    assert_cookie_serialization(mod)
  end

  def assert_cookie_serialization(mod)
    hdr = mod.serialize_cookie('sid', 'val', { signed: true, httpOnly: true, secure: true, sameSite: 'lax',
                                               maxAge: 2550 }, 'sec-1', now: -> { Time.at(1_700_000_000).utc })
    assert_includes hdr, 'Max-Age=2; Path=/'
    assert_includes hdr, 'HttpOnly; Secure; SameSite=Lax'
    assert_raises(RuntimeError) { mod.serialize_cookie('sid', 'val', { signed: true }) }
  end

  def assert_cookie_parsing_and_validation(mod)
    [[], [''], ['ok', '']].each do |bad|
      assert_equal 'Cookie signing secrets must be nonempty.',
                   assert_raises(TypeError) { mod.cookie_parser_factory(bad) }.message
    end
    assert_cookie_header_parsing(mod)
  end

  def assert_cookie_header_parsing(mod)
    signed_json = mod.sign_cookie('j:{"role":"admin"}', 'former')
    header = ["sid=#{signed_json}", 'bad=s:tamper.sig', 'plain=j%3A%5B1%2C2%5D', 'falsy=j:false', 'q="hi"']
    req = make_req(headers: { 'cookie' => header })
    run_mw(mod.cookie_parser_factory(%w[current former]), req)
    assert_equal [{ 'role' => 'admin' }, false, 'current'],
                 [req.signed_cookies['sid'], req.signed_cookies['bad'], req.secret]
    assert_equal({ 'plain' => [1, 2], 'falsy' => 'j:false', 'q' => 'hi' }, req.cookies)
  end

  def assert_cors_contract(mod)
    assert_cors_credential_guard(mod)
    mw = mod.cors_factory(origin: ['https://app.test'], credentials: true, maxAge: 600,
                          exposedHeaders: %w[X-Req-Id])
    assert_cors_preflight(mw)
    assert_cors_regular_and_lazy(mod, mw)
  end

  def assert_cors_credential_guard(mod)
    ['*', nil, true].each do |origin|
      assert_equal 'Credentialed CORS requires an explicit origin allowlist.',
                   assert_raises(ArgumentError) { mod.cors_factory(origin:, credentials: true) }.message
    end
  end

  def assert_cors_preflight(middleware)
    hdr = { 'origin' => 'https://app.test', 'access-control-request-headers' => 'Content-Type' }
    pre = run_mw(middleware, make_req(method: 'OPTIONS', headers: hdr))
    res = pre[:res]
    assert_equal [false, 204, 'https://app.test', 'true', '600'],
                 [pre[:called_next], res.status_code, res.get_header('access-control-allow-origin'),
                  res.get_header('access-control-allow-credentials'), res.get_header('access-control-max-age')]
  end

  def assert_cors_regular_and_lazy(mod, middleware)
    reg_res = make_res
    reg_res.set_header('vary', 'Accept-Encoding')
    reg = run_mw(middleware, make_req(method: 'GET', headers: { 'origin' => 'https://app.test' }), reg_res)
    assert_equal [true, 'Accept-Encoding, Origin'], [reg[:called_next], reg_res.get_header('vary')]
    lazy = mod.create_provider(env_source: -> { { 'APP_ORIGIN' => 'https://lazy.test' } })
    lazy_out = run_mw(lazy, make_req(method: 'GET', headers: { 'origin' => 'https://lazy.test' }))
    assert_equal 'https://lazy.test', lazy_out[:res].get_header('access-control-allow-origin')
  end
end

# Fastify server and shared HTTP surface contract assertions.
module FastifyServerContracts
  SDF = Molecule::Infrastructure::ServerDefault::Fastify
  BDF = Molecule::Infrastructure::BondsDefault::Fastify

  def assert_fastify_server_contract
    captured = install_error_capture
    assert_equal SDF::MISSING_BONDS, assert_raises(RuntimeError) { SDF.create_server(mount: ->(_r) {}) }.message
    assert_fastify_error_classification
    app, hooks_called, rt_attached = boot_fastify_test_server
    assert_fastify_http_surface(app, captured, hooks_called, rt_attached)
  end

  def assert_fastify_error_classification
    assert_equal 400, SDF.classify_tagged_error({ code: 'FST_ERR_CTP_INVALID_JSON_BODY' })[:statusCode]
    assert_equal 413, SDF.classify_tagged_error({ code: 'FST_ERR_CTP_BODY_TOO_LARGE' })[:statusCode]
    assert_equal 415, SDF.classify_tagged_error({ code: 'FST_ERR_CTP_INVALID_MEDIA_TYPE' })[:statusCode]
    assert_equal 503, SDF.classify_tagged_error({ statusCode: 503, errorKey: 'config.notConfigured' })[:statusCode]
    assert_nil SDF.classify_tagged_error({ statusCode: 200, errorKey: 'ok' })
    assert_nil SDF.classify_tagged_error({ statusCode: 403, message: 'untagged' })
  end

  def boot_fastify_test_server
    BDF.setup_default_bonds(env: { 'JWT_HMAC_SECRET' => 'f' * 32, 'SESSION_SECRET' => 's-secret',
                                   'APP_ORIGIN' => 'https://fast.test' })
    hooks_called = []
    rt_attached = []
    SDF.register_server_created_hook { |srv| hooks_called << srv }
    Molecule::Bond.bond('realtime', build_realtime_stub(rt_attached))
    app = SDF.create_server(production: true, trust_proxy: true, mount: method(:mount_shared_routes))
    [app, hooks_called, rt_attached]
  end

  def build_realtime_stub(attached)
    Object.new.tap { |rt| rt.define_singleton_method(:attach_http_server) { |srv| attached << srv } }
  end

  def mount_shared_routes(router)
    router.post('/echo') do |req, res, _n|
      res.json(body: req.body, rawBody: req.raw_body, ip: req.ip, sid: req.signed_cookies['sid'])
    end
    router.get('/items/:id') { |req, res, _n| res.json(id: req.params['id']) }
    mount_shared_error_routes(router)
  end

  def mount_shared_error_routes(router)
    router.get('/unauth') { |_q, res, nxt| forward_unauth(res, nxt) }
    router.get('/tagged') { |_q, _s, nxt| forward_tagged(nxt) }
    router.get('/boom') { |_q, _s, _n| raise 'secret failure' }
  end

  def forward_unauth(res, nxt)
    res.set_header('authorization', 'Bearer x')
    nxt.call('Unauthorized.')
  end

  def forward_tagged(nxt) = nxt.call({ statusCode: 503, errorKey: 'config.notConfigured', message: 'Off' })

  def assert_fastify_http_surface(app, captured, hooks_called, rt_attached)
    assert_equal 503, app.inject(method: 'GET', url: '/health/ready')[:status]
    app.listen(4001)
    assert_equal [65_000, 66_000, 1, 1],
                 [app.keep_alive_timeout, app.headers_timeout, hooks_called.size, rt_attached.size]
    assert_health_and_drain(app, captured)
    app.close
  end

  def assert_health_and_drain(app, captured)
    statuses = ['/health', '/health/live', '/health/ready'].map { |url| app.inject(url:)[:status] }
    assert_equal [200, 200, 200], statuses
    assert_common_server_endpoints(app, captured, 'fastify')
    Molecule::ProcessLifecycle.start_draining('SIGTERM')
    draining = app.inject(url: '/health/ready')
    assert_equal [503, 'close', 'draining'],
                 [draining[:status], draining[:headers]['connection'], JSON.parse(draining[:body])['status']]
  end

  def assert_common_server_endpoints(app, captured, source)
    signed = Molecule::Middleware::Adapters::Fastify::CookieParser.sign_cookie('u-42', 's-secret')
    echo = app.inject(method: 'POST', url: '/api/echo', raw: '{"k":1}',
                      headers: { 'content-type' => 'application/json',
                                 'x-forwarded-for' => '203.0.113.7, 10.0.0.1', 'cookie' => "sid=#{signed}" })
    assert_equal({ 'body' => { 'k' => 1 }, 'rawBody' => '{"k":1}', 'ip' => '203.0.113.7', 'sid' => 'u-42' },
                 JSON.parse(echo[:body]))
    assert_equal 'DENY', echo[:headers]['x-frame-options']
    assert_includes echo[:headers]['strict-transport-security'], 'max-age=31536000'
    assert_server_error_paths(app, captured, source)
  end

  def assert_server_error_paths(app, captured, source)
    unauth = app.inject(url: '/api/unauth')
    assert_equal [401, nil, 'Unauthorized.'], [unauth[:status], unauth[:headers]['authorization'], unauth[:body]]
    assert_tagged_and_boom_paths(app, captured, source)
  end

  def assert_tagged_and_boom_paths(app, captured, source)
    tagged = app.inject(url: '/api/tagged')
    assert_equal [503, 'config.notConfigured'], [tagged[:status], JSON.parse(tagged[:body])['errorKey']]
    boom = app.inject(url: '/api/boom')
    assert_equal [500, '{"error":"Internal Server Error"}', source],
                 [boom[:status], boom[:body], captured.last[:ctx][:tags][:source]]
    assert_not_found_and_head(app)
  end

  def assert_not_found_and_head(app)
    assert_equal [404, nil],
                 [app.inject(url: '/api/nope')[:status], app.inject(method: 'HEAD', url: '/api/items/9')[:body]]
  end
end

# NestJS server and portable Fastify/NestJS bonds contract assertions.
module NestjsAndPortableBondsContracts
  SDN = Molecule::Infrastructure::ServerDefault::Nestjs
  BDN = Molecule::Infrastructure::BondsDefault::Nestjs

  PORTABLE_SLOTS = %w[
    config database datastore jwt password rate-limit email device
    middleware:body-parser middleware:body-parser:json-factory middleware:body-parser:upload-factory
    middleware:cookie-parser middleware:cookie-parser:factory middleware:cors middleware:cors:factory
  ].freeze

  def assert_nestjs_server_contract
    captured = install_error_capture
    assert_equal SDN::MISSING_BONDS, assert_raises(RuntimeError) { SDN.create_server(mount: ->(_r) {}) }.message
    assert_nestjs_di_and_filter
    assert_nestjs_runtime(captured)
  end

  def assert_nestjs_runtime(captured)
    app, lifecycle_seen = boot_nestjs_test_server
    assert lifecycle_seen
    assert_equal false, app.http_server.get_setting('x-powered-by')
    app.listen(4002)
    assert_common_server_endpoints(app, captured, 'nestjs')
    http_err = app.inject(url: '/api/http-bad')
    assert_equal [422, { 'error' => 'Invalid input' }], [http_err[:status], JSON.parse(http_err[:body])]
    app.close
  end

  def assert_nestjs_di_and_filter
    assert_equal 'molecule:bond:cache', SDN.molecule_bond_token('cache')
    assert_equal 'molecule:bond:payments:stripe', SDN.molecule_bond_token('payments', 'stripe')
    assert_nil SDN.create_bond_provider({ category: 'missing', optional: true })[:useFactory].call
    assert_raises(Molecule::Bond::ConfigurationError) { SDN.create_bond_provider('missing')[:useFactory].call }
    assert_equal ['molecule:bond:cache'], SDN::MoleculeModule.for_feature(['cache'])[:exports]
  end

  def boot_nestjs_test_server
    seen = false
    BDN.setup_default_bonds(env: { 'JWT_HMAC_SECRET' => 'f' * 32, 'SESSION_SECRET' => 's-secret',
                                   'APP_ORIGIN' => 'https://nest.test' })
    Molecule::Bond.bond('cache', :my_cache)
    app = build_nestjs_app(-> { seen = Molecule::ProcessLifecycle.provider? })
    assert_nestjs_di_tokens(app)
    [app, seen]
  end

  def build_nestjs_app(setup_fn)
    SDN.create_server(production: true, trust_proxy: true, bonds: ['cache'], setup: setup_fn,
                      mount: method(:mount_nestjs_routes))
  end

  def mount_nestjs_routes(router)
    mount_shared_routes(router)
    router.get('/http-bad') { |_q, _s, _n| raise SDN::HttpException.new('Invalid input', 422) }
  end

  def assert_nestjs_di_tokens(app)
    assert_equal [:my_cache, Molecule::Bond],
                 [app.get(SDN.molecule_bond_token('cache')), app.get(SDN::MOLECULE_BOND_REGISTRY)]
    assert_instance_of SDN::MoleculeBondService, app.get(SDN::MoleculeBondService)
  end

  def assert_portable_bonds_contract(mod, label)
    assert_portable_bond_errors(mod, label)
    env = { 'JWT_HMAC_SECRET' => 'z' * 32, 'APP_ORIGIN' => 'https://ok.test' }
    mod.setup_default_bonds(pool: :pool, store: :store, env:)
    PORTABLE_SLOTS.each { |slot| assert Molecule::Bond.bonded?(slot), "expected #{slot} bonded for #{label}" }
    token = Molecule::Jwt.sign({ sub: "u-#{label}" })
    assert_equal "u-#{label}", Molecule::Jwt.verify(token)['sub']
  end

  def assert_portable_bond_errors(mod, label)
    half_err = assert_raises(ArgumentError) do
      mod.setup_default_bonds(pool: {}, env: { 'JWT_HMAC_SECRET' => 'x' * 32 })
    end.message
    no_jwt = assert_raises(ArgumentError) { mod.setup_default_bonds(env: {}) }.message
    assert_equal ['Provide the database pool and store together.', "JWT_HMAC_SECRET is required for the #{label} API."],
                 [half_err, no_jwt]
  end
end

# Standalone Ruby contract tests for the 10 brand-new Fastify/NestJS packages.
class InfrastructureAdaptersTest < Minitest::Test
  include AdapterTestHelpers
  include BodyParserAdapterContracts
  include CookieAndCorsAdapterContracts
  include FastifyServerContracts
  include NestjsAndPortableBondsContracts

  def setup
    Molecule::Bond.reset
    Molecule::Bond.bond(:logger, AdapterTestHelpers::QUIET_LOGGER)
  end

  def teardown
    Molecule::ProcessLifecycle.reset_registrations_for_tests
    Molecule::Infrastructure::ServerDefault::Fastify.reset_for_tests
    Molecule::Infrastructure::ServerDefault::Nestjs.reset_for_tests
    Molecule::Bond.reset
  end

  def test_server_default_fastify = assert_fastify_server_contract
  def test_server_default_nestjs = assert_nestjs_server_contract

  def test_bonds_default_fastify
    assert_portable_bonds_contract(Molecule::Infrastructure::BondsDefault::Fastify, 'Fastify')
  end

  def test_bonds_default_nestjs
    assert_portable_bonds_contract(Molecule::Infrastructure::BondsDefault::Nestjs, 'NestJS')
  end

  def test_middleware_body_parser_fastify
    assert_body_parser_contract(Molecule::Middleware::Adapters::Fastify::BodyParser, 'middleware-body-parser-fastify')
  end

  def test_middleware_body_parser_nestjs
    assert_body_parser_contract(Molecule::Middleware::Adapters::Nestjs::BodyParser, 'middleware-body-parser-nestjs')
  end

  def test_middleware_cookie_parser_fastify
    assert_cookie_parser_contract(Molecule::Middleware::Adapters::Fastify::CookieParser)
  end

  def test_middleware_cookie_parser_nestjs
    assert_cookie_parser_contract(Molecule::Middleware::Adapters::Nestjs::CookieParser)
  end

  def test_middleware_cors_fastify
    assert_cors_contract(Molecule::Middleware::Adapters::Fastify::Cors)
  end

  def test_middleware_cors_nestjs
    assert_cors_contract(Molecule::Middleware::Adapters::Nestjs::Cors)
  end
end
