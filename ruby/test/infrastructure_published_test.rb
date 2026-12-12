# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/infrastructure/resource'
require_relative '../lib/molecule/infrastructure/server_default'
require_relative '../lib/molecule/infrastructure/bonds_default'
require_relative '../lib/molecule/providers/lifecycle/express'

%w[database datastore email entitlements two-factor jwt password rate-limit].each do |slot|
  Molecule::Bond.unexpect_bond(slot)
end

# Quiet logger double and recording HTTP doubles for published infrastructure tests.
module InfrastructureTestDoubles
  QUIET_LOGGER = Object.new.tap do |log|
    %i[trace debug info warn error].each { |lvl| log.define_singleton_method(lvl) { |*| nil } }
  end

  # In-memory DataStore double matching the JS reference mockStore.
  class MemoryStore
    attr_reader :rows, :query_calls
    attr_accessor :fail_next_create

    def initialize
      @rows = {}
      @query_calls = []
      @fail_next_create = nil
    end

    def create(table, data)
      raise_queued_failure if @fail_next_create
      @rows["#{table}:#{data['id'] || data[:id]}"] = data.dup
      { affected: 1 }
    end

    def find_by_id(table, id) = @rows["#{table}:#{id}"]

    def find_many(table, opts = {})
      @query_calls << { table:, opts: }
      @rows.values
    end

    def update_by_id(table, id, data)
      key = "#{table}:#{id}"
      return { affected: 0 } unless @rows.key?(key)

      @rows[key] = @rows[key].merge(data)
      { affected: 1 }
    end

    def delete_by_id(table, id) = { affected: @rows.delete("#{table}:#{id}") ? 1 : 0 }

    private

    def raise_queued_failure
      err = @fail_next_create
      @fail_next_create = nil
      raise err
    end
  end

  # Error carrying statusCode and errorKey for tagged-error checks.
  class TaggedError < StandardError
    attr_reader :status_code, :error_key

    def initialize(message, status_code:, error_key: nil)
      @status_code = status_code
      @error_key = error_key
      super(message)
    end
  end

  # Minimal response spy recording status, headers, body, and finish events.
  class MockResponse
    attr_reader :locals, :status_code, :headers, :body, :sent

    def initialize(locals = {})
      @locals = locals
      @status_code = 200
      @headers = {}
      @body = nil
      @sent = false
      @listeners = {}
    end

    def headers_sent? = @sent

    def status(code)
      @status_code = code
      self
    end

    def set(map)
      map.each { |key, value| @headers[key.to_s.downcase] = value }
      self
    end

    def set_header(name, value) = (@headers[name.to_s.downcase] = value)
    def get_header(name) = @headers[name.to_s.downcase]

    def json(payload)
      @body = payload
      @sent = true
    end

    def send(payload)
      @body = payload
      @sent = true
    end

    def on(event, &block) = ((@listeners[event.to_s] ||= []) << block)
    alias once on

    def emit(event) = (@listeners[event.to_s] || []).each(&:call)
  end

  # Minimal request double without overriding Object#method on Struct.
  class MockRequest
    attr_reader :method, :path, :original_url, :params, :query, :body, :ip, :headers

    def initialize(**attrs)
      @method = attrs[:method]
      @path = attrs[:path] || attrs[:original_url]
      @original_url = attrs[:original_url]
      @params = attrs[:params] || {}
      @query = attrs[:query]
      @body = attrs[:body]
      @ip = attrs[:ip]
      @headers = attrs[:headers]
    end
  end
end

