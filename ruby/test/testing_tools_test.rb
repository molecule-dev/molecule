# frozen_string_literal: true

require 'fileutils'
require 'json'
require 'minitest/autorun'
require 'net/http'
require 'open3'
require 'tmpdir'
require 'uri'
require_relative '../lib/molecule/testing/mock_server'
require_relative '../lib/molecule/testing/testing'

module TestingToolsMockServerFixtures
  MS = Molecule::Testing::MockServer

  SEMANTIC_FIELDS = %w[
    id first_name last_name name title email amount currency description category institution
    status created_at target_date totalRevenue totalPosts streakDays rating year color sku
    tags city postal_code image_url product_name unknownField
  ].freeze

  TEST_SCHEMA = {
    type: 'ZodObject',
    shape: {
      name: { type: 'ZodString' },
      amount: { type: 'ZodNumber', constraints: { positive: true } },
      qty: { type: 'ZodNumber', constraints: { min: 1, max: 10, int: true } },
      active: { type: 'ZodBoolean' },
      role: { type: 'ZodEnum', enumValues: %w[admin member guest] },
      note: { type: 'ZodOptional', innerType: { type: 'ZodString' } },
      tier: { type: 'ZodDefault', defaultValue: 'pro', innerType: { type: 'ZodString' } },
      items: { type: 'ZodArray', constraints: { min: 2 }, elementType: { type: 'ZodString' } }
    }
  }.freeze

  FIXTURE_FILES = {
    'products.json' => [{ id: 'p-1', name: 'Headphones', price: 100 }, { id: 'p-2', name: 'Watch', price: 250 }],
    'users.json' => [{ id: 'u-1', name: 'Ada Lovelace', email: 'ada@example.com' }],
    'cart.json' => [{ id: 'c-1', quantity: 2, product: { id: 'p-1', price: 1000 } }],
    'reports.json' => { 'sales-summary' => { total: 5000, orders: 42 } },
    'admin.json' => { dashboard: { activeUsers: 12 }, audit: [{ id: 'a-1', action: 'login' }] }
  }.freeze

  PRODUCTS_TS = 'const createSchema = z.object({ name: z.string().min(2), price: z.number().positive(), ' \
                "status: z.enum(['active', 'draft']).default('active') })\n" \
                "router.get('/', async (req, res) => { const userId = getUserId(res); " \
                "res.json({ data: items, total: 2 }) })\n" \
                "router.post('/', validateBody(createSchema), async (req, res) => { res.json(created) })\n"

  def write_mock_server_fixtures(tmp_dir)
    fix_dir = File.join(tmp_dir, 'fixtures')
    hand_dir = File.join(tmp_dir, 'handlers')
    FileUtils.mkdir_p([fix_dir, hand_dir])
    FIXTURE_FILES.each { |name, payload| File.write(File.join(fix_dir, name), JSON.generate(payload)) }
    write_handler_ts_files(hand_dir)
    [fix_dir, hand_dir]
  end

  def write_handler_ts_files(hand_dir)
    idx_src = "router.use('/products', products)\nrouter.use('/analytics', analytics)\n"
    File.write(File.join(hand_dir, 'index.ts'), idx_src)
    File.write(File.join(hand_dir, 'products.ts'), PRODUCTS_TS)
    analytics_ts = "router.get('/summary', async (req, res) => { res.json({ totalRevenue, totalViews, points }) })\n"
    File.write(File.join(hand_dir, 'analytics.ts'), analytics_ts)
  end
end

