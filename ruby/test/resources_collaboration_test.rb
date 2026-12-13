# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require 'time'
require_relative '../lib/molecule/providers/sql/pool'
require_relative '../lib/molecule/providers/sql/store'
require_relative '../lib/molecule/resources/collaboration/registry'

# Compact request/trace runner for resource parity scenarios.
class CollabScenarioRunner
  C = Molecule::Resources::Collaboration
  USERS = {
    u1: '11111111-1111-4111-8111-111111111111',
    u2: '22222222-2222-4222-8222-222222222222',
    u3: '33333333-3333-4333-8333-333333333333'
  }.freeze
  MISSING_UUID = '99999999-9999-4999-8999-999999999999'

  attr_reader :trace

  def initialize(handlers: nil, router: nil)
    @handlers = handlers
    @router = router
    @trace = {}
  end

  def step(name, action, **opts)
    req = C::Request.new(params: opts[:params] || {}, query: opts[:query] || {}, body: opts[:body] || {})
    res = build_response(opts[:as])
    @handlers.fetch(action).call(req, res)
    record(name, res)
  end

  def route(name, verb, path, **opts)
    req = C::Request.new(method: verb, path:, query: opts[:query] || {}, body: opts[:body] || {})
    res = build_response(opts[:as])
    @router.dispatch(req, res)
    record(name, res)
  end

  def middleware(name, action, **opts)
    req = C::Request.new(params: opts[:params] || {})
    res = build_response(opts[:as])
    @handlers.fetch(action).call(req, res, -> {})
    @trace[name] = { 'status' => res.status_code, 'data' => JSON.parse(JSON.generate(res.body)) }
  end

  def val(step_name, *keys)
    @trace.dig(step_name, 'data', *keys)
  end

  private

  def build_response(actor)
    session = session_for(actor)
    C::Response.new(locals: session ? { session: } : {})
  end

  def session_for(actor)
    case actor
    when :u1, :u2, :u3 then { userId: USERS.fetch(actor) }
    when :admin then { userId: USERS[:u1], role: 'admin' }
    when :is_admin then { userId: USERS[:u1], isAdmin: true }
    end
  end

  def record(name, res)
    @trace[name] = {
      'status' => res.status_code,
      'headers' => res.headers,
      'data' => JSON.parse(JSON.generate(res.body))
    }
  end
end