# CRUD assertions for @molecule/api-resource parity.
module ResourceCrudChecks
  R = Molecule::Infrastructure::Resource
  FIXED_ID = '550e8400-e29b-41d4-a716-446655440000'

  def verify_resource_crud(ref)
    store = InfrastructureTestDoubles::MemoryStore.new
    Molecule::Database.store = store
    ops = build_widget_ops(R.base_props_schema.extend(name: R.schema.string(min: 2)))
    check_create_cases(ops, store, ref)
    check_read_cases(ops, ref)
    check_query_cases(ops, store, ref)
    check_update_and_delete(ops, ref)
  end

  def build_widget_ops(schema)
    desc = { name: 'Widget', table_name: 'widgets', schema: }
    { create: R.create(**desc), read: R.read(**desc), query: R.query(**desc),
      update: R.update(name: 'Widget', table_name: 'widgets', schema: R.schema.partial(schema)),
      del: R.del(**desc) }
  end

  def check_create_cases(ops, store, ref)
    created = ops[:create].call(id: FIXED_ID, props: { name: 'Alpha', createdAt: '2000-01-01T00:00:00.000Z' })
    props = created[:body][:props]
    assert_equal [ref[:i18nRegistered], ref[:createdStatus], ref[:createdName], ref[:createdId],
                  ref[:createdOverwroteTimestamp]],
                 [R.i18n_registered, created[:statusCode], props['name'], props['id'],
                  props['createdAt'] != '2000-01-01T00:00:00.000Z']
    check_create_errors(ops, store, ref)
  end

  def check_create_errors(ops, store, ref)
    invalid = ops[:create].call(props: { name: 'x' })
    store.fail_next_create = InfrastructureTestDoubles::TaggedError.new('dup', status_code: 409)
    conflict = ops[:create].call(props: { name: 'Beta' })
    assert_equal ref[:invalidCreate], { status: invalid[:statusCode], errorKey: invalid[:body][:errorKey] }
    assert_equal ref[:conflictCreate], norm(conflict)
  end

  def check_read_cases(ops, ref)
    cached = ops[:read].call(id: FIXED_ID, props: { id: FIXED_ID, name: 'Cached' })
    db_row = ops[:read].call(id: FIXED_ID)
    missing = ops[:read].call(id: 'missing-id')
    assert_equal [ref[:readCached], ref[:readDbName], ref[:readMissing]],
                 [norm(cached), db_row[:body][:props]['name'], norm(missing)]
  end

  def check_query_cases(ops, store, ref)
    q_def = ops[:query].call(mock_req(query: {}))
    q_filt = ops[:query].call(filtered_query_req)
    assert_equal [ref[:queryCalls], ref[:queryDefaultStatus], ref[:queryFilteredStatus]],
                 [norm(store.query_calls), q_def[:statusCode], q_filt[:statusCode]]
    check_invalid_query(ops, ref)
  end

  def check_invalid_query(ops, ref)
    q_inv = ops[:query].call(mock_req(query: { limit: '0' }))
    assert_equal ref[:queryInvalid], { status: q_inv[:statusCode], errorKey: q_inv[:body][:errorKey] }
  end

  def filtered_query_req
    mock_req(query: { limit: '25', orderBy: 'createdAt', orderDirection: 'asc',
                      before: { updatedAt: '2026-12-31T00:00:00.000Z' },
                      after: { createdAt: '2026-01-01T00:00:00.000Z' } })
  end

  def check_update_and_delete(ops, ref)
    check_update_cases(ops, ref)
    check_delete_cases(ops, ref)
  end

  def check_update_cases(ops, ref)
    upd = ops[:update].call(id: FIXED_ID, props: { name: 'Alpha 2' })
    assert_equal [ref[:updatedStatus], ref[:updatedName]], [upd[:statusCode], upd[:body][:props]['name']]
    assert_equal ref[:updateMissing], norm(ops[:update].call(id: 'missing-id', props: { name: 'Ghost' }))
  end

  def check_delete_cases(ops, ref)
    assert_equal ref[:deleted], norm(ops[:del].call(id: FIXED_ID))
    assert_equal ref[:deleteMissing], norm(ops[:del].call(id: FIXED_ID))
  end
end