module TestingToolsMockServerChecks
  MS = Molecule::Testing::MockServer

  def verify_seed_and_semantic(ref)
    seed = MS.seed_from_path('online-store', '/products')
    rng = MS.create_seeded_random(seed)
    assert_equal ref['seedHelpers'], build_seed_summary(seed, rng, MS.create_seeded_random(12_345))
    sem_rng = MS.create_seeded_random(999)
    sem = TestingToolsMockServerFixtures::SEMANTIC_FIELDS.each_with_index.to_h do |field, idx|
      [field, MS.apply_semantic_rules(field, sem_rng, idx)]
    end
    assert_equal ref['semanticValues'], sem
  end

  def build_seed_summary(seed, rng, rng2)
    {
      'fixtureNow' => MS::FIXTURE_NOW.utc.iso8601(3), 'seed' => seed,
      'rngSamples' => Array.new(8) { rng.call }, 'pick' => MS.pick(rng2, %w[alpha beta gamma delta]),
      'randomInt' => MS.random_int(rng2, 10, 50), 'randomDollars' => MS.random_dollars(rng2, 5, 250),
      'recentDate' => MS.recent_date(rng2, 30), 'futureDate' => MS.future_date(rng2, 90), 'uuid' => MS.seeded_uuid(rng2)
    }
  end

  def verify_walker_and_states(ref)
    schema = TestingToolsMockServerFixtures::TEST_SCHEMA
    assert_equal ref['walkerOut'], {
      'walked' => MS.walk_schema(schema, 'root', MS.create_seeded_random(777), 0),
      'record' => MS.generate_record(schema, MS.create_seeded_random(555), 0),
      'records' => MS.generate_records(schema, 2, 'demo', '/items')
    }
    verify_state_codes(ref['states'])
  end

  STATE_PAIRS = [
    [{ state: 'success' }.freeze, 'GET'].freeze, [{ state: 'success' }.freeze, 'POST'].freeze,
    [{ state: 'success' }.freeze, 'DELETE'].freeze, [{ state: 'empty' }.freeze, 'GET'].freeze,
    [{ state: 'error' }.freeze, 'GET'].freeze, [{ state: 'unauthorized' }.freeze, 'GET'].freeze,
    [{ state: 'success', statusCode: 202 }.freeze, 'POST'].freeze
  ].freeze

  def verify_state_codes(expected)
    assert_equal [expected['defaults'], expected['maxDelay']],
                 [JSON.parse(JSON.generate(MS::DEFAULT_STATES)), MS::MAX_MOCK_DELAY_MS]
    assert_equal(expected['codes'], STATE_PAIRS.map { |st, meth| MS.get_status_code(st, meth) })
  end

  def verify_router_and_pools(ref, fix_dir, built)
    pool = MS.load_fixtures_from_directory(fix_dir, 'store')
    assert_equal [ref['poolResourceKeys'], ref['poolReportKeys']],
                 [pool[:resources].keys.sort, pool[:reports].keys.sort]
    verify_router_paths(ref['router'])
    verify_route_matching(ref['router'], built)
  end

  def verify_router_paths(r_ref)
    assert_equal r_ref['apiPaths'], [MS.to_api_path('/posts'), MS.to_api_path('/api/posts')]
    assert_equal r_ref['paramCounts'], [MS.param_count('/api/posts'), MS.param_count('/api/posts/:id/comments/:cid')]
    assert_equal r_ref['compiledParams'], MS.compile_route_path('/api/posts/:id/comments/:cid')[:paramNames]
  end

  def verify_route_matching(r_ref, built)
    routes = MS.compile_fixture_routes(built[:endpoints])
    assert_equal r_ref['matchProducts'], MS.match_fixture_route(routes, 'GET', '/api/products')[:route][:key]
    assert_equal r_ref['matchAnalytics'], MS.match_fixture_route(routes, 'GET', '/api/analytics/summary')[:route][:key]
    verify_unmatched_routes(r_ref['unmatched'])
  end

  def verify_unmatched_routes(expected)
    unmatched = [MS.unmatched_fixture_response('GET'), MS.unmatched_fixture_response('DELETE'),
                 MS.unmatched_fixture_response('POST'), MS.unmatched_fixture_response('GET', { state: 'error' })]
    assert_equal expected, JSON.parse(JSON.generate(unmatched))
  end
end

module TestingToolsMockServerHttpChecks
  MS = Molecule::Testing::MockServer

  def verify_live_http(expected, fix_dir, hand_dir)
    server = MS.create_mock_server(appType: 'store', fixturesPath: fix_dir, handlersPath: hand_dir,
                                   port: 0, logging: false)
    base = "http://#{server.host}:#{server.port}"
    verify_http_responses(base, expected)
    verify_server_overrides(server, base, expected)
  ensure
    server&.close
  end

  def verify_http_responses(base, expected)
    assert_equal expected['rHealth'], JSON.parse(Net::HTTP.get(URI("#{base}/health")))
    assert_equal expected['rProducts'], JSON.parse(Net::HTTP.get(URI("#{base}/api/products")))
    assert_equal expected['rEmpty'], JSON.parse(Net::HTTP.get(URI("#{base}/api/products?_state=empty")))
    verify_http_edge_responses(base, expected)
  end

  def verify_http_edge_responses(base, expected)
    bad = Net::HTTP.get_response(URI("#{base}/api/products?_state=bogus"))
    unmatched = Net::HTTP.get_response(URI("#{base}/api/does-not-exist"))
    assert_equal [expected['rBadStateHeader'], expected['rUnmatchedHeader'], expected['rUnmatchedBody']],
                 [bad['x-mock-invalid-state'], unmatched['x-mock-unmatched'], JSON.parse(unmatched.body)]
  end

  def verify_server_overrides(server, base, expected)
    server.set_state('GET /products', { state: 'error', statusCode: 503 })
    status1 = Net::HTTP.get_response(URI("#{base}/api/products?_state=success")).code.to_i
    server.clear_state('GET /products')
    status2 = Net::HTTP.get_response(URI("#{base}/api/products")).code.to_i
    assert_equal [expected['rOverrideStatus'], expected['rClearedStatus']], [status1, status2]
  end

  def verify_fixture_fetch(expected, serialized)
    assert_equal expected['persona'], MS.default_persona(serialized)
    client = MS.create_fixture_fetch({ fixtures: serialized, now: -> { Time.utc(2026, 4, 1, 12, 0, 0) },
                                       origin: 'http://localhost' })
    verify_fixture_fetch_auth(client, expected)
    assert_equal expected['ffDetail'], client.call('/api/products/p-2')[:body]
    patched = client.call('/api/products/p-2', { method: 'PATCH', body: JSON.generate({ price: 299 }) })
    assert_equal expected['ffPatch'], patched[:body]
  end

  def verify_fixture_fetch_auth(client, expected)
    assert_equal expected['ffMe'], client.call('/api/users/me')[:body]
    assert_equal expected['ffLogoutStatus'], client.call('/api/users/logout', { method: 'POST' })[:status]
    assert_equal expected['ffSignedOutMe'], client.call('/api/users/me')[:status]
    assert_equal expected['ffLogin'], client.call('/api/users/login', { method: 'POST' })[:body]
  end