# Shared trace normalizer and in-memory SQLite harness.
module CollabTraceSupport
  UUID_RE = /\A[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\z/i
  TIME_KEYS = %w[createdAt updatedAt deletedAt joinedAt expiresAt acceptedAt checkedAt startedAt resolvedAt
                 confirmedAt unsubscribedAt created_at updated_at last_activity_at lastActiveAt].freeze
  TOKEN_KEYS = %w[token confirmToken unsubscribeToken].freeze
  FIXED_UUIDS = (CollabScenarioRunner::USERS.values + [CollabScenarioRunner::MISSING_UUID]).freeze

  def with_collab_db(resource_mod)
    pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
    Molecule::Database.pool = pool
    Molecule::Database.store = Molecule::Providers::Sql::Store.new(pool)
    yield if block_given?
    resource_mod.prepare
  end

  def cleanup_collab_db
    Molecule::Database.pool&.close
    Molecule::Bond.reset
  end

  def seed_users(count)
    Molecule::Database.query('CREATE TABLE IF NOT EXISTS "users" ("id" UUID PRIMARY KEY, "email" TEXT NOT NULL)')
    rows = [[CollabScenarioRunner::USERS[:u1], 'owner@example.test'],
            [CollabScenarioRunner::USERS[:u2], 'bob@example.test'],
            [CollabScenarioRunner::USERS[:u3], 'carol@example.test']].first(count)
    rows.each { |pair| Molecule::Database.query('INSERT INTO "users" ("id", "email") VALUES ($1, $2)', pair) }
  end

  def assert_trace_match(ref_trace, act_trace, sort_keys: {})
    assert_equal ref_trace.keys, act_trace.keys
    ref_ids = {}
    act_ids = {}
    ref_trace.each_key do |step|
      expected = normalize_step(ref_trace[step], ref_ids, sort_keys[step])
      actual = normalize_step(act_trace[step], act_ids, sort_keys[step])
      assert_equal expected, actual, "Mismatch at step #{step}"
    end
  end

  def normalize_step(step, id_map, sort_key)
    { 'status' => step['status'], 'headers' => step['headers'],
      'data' => normalize_value(step['data'], id_map, sort_key) }
  end

  def normalize_value(val, id_map, sort_key = nil)
    return normalize_array(val, id_map, sort_key) if val.is_a?(Array)
    return normalize_hash(val, id_map, sort_key) if val.is_a?(Hash)

    val
  end

  def normalize_array(arr, id_map, sort_key)
    items = arr.map { |item| normalize_value(item, id_map) }
    sort_key ? items.sort_by { |item| sort_field(item, sort_key) } : items
  end

  def sort_field(item, sort_key)
    item.is_a?(Hash) ? item[sort_key].to_s : item.to_s
  end

  def normalize_hash(hash, id_map, sort_key)
    hash.transform_values.with_index do |val, idx|
      normalize_entry(hash.keys[idx], val, id_map, sort_key)
    end
  end

  def normalize_entry(key, val, id_map, sort_key)
    return normalize_string_entry(key, val, id_map) if val.is_a?(String)
    return normalize_array(val, id_map, sort_key) if key == 'data' && val.is_a?(Array) && sort_key

    normalize_value(val, id_map)
  end

  def normalize_string_entry(key, val, id_map)
    return normalize_time(val) if TIME_KEYS.include?(key)
    return (id_map["tok:#{val}"] ||= "tok-#{id_map.length + 1}") if TOKEN_KEYS.include?(key)
    return (id_map[val] ||= "uuid-#{id_map.length + 1}") if dynamic_uuid?(val)

    val
  end

  def dynamic_uuid?(val)
    UUID_RE.match?(val) && !FIXED_UUIDS.include?(val)
  end

  def normalize_time(val)
    Time.iso8601(val)
    '<iso-time>'
  end
end

# Workspace scenario steps.
module WorkspaceScenario
  module_function

  def run
    runner = CollabScenarioRunner.new(handlers: CollabScenarioRunner::C::Workspace.request_handler_map)
    crud_create(runner)
    crud_read_update(runner)
    invites_part1(runner)
    invites_part2(runner)
    members_part1(runner)
    members_part2(runner)
    delete_flow(runner)
    runner.trace
  end

  def crud_create(runner)
    runner.step('unauth', 'create', body: { name: 'Acme' })
    runner.step('invalidCreate', 'create', body: { name: '', slug: 'BAD SLUG' }, as: :u1)
    runner.step('c1', 'create', body: { name: 'Acme Corp' }, as: :u1)
    runner.step('c2', 'create', body: { name: 'Acme Corp' }, as: :u1)
    runner.step('slugTaken', 'create', body: { name: 'Other', slug: 'acme-corp' }, as: :u1)
  end

  def crud_read_update(runner)
    ws = { id: runner.val('c1', 'id') }
    runner.step('readOwner', 'read', params: ws, as: :u1)
    runner.step('readNonMember', 'read', params: ws, as: :u2)
    runner.step('listOwner', 'list', query: { limit: '10', offset: '0' }, as: :u1)
    runner.step('updateOwner', 'update', params: ws, body: { name: 'Acme Updated' }, as: :u1)
    runner.step('updateSlugTaken', 'update', params: ws, body: { slug: 'acme-corp-2' }, as: :u1)
  end

  def invites_part1(runner)
    ws = { id: runner.val('c1', 'id') }
    runner.step('invBob', 'invite', params: ws, body: { email: 'bob@example.test', role: 'admin' }, as: :u1)
    runner.step('invBobIdem', 'invite', params: ws, body: { email: 'BOB@example.test', role: 'member' }, as: :u1)
    runner.step('listInvOwner', 'listInvites', params: ws, as: :u1)
    tok = runner.val('invBob', 'token')
    runner.step('acceptBadToken', 'accept', body: { token: 'nope' }, as: :u2)
    runner.step('acceptWrongEmail', 'accept', body: { token: tok }, as: :u3)
  end

  def invites_part2(runner)
    ws = { id: runner.val('c1', 'id') }
    tok = runner.val('invBob', 'token')
    runner.step('acceptBob', 'accept', body: { token: tok }, as: :u2)
    runner.step('acceptReuse', 'accept', body: { token: tok }, as: :u2)
    runner.step('adminEscalateInvite', 'invite', params: ws,
                                                 body: { email: 'carol@example.test', role: 'owner' }, as: :u2)
    runner.step('invCarol', 'invite', params: ws, body: { email: 'carol@example.test', role: 'member' }, as: :u2)
    runner.step('acceptCarol', 'accept', body: { token: runner.val('invCarol', 'token') }, as: :u3)
  end

  def members_part1(runner)
    wid = runner.val('c1', 'id')
    u1 = CollabScenarioRunner::USERS[:u1]
    runner.step('members', 'listAll', params: { id: wid }, as: :u3)
    runner.step('memberDeniedUpdate', 'update', params: { id: wid }, body: { name: 'Hacked' }, as: :u3)
    runner.step('adminDemoteOwner', 'updateRole', params: { id: wid, userId: u1 }, body: { role: 'member' }, as: :u2)
    runner.step('lastOwnerDemote', 'updateRole', params: { id: wid, userId: u1 }, body: { role: 'admin' }, as: :u1)
    runner.step('lastOwnerRemove', 'remove', params: { id: wid, userId: u1 }, as: :u1)
  end

  def members_part2(runner)
    wid = runner.val('c1', 'id')
    runner.step('promoteBobOwner', 'updateRole', params: { id: wid, userId: CollabScenarioRunner::USERS[:u2] },
                                                 body: { role: 'owner' }, as: :u1)
    runner.step('ownerLeaves', 'remove', params: { id: wid, userId: CollabScenarioRunner::USERS[:u1] }, as: :u1)
    runner.step('exOwnerRead', 'read', params: { id: wid }, as: :u1)
  end

  def delete_flow(runner)
    wid = runner.val('c1', 'id')
    runner.step('invToRevoke', 'invite', params: { id: wid },
                                         body: { email: 'temp@example.test', role: 'member' }, as: :u2)
    runner.step('revoke', 'revoke', params: { id: wid, inviteId: runner.val('invToRevoke', 'id') }, as: :u2)
    runner.step('delDeniedMember', 'del', params: { id: wid }, as: :u3)
    runner.step('delOwner', 'del', params: { id: wid }, as: :u2)
    runner.step('readAfterDel', 'read', params: { id: wid }, as: :u2)
  end
end

# Project scenario steps.
module ProjectScenario
  module_function

  def run
    runner = CollabScenarioRunner.new(handlers: CollabScenarioRunner::C::Project.request_handler_map)
    create_steps(runner)
    list_and_read(runner)
    update_and_delete(runner)
    runner.trace
  end

  def create_steps(runner)
    runner.step('unauth', 'create', body: { name: 'App', projectType: 'api' })
    runner.step('missingFields', 'create', body: { name: 'App' }, as: :u1)
    runner.step('invalidType', 'create', body: { name: 'App', projectType: 'invalid' }, as: :u1)
    body1 = { name: 'My App', projectType: 'full-stack', framework: 'react', packages: ['@molecule/api-bond'] }
    runner.step('c1', 'create', body: body1, as: :u1)
    runner.step('c2', 'create', body: { name: 'My App', projectType: 'api' }, as: :u1)
  end

  def list_and_read(runner)
    pid = { id: runner.val('c1', 'id') }
    runner.step('listU1', 'list', as: :u1)
    runner.step('listU2', 'list', as: :u2)
    runner.step('readOwner', 'read', params: pid, as: :u1)
    runner.step('readOtherDirect', 'read', params: pid, as: :u2)
    runner.middleware('authUserForbidden', 'authUser', params: pid, as: :u2)
  end

  def update_and_delete(runner)
    pid = { id: runner.val('c1', 'id') }
    p1 = { settings: { model: 'gpt-6' }, envVars: { FOO: '1' }, templateSlug: 'blog' }
    p2 = { settings: { effort: 'high' }, envVars: { BAR: '2' }, sandboxStatus: 'running', name: 'Renamed' }
    runner.step('patch1', 'update', params: pid, body: p1, as: :u1)
    runner.step('patch2', 'update', params: pid, body: p2, as: :u1)
    runner.step('del', 'del', params: pid, as: :u1)
    runner.step('readAfterDel', 'read', params: pid, as: :u1)
  end
end

# Template scenario steps.
module TemplateScenario
  PRIV_BODY = {
    resourceType: 'doc', slug: 'priv-tpl', name: 'Private Doc',
    snapshot: { title: 'Hi {{name}}', items: ['{{greeting}}', 42] },
    variables: [{ name: 'greeting', defaultValue: 'Welcome' }, { name: 'org', required: true }],
    tags: %w[internal draft], isPublic: false
  }.freeze
  PUB_BODY = {
    resourceType: 'doc', slug: 'pub-tpl', name: 'Public Doc',
    snapshot: { msg: '{{greeting}} {{name}} from {{org}}', count: 3, blank: '{{empty}}' },
    variables: [{ name: 'greeting', defaultValue: 'Hello' }, { name: 'org', required: true }],
    tags: %w[starter featured], isPublic: true
  }.freeze

  module_function

  def run
    runner = CollabScenarioRunner.new(handlers: CollabScenarioRunner::C::Template.request_handler_map)
    create_steps(runner)
    read_and_list(runner)
    instantiate_steps(runner)
    mutate_steps(runner)
    runner.trace
  end

  def create_steps(runner)
    runner.step('unauth', 'list')
    runner.step('invalid', 'create', body: { resourceType: 'doc', slug: 'BAD!', name: '' }, as: :u1)
    runner.step('createPriv', 'create', body: PRIV_BODY, as: :u1)
    dup = { resourceType: 'doc', slug: 'priv-tpl', name: 'Dup', snapshot: {} }
    runner.step('conflict', 'create', body: dup, as: :u1)
    runner.step('createPub', 'create', body: PUB_BODY, as: :u1)
  end

  def read_and_list(runner)
    priv = { id: runner.val('createPriv', 'id') }
    pub = { id: runner.val('createPub', 'id') }
    runner.step('readPrivOwner', 'read', params: priv, as: :u1)
    runner.step('readPrivOther', 'read', params: priv, as: :u2)
    runner.step('readPubOther', 'read', params: pub, as: :u2)
    list_queries(runner)
  end

  def list_queries(runner)
    runner.step('listU1', 'list', as: :u1)
    runner.step('listU2', 'list', as: :u2)
    runner.step('listU2CreatedByU1', 'list', query: { createdBy: CollabScenarioRunner::USERS[:u1] }, as: :u2)
    runner.step('listTags', 'list', query: { tags: 'featured' }, as: :u2)
  end

  def instantiate_steps(runner)
    priv = { id: runner.val('createPriv', 'id') }
    pub = { id: runner.val('createPub', 'id') }
    runner.step('instPrivOther', 'instantiate', params: priv, body: { variables: { name: 'Bob' } }, as: :u2)
    runner.step('instPubPartial', 'instantiate', params: pub, body: { variables: { name: 'Ada', empty: nil } }, as: :u2)
    full = { variables: { name: 'Ada', greeting: 'Hey', org: 'Mol', empty: nil } }
    runner.step('instPubFull', 'instantiate', params: pub, body: full, as: :u2)
  end

  def mutate_steps(runner)
    pub = { id: runner.val('createPub', 'id') }
    runner.step('updateOther', 'update', params: pub, body: { name: 'Steal' }, as: :u2)
    runner.step('updateNoop', 'update', params: pub, body: {}, as: :u1)
    runner.step('updateBump', 'update', params: pub, body: { name: 'Public Doc v2', tags: ['v2'] }, as: :u1)
    runner.step('delOther', 'del', params: pub, as: :u2)
    runner.step('delOwner', 'del', params: pub, as: :u1)
    runner.step('delMissing', 'del', params: pub, as: :u1)
  end
end

# FeatureFlag scenario steps.
module FeatureFlagScenario
  module_function

  def run
    router = CollabScenarioRunner::C::FeatureFlag.create_feature_flag_router
    runner = CollabScenarioRunner.new(router:)
    flag_create_list(runner)
    flag_read_update(runner)
    rule_steps(runner)
    delete_steps(runner)
    runner.trace
  end

  def flag_create_list(runner)
    runner.route('unauth', 'GET', '/')
    runner.route('invalidCreate', 'POST', '/', body: { key: 'bad key!', name: '' }, as: :u1)
    b1 = { key: 'new-checkout', name: 'New Checkout', flag_type: 'boolean',
           rollout_percentage: 25, environment: 'staging' }
    b2 = { key: 'dark-mode', name: 'Dark Mode', flag_type: 'string', default_value: 'auto' }
    runner.route('create1', 'POST', '/', body: b1, as: :u1)
    runner.route('create2', 'POST', '/', body: b2, as: :u1)
    runner.route('listAll', 'GET', '/', as: :u1)
  end

  def flag_read_update(runner)
    fid = runner.val('create1', 'id')
    runner.route('listEnv', 'GET', '/', query: { environment: 'staging', page: '1', limit: '10' }, as: :u1)
    runner.route('getOwner', 'GET', "/#{fid}", as: :u1)
    runner.route('getOther', 'GET', "/#{fid}", as: :u2)
    patch = { is_enabled: true, state: 'on', rollout_percentage: 50 }
    runner.route('update', 'PUT', "/#{fid}", body: patch, as: :u1)
  end

  def rule_steps(runner)
    fid = runner.val('create1', 'id')
    r1 = { attribute: 'plan', operator: 'eq', value: 'pro', serve_value: true, priority: 20 }
    r2 = { attribute: 'email', operator: 'endsWith', value: '@mol.dev', serve_value: true, priority: 5 }
    runner.route('addRule1', 'POST', "/#{fid}/rules", body: r1, as: :u1)
    runner.route('addRule2', 'POST', "/#{fid}/rules", body: r2, as: :u1)
    runner.route('listRules', 'GET', "/#{fid}/rules", as: :u1)
    runner.route('listRulesOther', 'GET', "/#{fid}/rules", as: :u2)
  end

  def delete_steps(runner)
    fid = runner.val('create1', 'id')
    runner.route('delRule', 'DELETE', "/#{fid}/rules/#{runner.val('addRule1', 'id')}", as: :u1)
    runner.route('delRuleMissing', 'DELETE', "/#{fid}/rules/#{CollabScenarioRunner::MISSING_UUID}", as: :u1)
    runner.route('delFlag', 'DELETE', "/#{fid}", as: :u1)
    runner.route('delFlagMissing', 'DELETE', "/#{fid}", as: :u1)
  end
end

# StatusPage scenario steps.
module StatusPageScenario
  module_function

  def run
    runner = CollabScenarioRunner.new(handlers: CollabScenarioRunner::C::StatusPage.create_request_handler_map)
    service_auth_and_validation(runner)
    service_create_update(runner)
    checks_and_uptime(runner)
    incidents_and_delete(runner)
    runner.trace
  end

  def service_auth_and_validation(runner)
    runner.step('initialStatus', 'getStatus')
    runner.step('anonCreateDenied', 'createService', body: { name: 'API', url: 'https://api.example.com' })
    runner.step('userCreateDenied', 'createService', body: { name: 'API', url: 'https://api.example.com' }, as: :u2)
    runner.step('badUrlFtp', 'createService', body: { name: 'FTP', url: 'ftp://example.com' }, as: :admin)
    runner.step('badUrlCreds', 'createService', body: { name: 'Cred', url: 'https://u:p@example.com' }, as: :admin)
  end

  def service_create_update(runner)
    b1 = { name: 'API', url: 'https://api.example.com/health', groupName: 'Core' }
    runner.step('svc1', 'createService', body: b1, as: :admin)
    runner.step('svc2', 'createService', body: { name: 'Web', url: 'https://web.example.com' }, as: :admin)
    s1 = { id: runner.val('svc1', 'props', 'id') }
    runner.step('updateSvc', 'updateService', params: s1, body: { timeoutMs: 5000 }, as: :admin)
  end

  def checks_and_uptime(runner)
    s1_id = runner.val('svc1', 'props', 'id')
    s2_id = runner.val('svc2', 'props', 'id')
    seed_initial_checks(s1_id, s2_id)
    runner.step('statusDegraded', 'getStatus')
    seed_down_check_and_uptime(s1_id, s2_id)
    read_status_views(runner, s1_id, s2_id)
  end

  def seed_initial_checks(svc1_id, svc2_id)
    Molecule::Database.create('checks', { serviceId: svc1_id, status: 'up', httpStatus: 200,
                                          latencyMs: 42, checkedAt: '2026-06-01T10:00:00.000Z' })
    Molecule::Database.create('checks', { serviceId: svc2_id, status: 'degraded', httpStatus: 200,
                                          latencyMs: 850, checkedAt: '2026-06-01T10:00:00.000Z' })
  end

  def seed_down_check_and_uptime(svc1_id, svc2_id)
    Molecule::Database.create('checks', { serviceId: svc2_id, status: 'down', httpStatus: 503, latencyMs: 1200,
                                          error: '503', checkedAt: '2026-06-01T10:05:00.000Z' })
    Molecule::Database.create('uptimeWindows', { serviceId: svc1_id, window: '24h', uptimePct: 99.95,
                                                 totalChecks: 100, upChecks: 99, avgLatencyMs: 45.5 })
  end

  def read_status_views(runner, svc1_id, svc2_id)
    runner.step('statusDown', 'getStatus')
    runner.step('listServices', 'listServices')
    runner.step('getService', 'getService', params: { id: svc2_id })
    runner.step('uptimeFiltered', 'getUptime', query: { serviceId: svc1_id })
  end

  def incidents_and_delete(runner)
    s2_id = runner.val('svc2', 'props', 'id')
    bad_inc = { serviceId: CollabScenarioRunner::MISSING_UUID, title: 'Outage', severity: 'major',
                status: 'investigating', startedAt: '2026-06-01T10:05:00.000Z' }
    good_inc = { serviceId: s2_id, title: 'Web Down', description: '503s', severity: 'critical',
                 status: 'investigating', startedAt: '2026-06-01T10:05:00.000Z' }
    runner.step('incMissingSvc', 'createIncident', body: bad_inc, as: :admin)
    runner.step('incCreate', 'createIncident', body: good_inc, as: :admin)
    resolve_and_delete_service(runner, s2_id)
  end

  def resolve_and_delete_service(runner, svc2_id)
    inc = { id: runner.val('incCreate', 'props', 'id') }
    patch = { status: 'resolved', resolvedAt: '2026-06-01T10:20:00.000Z' }
    runner.step('incUpdate', 'updateIncident', params: inc, body: patch, as: :admin)
    runner.step('listIncResolved', 'listIncidents', query: { status: 'resolved' })
    runner.step('delSvc', 'deleteService', params: { id: svc2_id }, as: :admin)
    runner.step('getDeletedSvc', 'getService', params: { id: svc2_id })
  end
end

# Subscriber scenario steps.
module SubscriberScenario
  module_function

  def run
    runner = CollabScenarioRunner.new(handlers: CollabScenarioRunner::C::Subscriber.request_handler_map)
    subscribe_invalid(runner)
    subscribe_channels(runner)
    confirm_and_unsub(runner)
    admin_list_and_delete(runner)
    runner.trace
  end

  def subscribe_invalid(runner)
    runner.step('unauthSub', 'subscribe', body: { channel: 'email', address: 'a@b.com' })
    runner.step('forbiddenSub', 'subscribe', body: { channel: 'email', address: 'a@b.com' }, as: :u2)
    runner.step('badChannel', 'subscribe', body: { channel: 'fax', address: '123' }, as: :is_admin)
    runner.step('badEmail', 'subscribe', body: { channel: 'email', address: 'not-email' }, as: :is_admin)
  end

  def subscribe_channels(runner)
    email = { channel: 'email', address: 'alice@example.test', topic: 'incidents', metadata: { locale: 'en' } }
    dup = { channel: 'email', address: 'alice@example.test', topic: 'incidents' }
    runner.step('subEmail', 'subscribe', body: email, as: :is_admin)
    runner.step('dupEmail', 'subscribe', body: dup, as: :is_admin)
    runner.step('subSms', 'subscribe', body: { channel: 'sms', address: '+14155550199', topic: 'alerts' },
                                       as: :is_admin)
    runner.step('subWebhook', 'subscribe',
                body: { channel: 'webhook', address: 'https://hooks.example.test/status' }, as: :is_admin)
  end

  def confirm_and_unsub(runner)
    ct = { token: runner.val('subEmail', 'confirmToken') }
    ut = { token: runner.val('subEmail', 'unsubscribeToken') }
    runner.step('confirmBad', 'confirm', params: { token: 'bogus' })
    runner.step('confirm1', 'confirm', params: ct)
    runner.step('confirm2', 'confirm', params: ct)
    runner.step('unsub1', 'unsubscribe', params: ut)
    runner.step('unsub2', 'unsubscribe', params: ut)
    runner.step('confirmAfterUnsub', 'confirm', params: ct)
  end

  def admin_list_and_delete(runner)
    sub = { id: runner.val('subEmail', 'subscriber', 'id') }
    runner.step('listForbidden', 'list', as: :u2)
    runner.step('listBadFilter', 'list', query: { channel: 'carrier' }, as: :is_admin)
    runner.step('listAll', 'list', query: { page: '1', limit: '10' }, as: :is_admin)
    runner.step('listFiltered', 'list', query: { channel: 'sms', topic: 'alerts' }, as: :is_admin)
    read_and_delete(runner, sub)
  end

  def read_and_delete(runner, sub)
    runner.step('readSub', 'read', params: sub, as: :is_admin)
    runner.step('delSub', 'del', params: sub, as: :is_admin)
    runner.step('delMissing', 'del', params: sub, as: :is_admin)
  end
end

# ForumThread scenario steps.
module ForumThreadScenario
  module_function

  def run
    mod_check = ->(uid) { uid == CollabScenarioRunner::USERS[:u3] }
    router = CollabScenarioRunner::C::ForumThread.create_forum_thread_router(is_moderator_for: mod_check)
    runner = CollabScenarioRunner.new(router:)
    threads_and_views(runner)
    replies_flow(runner)
    votes_flow(runner)
    moderation_flow(runner)
    lists_and_cleanup(runner)
    runner.trace
  end

  def threads_and_views(runner)
    runner.route('unauthCreate', 'POST', '/', body: { title: 'Hi', body: 'Body' })
    runner.route('create1', 'POST', '/', body: { title: 'Hello Forum!', body: 'First post' }, as: :u1)
    runner.route('create2', 'POST', '/', body: { title: 'Second Topic', body: 'More discussion' }, as: :u2)
    tid = runner.val('create1', 'id')
    runner.route('get1', 'GET', "/#{tid}")
    runner.route('get2', 'GET', "/#{tid}")
  end

  def replies_flow(runner)
    t1 = runner.val('create1', 'id')
    t2 = runner.val('create2', 'id')
    runner.route('reply1', 'POST', "/#{t1}/replies", body: { body: 'Great thread' }, as: :u2)
    r1 = runner.val('reply1', 'id')
    runner.route('replyNested', 'POST', "/#{t1}/replies", body: { body: 'Nested reply', parent_reply_id: r1 }, as: :u1)
    runner.route('replyBadParent', 'POST', "/#{t2}/replies",
                 body: { body: 'Cross thread', parent_reply_id: r1 }, as: :u1)
    runner.route('listReplies', 'GET', "/#{t1}/replies")
  end

  def votes_flow(runner)
    t1 = runner.val('create1', 'id')
    r1 = runner.val('reply1', 'id')
    runner.route('voteUp', 'POST', "/#{t1}/vote", body: { value: 1 }, as: :u2)
    runner.route('voteSame', 'POST', "/#{t1}/vote", body: { value: 1 }, as: :u2)
    runner.route('voteFlip', 'POST', "/#{t1}/vote", body: { value: -1 }, as: :u2)
    runner.route('voteBad', 'POST', "/#{t1}/vote", body: { value: 0 }, as: :u2)
    runner.route('voteReply', 'POST', "/replies/#{r1}/vote", body: { value: 1 }, as: :u1)
  end

  def moderation_flow(runner)
    t1 = runner.val('create1', 'id')
    runner.route('authorCannotPin', 'PUT', "/#{t1}", body: { is_pinned: true }, as: :u1)
    runner.route('otherCannotEdit', 'PUT', "/#{t1}", body: { title: 'Stolen' }, as: :u2)
    runner.route('authorEdit', 'PUT', "/#{t1}", body: { title: 'Hello Forum (Edited)' }, as: :u1)
    runner.route('modPinAndLock', 'PUT', "/#{t1}", body: { is_pinned: true, status: 'locked' }, as: :u3)
    runner.route('replyLocked', 'POST', "/#{t1}/replies", body: { body: 'Too late' }, as: :u2)
  end

  def lists_and_cleanup(runner)
    t1 = runner.val('create1', 'id')
    r1 = runner.val('reply1', 'id')
    runner.route('listPinned', 'GET', '/', query: { sort: 'pinned' })
    runner.route('listTop', 'GET', '/', query: { sort: 'top' })
    runner.route('delReply', 'DELETE', "/replies/#{r1}", as: :u2)
    runner.route('repliesAfterDel', 'GET', "/#{t1}/replies")
    runner.route('delThread', 'DELETE', "/#{t1}", as: :u3)
    runner.route('getAfterDel', 'GET', "/#{t1}")
  end
end

# 1:1 parity tests for all 7 Collaboration resource packages against published npm.
class ResourcesCollaborationTest < Minitest::Test
  include CollabTraceSupport

  output, status = Open3.capture2('node', File.join(__dir__, 'reference/resources_collaboration.mjs'))
  raise 'Published collaboration resource reference unavailable' unless status.success?

  REF = JSON.parse(output)
  C = Molecule::Resources::Collaboration

  def test_resource_workspace
    with_collab_db(C::Workspace) { seed_users(3) }
    assert_trace_match(REF['workspace'], WorkspaceScenario.run,
                       sort_keys: { 'listOwner' => 'slug', 'members' => 'userId' })
  ensure
    cleanup_collab_db
  end

  def test_resource_project
    with_collab_db(C::Project) { seed_users(2) }
    assert_trace_match(REF['project'], ProjectScenario.run, sort_keys: { 'listU1' => 'slug' })
  ensure
    cleanup_collab_db
  end

  def test_resource_template
    with_collab_db(C::Template)
    assert_trace_match(REF['template'], TemplateScenario.run, sort_keys: { 'listU1' => 'slug' })
  ensure
    cleanup_collab_db
  end

  def test_resource_feature_flag
    with_collab_db(C::FeatureFlag)
    assert_trace_match(REF['featureFlag'], FeatureFlagScenario.run, sort_keys: { 'listAll' => 'key' })
  ensure
    cleanup_collab_db
  end

  def test_resource_status_page
    with_collab_db(C::StatusPage)
    assert_trace_match(REF['statusPage'], StatusPageScenario.run)
  ensure
    cleanup_collab_db
  end

  def test_resource_subscriber
    with_collab_db(C::Subscriber)
    assert_trace_match(REF['subscriber'], SubscriberScenario.run, sort_keys: { 'listAll' => 'address' })
  ensure
    cleanup_collab_db
  end

  def test_resource_forum_thread
    with_collab_db(C::ForumThread)
    assert_trace_match(REF['forumThread'], ForumThreadScenario.run,
                       sort_keys: { 'listReplies' => 'body', 'repliesAfterDel' => 'parent_reply_id' })
  ensure
    cleanup_collab_db
  end
end