# Adapter and route-helper parity checks for @molecule/api-resource.
module ResourceAdapterChecks
  R = Molecule::Infrastructure::Resource

  def check_adapt_and_request_handler(ref)
    assert_equal ref[:adapted], norm(run_adapted_map)
    assert_equal ref[:adaptedEarly], norm(run_adapted_early)
    assert_equal ref[:requestHandler], run_request_handler_cases
  end

  def run_adapted_map
    fn = R.adapt_handler(
      ->(req, _res) { { statusCode: 201, headers: { 'x-orig' => '1' }, body: { got: req.body } } },
      map_request: ->(req, _res) { { body: req.body[:wrapped] } },
      map_response: ->(res, _req, _r) { res.merge(body: { envelope: res[:body] }) }
    )
    fn.call(mock_req(body: { wrapped: 'hello' }), {})
  end

  def run_adapted_early
    fn = R.adapt_handler(
      ->(_req, _res) { raise 'should not run' },
      map_request: ->(_req, _res) { { response: { statusCode: 422, body: { early: true } } } },
      map_response: ->(res, _req, _r) { res.merge(body: res[:body].merge(mapped: true)) }
    )
    fn.call(mock_req(body: {}), {})
  end

  def run_request_handler_cases
    sent = run_rh_sent
    fall = run_rh_fallthrough
    err = nil
    R.create_request_handler(->(_q, _s) { raise 'boom' }).call({}, mock_res, ->(e = nil) { err = e })
    norm(sent:, fallthrough: fall, errorNext: err)
  end

  def run_rh_sent
    res = mock_res
    calls = 0
    R.create_request_handler(->(_q, _s) { { statusCode: 201, headers: { 'X-Test' => 'ok' }, body: { ok: true } } })
     .call({}, res, ->(_e = nil) { calls += 1 })
    { status: res.status_code, headers: res.headers, body: res.body, next: calls }
  end

  def run_rh_fallthrough
    res = mock_res
    calls = 0
    R.create_request_handler(->(_q, _s) {}).call({}, res, ->(_e = nil) { calls += 1 })
    { sent: res.sent, next: calls }
  end

  def check_route_helpers_and_respond(ref)
    assert_equal ref[:routeHelpers], norm(build_route_helper_snapshot)
    assert_equal ref[:respondError], collect_respond_errors
  end

  def build_route_helper_snapshot
    miss = mock_res
    { reqUserMissing: { id: R.require_user(miss), status: miss.status_code, body: miss.body },
      reqUserPresent: R.require_user(mock_res(session: { userId: 'u-1' })),
      paramSingle: R.get_param_id(mock_req(params: { id: 'abc' })),
      paramArray: R.get_param_id(mock_req(params: { id: %w[first second] })),
      **build_query_helper_snapshot, sendErrors: collect_send_errors }
  end

  def build_query_helper_snapshot
    { queryStrings: [R.query_string('  hi  '), R.query_string('   '), R.query_string(42)],
      queryLimits: [R.query_limit('25'), R.query_limit('500'), R.query_limit('0'), R.query_limit('x')],
      queryOffsets: [R.query_offset('10'), R.query_offset('-3'), R.query_offset(nil)] }
  end

  def collect_send_errors
    send_error_cases.map do |fn|
      res = mock_res
      fn.call(res)
      { status: res.status_code, body: res.body }
    end
  end

  def send_error_cases
    [->(r) { R.send_unauthorized(r) }, ->(r) { R.send_forbidden(r) },
     ->(r) { R.send_not_found(r, 'widget.notFound', 'Widget not found') },
     ->(r) { R.send_validation_error(r, 'widget.invalid', [{ path: ['name'], message: 'Too short' }]) },
     ->(r) { R.send_server_error(r, 'widget.failed', 'Failed', RuntimeError.new('db')) }]
  end

  def collect_respond_errors
    r1 = mock_res
    err = InfrastructureTestDoubles::TaggedError.new('Missing Stripe key', status_code: 503,
                                                                           error_key: 'config.notConfigured')
    fallback = { status: 500, message: 'Fallback', errorKey: 'fallback.err' }
    R.respond_error(r1, err, fallback)
    r2 = mock_res
    R.respond_error(r2, RuntimeError.new('secret'), fallback)
    norm(tagged: { status: r1.status_code, body: r1.body }, untagged: { status: r2.status_code, body: r2.body })
  end
end