end

module TestingToolsTestingHelpers
  MT = Molecule::Testing

  def verify_mock_db(expected)
    db = MT.create_mock_database
    db.query_result = { rows: [{ id: 99 }], rowCount: 1 }
    db.enqueue_query_result({ rows: [{ id: 1 }], rowCount: 1 })
    db.enqueue_query_result({ rows: [{ id: 2 }], rowCount: 1 })
    actual = run_db_sequence(db)
    assert_equal expected, JSON.parse(JSON.generate(actual))
  end

  def run_db_sequence(db)
    q1 = db.query('SELECT 1', [1])
    q2 = db.connect.query('SELECT 2')
    tx = db.transaction
    q3 = tx.query('SELECT 3')
    tx.commit
    snap = { q1:, q2:, q3:, dbStats: db.stats, dbQueries: db.queries.dup }
    db.reset
    snap.merge(qAfterReset: db.query('SELECT 4'))
  end

  def verify_mock_cache(expected)
    cache = MT.create_mock_cache
    cache.set('a', 1, { tags: ['t1'] })
    cache.set_many([['b', 2], ['c', 3]], { tags: %w[t1 t2] })
    actual = collect_cache_checks(cache)
    assert_equal expected, JSON.parse(JSON.generate(actual))
  end

  def collect_cache_checks(cache)
    actual = { cacheHasA: cache.has?('a'), cacheMany: cache.get_many(%w[a b missing]),
               cacheDelA: cache.delete('a'), cacheOrSet: cache.get_or_set('d') { 42 } }
    cache.invalidate_tag('t1')
    actual.merge(cacheAfterTag: [cache.get('b'), cache.get('d')])
  end

  def verify_mock_email(expected)
    email = MT.create_mock_email
    res = email.send_mail({ to: ['a@x.com', { address: 'b@x.com' }], subject: 'Hi', text: 'yo' })
    email.fail_next(StandardError.new('SMTP down'))
    err = assert_raises(StandardError) { email.send_mail({ to: 'c@x.com', subject: 'Fail' }) }.message
    after = email.send_mail({ to: 'c@x.com', subject: 'Ok' })
    assert_equal expected, JSON.parse(JSON.generate(email_summary(res, email, err, after)))
  end

  def email_summary(res, email, err, after)
    { accepted: res[:accepted], rejected: res[:rejected], response: res[:response],
      sentCount: email.sent_messages.length, mailErr: err, afterFailAccepted: after[:accepted] }
  end

  def verify_mock_logger(expected)
    logger = MT.create_mock_logger
    logger.info('hello', 1)
    logger.error('boom', { code: 5 })
    info = logger.get_logs_by_level('info').map { |log| log.slice(:level, :message, :args) }
    actual = { logInfo: info, logLevel: logger.level, totalLogs: logger.logs.length }
    assert_equal expected, JSON.parse(JSON.generate(actual))
  end

  def verify_mock_queue(expected)
    q_prov = MT.create_mock_queue
    queue = q_prov.queue('jobs')
    msg_id = queue.send({ id: 'm1', body: { task: 'x' } })
    batch_ids = queue.send_batch([{ id: 'm2', body: 2 }, { id: 'm3', body: 3 }])
    recvd = queue.receive({ maxMessages: 2 })
    recvd[0][:ack].call
    actual = { msgId: msg_id, batchIds: batch_ids, recvdIds: recvd.map { |r| r[:id] },
               qSizeAfterAck: queue.size, qList: q_prov.list_queues }
    assert_equal expected, JSON.parse(JSON.generate(actual))
  end

  def verify_fixtures(expected)
    stamp = '2026-01-01T00:00:00.000Z'
    user = MT.create_user_fixture({ id: 'u1', username: 'alice', email: 'a@b.c', name: 'Alice',
                                    createdAt: stamp, updatedAt: stamp })
    dev = MT.create_device_fixture({ id: 'd1', userId: 'u1', createdAt: stamp, updatedAt: stamp })
    sess = MT.create_session_fixture({ userId: 'u1', deviceId: 'd1', token: 'tok',
                                       expiresAt: '2026-01-08T00:00:00.000Z' })
    actual = { userFix: user, devFix: dev, sessFix: sess, manyFix: MT.create_many(->(idx) { { idx: } }, 3) }
    assert_equal expected, JSON.parse(JSON.generate(actual))
  end

  def verify_async_helpers(expected)
    checks = 0
    MT.wait_for(-> { (checks += 1) >= 2 }, { timeout: 500, interval: 5 })
    deferred = MT.create_deferred
    deferred.resolve('done!')
    caught = MT.expect_throws(-> { raise StandardError, 'Expected function to throw' })
    verify_spy_and_random(expected, checks, deferred.promise.value, caught.message)
  end

  def verify_spy_and_random(expected, checks, def_val, caught_msg)
    spy, spy_ok = run_spy_sample
    actual = { waitForChecks: checks, defVal: def_val, caughtSentinelMsg: caught_msg,
               spyOk: spy_ok, spyCount: spy.call_count, spyCalls: spy.calls, **random_checks }
    assert_equal expected, JSON.parse(JSON.generate(actual))
  end

  def run_spy_sample
    spy = MT.create_spy { |num| num.negative? ? raise(StandardError, 'neg') : num * 2 }
    spy_ok = spy.call(5)
    assert_raises(StandardError) { spy.call(-1) }
    [spy, spy_ok]
  end

  def random_checks
    { randStrLen: MT.random_string(12).length,
      randEmailSuffix: MT.random_email.end_with?('@test.molecule.dev'), randUuidLen: MT.random_uuid.length }
  end