# Rate-limit and schema parity checks for @molecule/api-resource.
module ResourceRateAndSchemaChecks
  R = Molecule::Infrastructure::Resource

  def verify_resource_adapters_and_helpers(ref)
    check_adapt_and_request_handler(ref)
    check_route_helpers_and_respond(ref)
    check_resource_rate_limit(ref)
    check_resource_schemas(ref)
  end

  def check_resource_rate_limit(ref)
    calls = []
    Molecule::Bond.bond('rate-limit', build_rl_stub(calls))
    mw = R.rate_limit_resource_route('widgets:create', ->(res) { R.get_user_id(res) })
    r1, r2, nexts = invoke_rl_pair(mw)
    assert_equal ref[:rateLimit], norm(calls:, nextCount: nexts, firstHeaders: r1.headers,
                                       secondStatus: r2.status_code, secondHeaders: r2.headers, secondBody: r2.body)
    check_rate_limit_overrides(calls)
  end

  def build_rl_stub(calls)
    count = 0
    Object.new.tap do |obj|
      obj.define_singleton_method(:consume) do |key, cost = nil, opts = nil|
        calls << { key:, cost:, opts: }
        count += 1
        base = { total: 1, remaining: 0, resetAt: Time.at(5).utc }
        count == 1 ? base.merge(allowed: true) : base.merge(allowed: false, retryAfter: 3)
      end
    end
  end

  def invoke_rl_pair(middleware)
    r1 = mock_res(session: { userId: 'u-9' })
    r2 = mock_res(session: { userId: 'u-9' })
    req = mock_req(ip: '10.0.0.1')
    nexts = 0
    middleware.call(req, r1, -> { nexts += 1 })
    middleware.call(req, r2, -> { nexts += 1 })
    [r1, r2, nexts]
  end

  def check_rate_limit_overrides(calls)
    calls.clear
    mw = R.rate_limit_resource_route('mail:write', ->(res) { R.get_user_id(res) },
                                     { windowMs: 60_000, max: 600, cost: 2 })
    mw.call(mock_req(ip: '1.2.3.4'), mock_res(session: { userId: 'u-1' }), -> {})
    assert_equal [{ key: 'resource:mail:write:actor:u-1', cost: 2, opts: { windowMs: 60_000, max: 600 } }], calls
  end

  def check_resource_schemas(ref)
    widget = R.base_props_schema.extend(name: R.schema.string(min: 2))
    actual = { **base_schema_snapshot,
      pickValid: R.schema.pick(widget, ['name']).safe_parse({ name: 'ok' })[:success],
      responseValid: valid_response_schema? }
    assert_equal ref[:schemas], actual
  end

  def base_schema_snapshot
    ts = '2026-01-01T00:00:00.000Z'
    { idValid: R.id_param_schema.safe_parse({ id: 'task-1' })[:success],
      idEmpty: R.id_param_schema.safe_parse({ id: '' })[:success],
      baseValid: R.base_props_schema.safe_parse({ id: ResourceCrudChecks::FIXED_ID,
                                                  createdAt: ts, updatedAt: ts })[:success],
      baseInvalid: R.base_props_schema.safe_parse({ id: 'bad', createdAt: ts, updatedAt: ts })[:success] }
  end

  def valid_response_schema?
    R.schema.response_schema(R.schema.object(name: R.schema.string))
     .safe_parse({ statusCode: 200, body: { props: { name: 'ok' } } })[:success]
  end
end

# Parity checks for @molecule/api-process-lifecycle-express.
module LifecycleExpressChecks
  LCE = Molecule::Providers::Lifecycle::Express

  def verify_process_lifecycle_express(ref)
    clock = 1_000
    provider = LCE.create_process_lifecycle_provider(consecutive_ready_passes: 2, now: -> { clock },
                                                     logger: InfrastructureTestDoubles::QUIET_LOGGER)
    hook_order = register_lc_items(provider)
    snapshot = collect_lc_lifecycle(provider) { clock += 5 }
    assert_equal ref, norm(snapshot.merge(hookOrder: hook_order, flipMath: flip_math))
  end

  def collect_lc_lifecycle(provider)
    before = lifecycle_snapshot(provider, include_warm: true)
    warmup, ready_passes = run_warmup_and_ready(provider)
    shutdown_data = exercise_shutdown(provider)
    yield
    { before:, warmupReport: warmup, **ready_passes,
      inFlight: exercise_in_flight(provider), **shutdown_data,
      after: lifecycle_snapshot(provider, include_warm: false) }
  end

  def lifecycle_snapshot(provider, include_warm:)
    snap = { state: provider.state, draining: provider.is_draining, live: provider.is_live, ready: provider.is_ready }
    include_warm ? snap.merge(warm: provider.is_warm) : snap
  end

  def run_warmup_and_ready(provider)
    provider.mark_ready
    warmup = provider.run_warmup
    [warmup, { readyPass1: provider.is_ready[:ready], readyPass2: provider.is_ready[:ready] }]
  end

  def register_lc_items(provider)
    order = []
    register_lc_probes(provider)
    register_lc_hooks(provider, order)
    order
  end

  def register_lc_probes(provider)
    provider.register_warmup_step(name: 'warm-ok', run: -> {})
    provider.register_warmup_step(name: 'warm-fail', run: -> { raise 'warm err' })
    provider.register_readiness_check(name: 'db', check: -> { { ok: true, detail: 'pong' } })
    provider.register_readiness_check(name: 'optional', critical: false, check: -> { false })
    provider.register_liveness_check(name: 'loop', check: -> { true })
  end

  def register_lc_hooks(provider, order)
    provider.register_drain_hook(name: 'drain-2', order: 20, run: ->(r) { order << "drain-2:#{r}" })
    provider.register_drain_hook(name: 'drain-1', order: 5, run: ->(r) { order << "drain-1:#{r}" })
    provider.register_shutdown_hook(name: 'shut-2', order: 10, run: -> { order << 'shut-2' })
    provider.register_shutdown_hook(name: 'shut-1', order: 1, run: -> { order << 'shut-1' })
    provider.register_shutdown_hook(name: 'shut-fail', order: 20, run: -> { raise 'shut boom' })
  end

  def exercise_in_flight(provider)
    rel = provider.begin_request
    one = provider.in_flight_requests
    rel.call
    rel.call
    [one, provider.in_flight_requests]
  end

  def exercise_shutdown(provider)
    before_res = mock_res
    LCE.apply_draining_response_headers(provider, before_res, { 'Fly-Replay' => 'elsewhere=true' })
    events = []
    codes = []
    after_res = run_graceful_stop(provider, events, codes)
    { serverEvents: events, exitCodes: codes, drainHeaderBefore: before_res.headers,
      drainHeaderAfter: after_res.headers }
  end

  def run_graceful_stop(provider, events, codes)
    handle = LCE.install_graceful_shutdown(server: fake_server(events), provider:, flip_wait_ms: 0,
                                           drain_timeout_ms: 50, signals: [],
                                           logger: InfrastructureTestDoubles::QUIET_LOGGER, exit: ->(c) { codes << c })
    handle.stop('SIGTERM')
    after_res = mock_res
    LCE.apply_draining_response_headers(provider, after_res, { 'Fly-Replay' => 'elsewhere=true' })
    handle.stop('SIGINT')
    handle.uninstall
    after_res
  end

  def fake_server(events)
    Object.new.tap do |srv|
      srv.define_singleton_method(:close_idle_connections) { events << 'closeIdle' }
      srv.define_singleton_method(:close) { events << 'close' }
      srv.define_singleton_method(:close_all_connections) { events << 'closeAll' }
    end
  end

  def flip_math
    decl = { intervalMs: 15_000, timeoutMs: 2_000 }
    { none: LCE.derived_flip_wait_ms({}), derived: LCE.derived_flip_wait_ms(decl),
      mismatch: LCE.check_healthcheck_consistency(declaration: decl, flip_wait_ms: 5_000),
      consistent: LCE.check_healthcheck_consistency(declaration: decl, flip_wait_ms: 49_000) }
  end
end

# Parity checks for @molecule/api-server-default-express.
module ServerDefaultExpressChecks
  SDE = Molecule::Infrastructure::ServerDefault::Express
  BDE = Molecule::Infrastructure::BondsDefault::Express

  def verify_server_default_express(ref)
    captured = install_error_tracker
    assert_equal ref, norm(classified: classify_express_samples, errCases: run_express_error_cases,
                           capturedErrors: captured, secDev: run_sec_headers('development'),
                           secProd: run_sec_headers('production'))
    verify_express_server_factory_boot
  end

  def verify_express_server_factory_boot
    order = []
    boot = SDE.create_server_factory(
      run_migrations: -> { order << :migrate },
      setup_bonds: -> { wire_express_middleware_for_boot(order) },
      get_router: -> { build_boot_router(order) },
      lifecycle: { signals: [] }
    )
    srv = boot.call(4123)
    assert_equal [%i[migrate bonds router], 200, false],
                 [order, srv.inject(url: '/health')[:status], srv.get_setting('x-powered-by')]
  end

  def wire_express_middleware_for_boot(order)
    order << :bonds
    BDE.setup.setup_middleware_body_parser_express
    BDE.setup.setup_middleware_cookie_parser_express
    BDE.setup.setup_middleware_cors_express
  end

  def build_boot_router(order)
    order << :router
    Molecule::Infrastructure::ServerExchange::Router.new
  end

  def install_error_tracker
    captured = []
    tracker = Object.new
    tracker.define_singleton_method(:capture_exception) do |err, ctx|
      captured << { message: err.respond_to?(:message) ? err.message : err.to_s, ctx: }
    end
    Molecule::ErrorTracking.provider = tracker
    captured
  end

  def classify_express_samples
    tagged = InfrastructureTestDoubles::TaggedError.new('Stripe missing', status_code: 503,
                                                                          error_key: 'config.notConfigured')
    { tagged: SDE.classify_tagged_error(tagged),
      parseFailed: SDE.classify_tagged_error({ type: 'entity.parse.failed' }),
      tooLarge: SDE.classify_tagged_error({ type: 'entity.too.large' }),
      untagged: SDE.classify_tagged_error({ statusCode: 403, message: 'AWS denied' }) }
  end

  def run_express_error_cases
    tagged = InfrastructureTestDoubles::TaggedError.new('Missing Stripe key', status_code: 503,
                                                                              error_key: 'config.notConfigured')
    ['Unauthorized', 'Unauthorized.', tagged, RuntimeError.new('secret pg connection string')].map do |err|
      res = mock_res
      SDE.error_middleware(err, mock_req(method: 'POST', original_url: '/api/items'), res)
      { status: res.status_code, body: res.body }
    end
  end

  def run_sec_headers(env_name)
    res = mock_res
    SDE.security_headers_middleware(env: { 'NODE_ENV' => env_name }).call({}, res, -> {})
    res.headers
  end