end

class TestingToolsTest < Minitest::Test
  include TestingToolsMockServerFixtures
  include TestingToolsMockServerChecks
  include TestingToolsMockServerHttpChecks
  include TestingToolsTestingHelpers

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/testing_tools.mjs'))
  raise 'Published testing_tools reference unavailable' unless status.success?

  REF = JSON.parse(output)

  def test_mock_server
    ref = REF['mockServer']
    verify_seed_and_semantic(ref)
    verify_walker_and_states(ref)
    Dir.mktmpdir do |tmp_dir|
      fix_dir, hand_dir = write_mock_server_fixtures(tmp_dir)
      verify_scanned_and_built(ref, fix_dir, hand_dir)
    end
  end

  def test_testing
    ref = REF['testing']
    verify_mock_db(ref['db'])
    verify_mock_cache(ref['cache'])
    verify_mock_email(ref['email'])
    verify_mock_logger(ref['logger'])
    verify_mock_queue(ref['queue'])
    verify_fixtures(ref['fixtures'])
    verify_async_helpers(ref['helpers'])
  end

  private

  def verify_scanned_and_built(ref, fix_dir, hand_dir)
    scanned = MS.scan_handlers(hand_dir, 'store')[:endpoints].map { |ep| normalize_scanned(ep) }
    assert_equal ref['scannedEndpoints'], JSON.parse(JSON.generate(scanned))
    built = verify_built_fixtures(ref, fix_dir, hand_dir)
    verify_router_and_pools(ref, fix_dir, built)
    verify_live_http(ref['http'], fix_dir, hand_dir)
    verify_fixture_fetch(ref['browser'], MS.serialize_fixture_set(built))
  end

  def verify_built_fixtures(ref, fix_dir, hand_dir)
    built = MS.build_mock_fixture_set(appType: 'store', fixturesPath: fix_dir, handlersPath: hand_dir, logging: false)
    assert_equal ref['builtKeys'], built[:endpoints].keys.sort
    assert_equal ref['analyticsSummary'], built[:endpoints]['GET /api/analytics/summary'][:successResponse]
    assert_equal ref['cartEnvelope'], built[:endpoints]['GET /api/cart'][:successResponse]
    built
  end

  def normalize_scanned(endpoint)
    { method: endpoint[:method], path: endpoint[:path], requiresAuth: endpoint[:requiresAuth],
      hints: endpoint[:responseHints], bodySchema: endpoint[:bodySchema] }
  end
end