end

# Parity checks for @molecule/api-server-default-hono.
module ServerDefaultHonoChecks
  SDH = Molecule::Infrastructure::ServerDefault::Hono

  def verify_server_default_hono(ref)
    captured = install_error_tracker
    missing_err = assert_raises(RuntimeError) { SDH.create_server(mount: ->(_r) {}) }.message
    wire_hono_middleware
    actual = build_hono_outcomes(build_hono_test_app, missing_err, captured)
    assert_hono_parity(ref, actual)
  end

  def assert_hono_parity(ref, actual)
    assert_equal ref.except(:health), actual.except(:health)
    assert_equal ref[:health].except(:body), actual[:health].except(:body)
    assert_equal 'ok', JSON.parse(actual[:health][:body])['status']
  end

  def wire_hono_middleware
    Molecule::Middleware::Body.parser = Molecule::Middleware::Body::Parser.new(profile: :hono, global: true)
    Molecule::Middleware::Cookies.parser = Molecule::Middleware::Cookies::Parser.new(nil, profile: :hono)
    Molecule::Middleware::Cors.provider = Molecule::Middleware::Cors::Policy.new(
      profile: :hono, origin: ['https://app.test'], credentials: true
    )
  end

  def build_hono_test_app
    SDH.create_server(production: true, mount: method(:mount_hono_routes))
  end

  def mount_hono_routes(router)
    router.get('/ping') { |req, res, _n| res.json(query: req.query) }
    router.post('/echo') { |req, res, _n| res.json(body: req.body, rawBody: req.raw_body) }
    router.get('/unauth') { |_req, res, nxt| forward_hono_unauth(res, nxt) }
    router.get('/tagged') { |_req, _res, _n| raise tagged_hono_error }
    router.get('/boom') { |_req, _res, _n| raise 'db password leak' }
  end

  def forward_hono_unauth(res, nxt)
    res.set_header('authorization', 'Bearer leak')
    nxt.call('Unauthorized.')
  end

  def tagged_hono_error
    InfrastructureTestDoubles::TaggedError.new('Config missing', status_code: 503, error_key: 'config.notConfigured')
  end

  def build_hono_outcomes(app, missing_err, captured)
    norm(missingBondsErr: missing_err, health: hono_reply(app.inject(url: '/health')),
         ping: hono_reply(app.inject(url: '/api/ping?tag=a&tag=b')),
         echo: hono_reply(app.inject(method: 'POST', url: '/api/echo',
                                     headers: { 'content-type' => 'application/json' },
                                     raw: JSON.generate(hello: 'hono'))),
         **build_hono_error_outcomes(app), capturedErrors: captured)
  end

  def build_hono_error_outcomes(app)
    { unauth: hono_reply(app.inject(url: '/api/unauth')),
      tagged: hono_reply(app.inject(url: '/api/tagged')),
      boom: hono_reply(app.inject(url: '/api/boom')),
      notFound: hono_reply(app.inject(url: '/api/missing')) }
  end

  def hono_reply(res)
    hdr = res[:headers]
    { status: res[:status], contentType: hdr['content-type'], xFrame: hdr['x-frame-options'],
      hsts: hdr['strict-transport-security'], authorization: hdr['authorization'], body: res[:body] }
  end
end

# Parity checks for bonds-default-{express,hono}.
module BondsDefaultPublishedChecks
  BDE = Molecule::Infrastructure::BondsDefault::Express
  BDH = Molecule::Infrastructure::BondsDefault::Hono

  def verify_bonds_default_express(ref)
    store = InfrastructureTestDoubles::MemoryStore.new
    store.rows['docs:doc-1'] = { id: 'doc-1', owner_id: 'u-1', user_id: 'u-1', title: 'Owned' }
    Molecule::Database.store = store
    assert_equal ref, norm(collect_bonds_express_checks)
    verify_express_dev_fallbacks
    verify_express_billing_router
  end

  def verify_express_billing_router
    tiers = [{ key: 'pro', name: 'Pro', prices: [{ period: 'month', price: '$10', stripePriceId: 'price_pro_m' }] }]
    router = BDE.create_billing_router(get_pricing_tiers: -> { tiers }, plan_keys: { proMonthly: 'pro_monthly' })
    assert_equal ['pro_monthly'], Molecule::Infrastructure::BondsDefault::ExpressBilling.registered_plans.keys
    assert_billing_tier_and_checkout(router)
  end

  def assert_billing_tier_and_checkout(router)
    res_tiers = mock_res
    router.handle(mock_req(method: 'GET', path: '/tiers'), res_tiers, -> {})
    assert_equal 'pro', res_tiers.body[:data].first[:key]
    res_no_price = mock_res(session: { userId: 'u-1' })
    router.handle(mock_req(method: 'POST', path: '/checkout', body: {}), res_no_price, -> {})
    assert_equal 400, res_no_price.status_code
    assert_billing_unauth_and_unavailable(router)
  end

  def assert_billing_unauth_and_unavailable(router)
    res_unauth = mock_res
    router.handle(mock_req(method: 'POST', path: '/checkout', body: { priceId: 'price_pro_m' }), res_unauth, -> {})
    assert_equal 401, res_unauth.status_code
    res_unconf = mock_res(session: { userId: 'u-1' })
    router.handle(mock_req(method: 'POST', path: '/checkout', body: { priceId: 'price_pro_m' }), res_unconf, -> {})
    assert_equal 503, res_unconf.status_code
  end

  def verify_express_dev_fallbacks
    BDE.setup.setup_emails_mailgun(env: { 'NODE_ENV' => 'development' })
    assert_instance_of Molecule::Providers::Capture, Molecule::Emails.transport
    BDE.setup.setup_emails_mailgun(env: { 'NODE_ENV' => 'production' }, mailgun_provider: :prod_mailgun)
    assert_equal :prod_mailgun, Molecule::Emails.transport
  end
end

# Express bond error, schema, and auth-event parity checks.
module BondsDefaultExpressHelperChecks
  BDE = Molecule::Infrastructure::BondsDefault::Express
  BDH = Molecule::Infrastructure::BondsDefault::Hono

  def collect_bonds_express_checks
    miss = mock_res
    auth_res, auth_next = run_require_auth_check
    { reqUserMiss: { id: BDE.require_user(miss), status: miss.status_code, body: miss.body },
      reqUserHit: BDE.require_user(mock_res(session: { userId: 'u-2' })),
      paramId: [BDE.get_param_id(mock_req(params: { id: 'p1' })),
                BDE.get_param_id(mock_req(params: { id: %w[p2 p3] }))],
      ownership: ownership_cases,
      requireAuth: { status: auth_res.status_code, body: auth_res.body, next: auth_next },
      **express_error_and_schema_checks }
  end

  def express_error_and_schema_checks
    val = mock_res
    BDE.validation_error(val, [{ path: ['title'], message: 'required' }])
    internal = mock_res
    BDE.internal_error(internal, RuntimeError.new('cause'))
    { validationError: { status: val.status_code, body: val.body },
      internalError: { status: internal.status_code, body: internal.body },
      schemas: express_schema_cases, authEvents: run_auth_event_checks }
  end

  def run_require_auth_check
    res = mock_res
    count = 0
    BDE.require_auth.call({}, res, -> { count += 1 })
    [res, count]
  end

  def ownership_cases
    { match: BDE.require_ownership('docs', 'doc-1', 'u-1'),
      wrong: BDE.require_ownership('docs', 'doc-1', 'u-2'),
      missing: BDE.require_ownership('docs', 'doc-x', 'u-1'),
      userMatch: BDE.require_user_ownership('docs', 'doc-1', 'u-1'),
      userWrong: BDE.require_user_ownership('docs', 'doc-1', 'u-2') }
  end

  def express_schema_cases
    { idValid: BDE.id_param_schema.safe_parse({ id: 'abc' })[:success],
      idEmpty: BDE.id_param_schema.safe_parse({ id: '' })[:success],
      uuidValid: BDE.uuid_param_schema.safe_parse({ id: ResourceCrudChecks::FIXED_ID })[:success],
      uuidInvalid: BDE.uuid_param_schema.safe_parse({ id: 'abc' })[:success] }
  end

  def run_auth_event_checks
    events = []
    analytics = Object.new
    analytics.define_singleton_method(:track) { |ev| events << ev }
    Molecule::Bond.bond('analytics', analytics)
    middleware = BDE.track_auth_event('user.login')
    emit_auth_response(middleware, 200)
    emit_auth_response(middleware, 401)
    events
  end

  def emit_auth_response(middleware, code)
    res = mock_res
    res.status(code)
    middleware.call(mock_req(method: 'POST', params: { id: 'u-7' }), res, -> {})
    res.emit('finish')
  end

  def verify_bonds_default_hono(ref)
    half_err, no_jwt = capture_hono_setup_errors
    BDH.setup_default_bonds(env: { 'JWT_HMAC_SECRET' => 'a' * 32, 'APP_ORIGIN' => 'https://hono.test' })
    slots = ref[:bonded].map(&:first).map { |slot| [slot, Molecule::Bond.bonded?(slot)] }
    assert_equal ref, norm(halfDbErr: half_err, noJwtErr: no_jwt, bonded: slots, **verify_hono_crypto)
  end

  def capture_hono_setup_errors
    half = assert_raises(ArgumentError) do
      BDH.setup_default_bonds(pool: {}, env: { 'JWT_HMAC_SECRET' => 's' * 32 })
    end.message
    no_jwt = assert_raises(ArgumentError) { BDH.setup_default_bonds(env: {}) }.message
    [half, no_jwt]
  end

  def verify_hono_crypto
    token = Molecule::Jwt.sign({ sub: 'u-hono' })
    hash = Molecule::Password.hash_password('correct-horse')
    { configOrigin: Molecule::Config.get('APP_ORIGIN'),
      jwtSub: Molecule::Jwt.verify(token)['sub'],
      passwordMatches: Molecule::Password.compare('correct-horse', hash) }
  end
end

# Behavioral parity tests for the 6 published infrastructure/lifecycle packages.
class InfrastructurePublishedTest < Minitest::Test
  include ResourceCrudChecks
  include ResourceAdapterChecks
  include ResourceRateAndSchemaChecks
  include LifecycleExpressChecks
  include ServerDefaultExpressChecks
  include ServerDefaultHonoChecks
  include BondsDefaultPublishedChecks
  include BondsDefaultExpressHelperChecks

  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/infrastructure_published.mjs'))
  raise 'Published infrastructure reference unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::Bond.reset
    Molecule::Bond.bond(:logger, InfrastructureTestDoubles::QUIET_LOGGER)
  end

  def teardown
    Molecule::ProcessLifecycle.reset_registrations_for_tests
    Molecule::Infrastructure::ServerDefault::Express.reset_for_tests
    Molecule::Providers::Lifecycle::Express.reset_default_provider_for_tests
    Molecule::Infrastructure::BondsDefault::ExpressBilling.reset_registered_plans_for_tests
    Molecule::Bond.reset
  end

  def test_resource
    verify_resource_crud(REF[:resource])
    verify_resource_adapters_and_helpers(REF[:resource])
  end

  def test_process_lifecycle_express = verify_process_lifecycle_express(REF[:processLifecycleExpress])
  def test_server_default_express = verify_server_default_express(REF[:serverDefaultExpress])
  def test_server_default_hono = verify_server_default_hono(REF[:serverDefaultHono])
  def test_bonds_default_express = verify_bonds_default_express(REF[:bondsDefaultExpress])
  def test_bonds_default_hono = verify_bonds_default_hono(REF[:bondsDefaultHono])

  private

  def norm(value) = JSON.parse(JSON.generate(value), symbolize_names: true)
  def mock_res(locals = {}) = InfrastructureTestDoubles::MockResponse.new(locals)
  def mock_req(**attrs) = InfrastructureTestDoubles::MockRequest.new(**attrs)
end
