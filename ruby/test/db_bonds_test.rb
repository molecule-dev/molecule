# frozen_string_literal: true

require 'fileutils'
require 'json'
require 'minitest/autorun'
require 'open3'
require 'tmpdir'
require_relative '../lib/molecule/providers/sql/store'
require_relative '../lib/molecule/providers/leadership/postgresql'
require_relative '../lib/molecule/providers/multi_tenancy/schema'
require_relative '../lib/molecule/providers/audit/database'
require_relative '../lib/molecule/providers/audit/file'
require_relative '../lib/molecule/providers/feature_flags/database'
require_relative '../lib/molecule/providers/reporting/database'
require_relative '../lib/molecule/providers/workflow/database'

# Fake PostgreSQL client double for advisory lock session tests.
class FakeLeadershipClient
  attr_reader :queries
  attr_accessor :locked_reply

  def initialize
    @queries = []
    @listeners = {}
    @locked_reply = true
  end

  def on(event, &block) = @listeners[event] = block
  def emit(event) = @listeners[event]&.call

  def query(text, values = nil)
    @queries << { text:, values: }
    text.include?('pg_try_advisory_lock') ? { rows: [{ locked: @locked_reply }] } : { rows: [] }
  end

  def end
    @queries << { text: 'END', values: nil }
  end
end

# Fake session object for leadership state-machine parity tests.
class FakeLeadershipSession
  def initialize(state) = @state = state
  def try_lock? = @state[:allow]
  def release = @state[:events] << 'session_released'
  def on_lost(&block) = @state[:lost_cb] = block
end

# Minimal Express-like response recorder for multi-tenancy middleware tests.
class FakeMiddlewareResponse
  attr_reader :status_code, :body

  def status(code)
    @status_code = code
    self
  end

  def json(payload)
    @body = payload
  end
end

# Fake reporting SQL pool double for PostgreSQL-dialect reporting queries.
class FakeReportingPool
  attr_reader :sql_log

  def initialize(agg_rows, ts_rows)
    @agg_rows = agg_rows
    @ts_rows = ts_rows
    @sql_log = []
    @schedules = []
  end

  def query(sql, params = nil)
    @sql_log << { sql:, params: } if @sql_log.length < 5
    dispatch_query(sql, params)
  end

  private

  def dispatch_query(sql, params)
    return { rows: [{ 'total' => '2' }], rowCount: 1 } if sql.include?('SELECT COUNT(*) AS "total"')
    return { rows: @ts_rows, rowCount: @ts_rows.length } if sql.include?('date_trunc')
    return insert_schedule(params) if sql.include?('INSERT INTO "_rep_schedules"')
    return { rows: @schedules.map(&:dup), rowCount: @schedules.length } if sql.include?('SELECT "id", "name"')

    mutate_or_select(sql, params)
  end

  def mutate_or_select(sql, params)
    return update_schedule(params) if sql.include?('UPDATE "_rep_schedules"')
    return delete_schedule(params) if sql.include?('DELETE FROM "_rep_schedules"')
    return { rows: [], rowCount: 0 } if sql.include?('FROM "empty_tbl"')
    return { rows: @agg_rows, rowCount: @agg_rows.length } if sql.include?('FROM "sales_2026"')

    { rows: [], rowCount: 0 }
  end

  def insert_schedule(params)
    @schedules << { 'id' => params[0], 'name' => params[1], 'query' => params[2], 'format' => params[3],
                    'schedule' => params[4], 'recipients' => params[5],
                    'created_at' => '2026-01-01T00:00:00.000Z', 'last_run_at' => nil }
    { rows: [], rowCount: 1 }
  end

  def update_schedule(params)
    found = @schedules.find { |item| item['id'] == params[1] }
    found['last_run_at'] = params[0] if found
    { rows: [], rowCount: 1 }
  end

  def delete_schedule(params)
    @schedules.reject! { |item| item['id'] == params[0] }
    { rows: [], rowCount: 1 }
  end
end

# Parity checks for @molecule/api-instance-leadership-postgresql.
module LeadershipChecks
  def verify_leadership(ref)
    client = FakeLeadershipClient.new
    actual = exercise_lock_sessions(client).merge(
      missingUrlError: capture_missing_db_url,
      **exercise_leadership_provider
    )
    assert_equal ref, normalize_json(actual)
  end

  def exercise_lock_sessions(client)
    session = Molecule::Providers::Leadership::PgLeaderLockSession.new(client, 4242)
    lost_events = []
    session.on_lost { lost_events << 'lost' }
    first_lock = session.try_lock
    client.locked_reply = false
    second_lock = session.try_lock
    session.release
    { queries: client.queries, firstLock: first_lock, secondLock: second_lock, lostEvents: lost_events,
      **exercise_lost_session(client) }
  end

  def exercise_lost_session(client)
    lost_session = Molecule::Providers::Leadership::PgLeaderLockSession.new(client, 4242)
    lost_events2 = []
    lost_session.on_lost { lost_events2 << 'lost2' }
    client.emit('end')
    { lostEvents2: lost_events2, afterLostLock: lost_session.try_lock }
  end

  def capture_missing_db_url
    previous = ENV.fetch('DATABASE_URL', nil)
    ENV.delete('DATABASE_URL')
    Molecule::Providers::Leadership::Factory.create_postgres_lock_factory(lockId: 99).call
  rescue StandardError => e
    e.message
  ensure
    ENV['DATABASE_URL'] = previous if previous
  end

  def exercise_leadership_provider
    state = { allow: true, lost_cb: nil, events: [] }
    provider = build_fake_leadership_provider(state)
    states = drive_leadership_lifecycle(provider, state)
    { states:, events: state[:events] }
  end

  def drive_leadership_lifecycle(provider, state)
    states = [provider.state]
    provider.acquire(onAcquired: -> { state[:events] << 'acquired' }, onLost: -> { state[:events] << 'lost' })
    states.push(provider.state, provider.leader?)
    lose_and_release_leadership(provider, state, states)
  end

  def lose_and_release_leadership(provider, state, states)
    state[:allow] = false
    state[:lost_cb].call
    states.push(provider.state)
    provider.release
    states.push(provider.state, provider.leader?)
  end

  def build_fake_leadership_provider(state)
    Molecule::Providers::Leadership::Postgresql.new(
      lockId: 123, retryMs: 50,
      createSession: -> { FakeLeadershipSession.new(state) }
    )
  end
end

# Parity checks for @molecule/api-multi-tenancy-schema.
module TenancyChecks
  def verify_tenancy(ref)
    provider = Molecule::Providers::MultiTenancy::Schema.new
    first = create_sample_tenants(provider)
    actual = tenancy_context_snapshot(provider, first[:id]).merge(verify_tenancy_middleware(provider, first[:id]))
    assert_equal ref, normalize_json(actual)
  end

  def tenancy_context_snapshot(provider, first_id)
    outside_get = provider.get_tenant
    outside_err = capture_error { provider.set_tenant('x') }
    scoped = run_scoped_switch(provider, first_id)
    { outsideGet: outside_get, outsideSetError: outside_err, scoped: [scoped[0] == first_id, scoped[1]],
      afterScope: provider.get_tenant, listCount: provider.list_tenants.length }
  end

  def create_sample_tenants(provider)
    first = provider.create_tenant(name: 'Acme', metadata: { plan: 'pro' })
    second = provider.create_tenant(name: 'Suspended')
    second[:status] = 'suspended'
    first
  end

  def run_scoped_switch(provider, tenant_id)
    Molecule::Providers::MultiTenancy::Schema.run_with_tenant(tenant_id) do
      before = provider.get_tenant
      provider.set_tenant('switched')
      [before, provider.get_tenant]
    end
  end

  def verify_tenancy_middleware(provider, first_id)
    sec, first, second = build_secured_tenancy
    raw_provider = Molecule::Providers::MultiTenancy::Schema.new(allowUnauthorizedTenantHeader: true)
    raw_tenant = raw_provider.create_tenant(name: 'Raw')
    { mwNoHeader: run_mw(provider, {}), mwUnconfigured: run_mw(provider, { 'x-tenant-id' => first_id }),
      mwDefault: run_mw(Molecule::Providers::MultiTenancy::Schema.new(defaultTenantId: 'public'), {}),
      **verify_secured_mw(sec, first, second),
      mwRaw: mask_active(run_mw(raw_provider, { 'x-tenant-id' => raw_tenant[:id] }), raw_tenant[:id], '<R1>'),
      **verify_tenancy_delete(sec, first[:id]) }
  end

  def build_secured_tenancy
    allowed = []
    resolver = ->(req) { req[:headers]['x-boom'] ? raise('auth down') : allowed }
    sec = Molecule::Providers::MultiTenancy::Schema.new(tenantHeader: 'X-Org-Id', resolveAuthorizedTenantIds: resolver)
    first = sec.create_tenant(name: 'Alpha')
    second = sec.create_tenant(name: 'Beta')
    second[:status] = 'suspended'
    allowed.push(first[:id], second[:id], 'missing-id')
    [sec, first, second]
  end

  def verify_secured_mw(sec, first, second)
    suspended = run_mw(sec, { 'x-org-id' => second[:id] })
    suspended[:body][:error] = suspended[:body][:error].sub(second[:id], '<S2>')
    { mwForbidden: run_mw(sec, { 'x-org-id' => 'other-tenant' }),
      mwResolverErr: run_mw(sec, { 'x-org-id' => first[:id], 'x-boom' => '1' }),
      mwNotFound: run_mw(sec, { 'x-org-id' => 'missing-id' }),
      mwSuspended: suspended,
      mwAllowed: mask_active(run_mw(sec, { 'x-org-id' => first[:id] }), first[:id], '<S1>') }
  end

  def verify_tenancy_delete(sec, first_id)
    cleared = Molecule::Providers::MultiTenancy::Schema.run_with_tenant(first_id) do
      sec.delete_tenant(first_id)
      sec.get_tenant
    end
    { clearedOnDelete: cleared, deleteMissingErr: capture_error { sec.delete_tenant('nope') } }
  end

  def mask_active(result, expected_id, label)
    result.merge(activeMatches: result[:activeTenant] == expected_id, activeTenant: label)
  end

  def run_mw(provider, headers)
    res = FakeMiddlewareResponse.new
    state = { nextCalled: false, nextError: nil, activeTenant: nil }
    provider.get_tenant_middleware.call({ headers: }, res, ->(err = nil) { record_next(provider, err, state) })
    { status: res.status_code, body: res.body, **state }
  end

  def record_next(provider, err, state)
    return state[:nextError] = err.message if err

    state[:nextCalled] = true
    state[:activeTenant] = provider.get_tenant
  end
end

# Parity checks for @molecule/api-audit-database and @molecule/api-audit-file.
module AuditChecks
  def verify_audit_db(ref)
    with_sqlite_db([ref[:ddl]]) do
      ref[:seed].each { |row| Molecule::Database.create('audit_log', row) }
      actual = run_audit_db_ops(Molecule::Providers::Audit::Database.new)
      assert_equal ref.except(:ddl, :seed), normalize_json(actual)
    end
  end

  def run_audit_db_ops(provider)
    page1 = serialize_audit_page(provider.query(page: 1, perPage: 2))
    filtered = serialize_audit_page(provider.query(
                                      actor: 'alice', startDate: Time.iso8601('2026-01-01T00:00:00.000Z'),
                                      endDate: Time.iso8601('2026-01-02T00:00:00.000Z')
                                    ))
    { page1:, filtered:, jsonExport: provider.export({}, 'json'), csvExport: provider.export({}, 'csv'),
      emptyJson: provider.export({ actor: 'nobody' }, 'json'), **log_and_query_carol(provider) }
  end

  def log_and_query_carol(provider)
    provider.log(actor: 'carol', action: 'login', resource: 'session', resourceId: 's9',
                 details: { ok: true }, ip: '127.0.0.1', userAgent: 'UA')
    logged = provider.query(actor: 'carol')
    first = logged[:data].first
    { loggedTotal: logged[:total],
      loggedFirst: first.slice(:actor, :action, :resource, :resourceId, :details, :ip, :userAgent)
                        .merge(uuid: /\A[a-f0-9-]{36}\z/.match?(first[:id])) }
  end

  def serialize_audit_page(page)
    page.merge(data: page[:data].map { |rec| rec.merge(timestamp: rec[:timestamp].getutc.iso8601(3)) })
  end

  def verify_audit_file(ref)
    errs = [{ filePrefix: '../bad' }, { maxFileSize: 0 }].map do |cfg|
      capture_error { Molecule::Providers::Audit::FileStore.new(**cfg) }
    end
    Dir.mktmpdir('audit-rb-') do |dir|
      actual = run_audit_file_ops(dir, ref[:seedLines]).merge(validationErrors: errs)
      assert_equal ref.except(:seedLines), normalize_json(actual)
    end
  end

  def run_audit_file_ops(dir, seed_lines)
    File.write(File.join(dir, 'audit-2026-02-01.ndjson'), "#{seed_lines}\n")
    provider = Molecule::Providers::Audit::FileStore.new(directory: dir)
    missing = Molecule::Providers::Audit::FileStore.new(directory: File.join(dir, 'nope')).query({})
    { queried: serialize_audit_page(provider.query(page: 1, perPage: 1)),
      csvExport: provider.export({}, 'csv'), jsonExport: provider.export({ actor: 'alice' }, 'json'),
      **verify_rotation(dir), missingEmpty: missing }
  end

  def verify_rotation(dir)
    rot_dir = File.join(dir, 'rot')
    Dir.mkdir(rot_dir)
    rot = Molecule::Providers::Audit::FileStore.new(directory: rot_dir, maxFileSize: 120, filePrefix: 'sec')
    rot.log(actor: 'a', action: 'x', resource: 'r', details: { pad: '0123456789' * 8 })
    rot.log(actor: 'b', action: 'y', resource: 'r', details: { pad: '0123456789' * 8 })
    files = Dir.children(rot_dir).select { |name| name.start_with?('sec') && name.end_with?('.ndjson') }
    { rotatedCount: files.length >= 2, rotCount: rot.query({})[:total] }
  end
end

# Parity checks for @molecule/api-feature-flags-database.
module FeatureFlagChecks
  def verify_feature_flags(ref)
    with_sqlite_db([ref[:ddl]]) do
      actual = run_flag_ops(Molecule::Providers::FeatureFlags::Database.new, ref[:users])
      assert_equal ref.except(:ddl, :users), normalize_json(actual)
    end
  end

  def run_flag_ops(provider, users)
    unknown = provider.enabled?('missing')
    unknown_get = provider.get_flag('missing')
    seed_flags(provider)
    evals = evaluate_flag_scenarios(provider, users)
    all_names = provider.get_all_flags.map { |f| [f[:name], f[:enabled], f[:description], f[:percentage]] }
    provider.delete_flag('badop')
    { unknown:, unknownGet: unknown_get, **evals, allNames: all_names,
      deleteErr: capture_error { provider.delete_flag('badop') } }
  end

  def seed_flags(provider)
    provider.set_flag(name: 'off', enabled: false, description: 'Disabled')
    provider.set_flag(name: 'beta', enabled: true, description: 'Beta rules', rules: beta_rules)
    provider.set_flag(name: 'rollout', enabled: true, percentage: 37)
    provider.set_flag(name: 'badop', enabled: true, rules: [{ attribute: 'x', operator: 'regex', value: '.*' }])
    provider.set_flag(name: 'off', enabled: false, description: 'Still disabled')
  end

  def beta_rules
    [{ attribute: 'plan', operator: 'in', value: %w[pro enterprise] },
     { attribute: 'tier', operator: 'notIn', value: ['blocked'] },
     { attribute: 'age', operator: 'gt', value: 10 }, { attribute: 'risk', operator: 'lt', value: 5 },
     { attribute: 'role', operator: 'eq', value: 'admin' },
     { attribute: 'region', operator: 'neq', value: 'antarctica' }]
  end

  def evaluate_flag_scenarios(provider, users)
    pass_attrs = { plan: 'pro', tier: 'ok', age: 20, risk: 2, role: 'admin', region: 'us' }
    { rulePass: provider.enabled?('beta', { attributes: pass_attrs }),
      ruleFail: provider.enabled?('beta', { attributes: pass_attrs.merge(plan: 'free') }),
      ruleNoCtx: provider.enabled?('beta'),
      badOpEval: provider.enabled?('badop', { attributes: { x: '1' } }),
      rolloutResults: users.to_h { |user| [user.to_sym, provider.enabled?('rollout', { userId: user })] },
      evalAll: provider.evaluate_for_user('user-3'),
      evalSubset: provider.evaluate_for_user('user-3', %w[off rollout]) }
  end
end

# Parity checks for @molecule/api-reporting-database.
module ReportingChecks
  def verify_reporting(ref)
    ts_rows = [{ 'date' => Time.iso8601('2026-01-01T00:00:00.000Z'), 'hits' => '12' },
               { 'date' => '2026-01-02T00:00:00.000Z', 'hits' => 7 }]
    pool = FakeReportingPool.new(ref[:aggRows].map { |row| row.transform_keys(&:to_s) }, ts_rows)
    Molecule::Database.pool = pool
    provider = Molecule::Providers::Reporting::Database.new(tablePrefix: '_rep_', maxRows: 500)
    actual = collect_reporting_results(provider, pool, ref)
    assert_equal ref.except(:aggQuery, :flatQuery, :tsQuery, :aggRows), normalize_json(actual)
  end

  def collect_reporting_results(provider, pool, ref)
    agg_res = provider.aggregate(ref[:aggQuery])
    provider.aggregate(ref[:flatQuery])
    ts_res = provider.time_series(ref[:tsQuery])
    { sqlLog: pool.sql_log, **check_reporting_errors(provider, ref[:tsQuery]),
      **check_cron_and_due(ref), aggRes: agg_res, tsRes: ts_res,
      **check_reporting_exports(provider, ref), **check_reporting_schedules(provider, ref[:aggQuery]) }
  end

  def check_reporting_errors(provider, ts_query)
    bad_int = capture_error { provider.time_series(ts_query.merge(interval: "day'; DROP TABLE users;--")) }
    bad_op = capture_error do
      provider.aggregate(table: 'orders', measures: [{ field: '*', function: 'count' }],
                         filters: [{ field: 'a', operator: 'bogus', value: 1 }])
    end
    { badIntervalErr: bad_int, badOpErr: bad_op }
  end

  def check_cron_and_due(ref)
    sched = Molecule::Providers::Reporting::Scheduling
    cron_cases = ref[:cronCases].map { |c| c.merge(match: sched.cron_matches?(c[:expr], Time.iso8601(c[:iso]))) }
    cron_errors = ['* * *', '*/0 * * * *', 'abc * * * *'].map do |bad|
      capture_error { sched.cron_matches?(bad, Time.iso8601('2026-01-05T09:00:00.000Z')) }
    end
    due_now = Time.iso8601('2026-01-05T09:00:30.000Z')
    due_cases = [nil, '2026-01-05T09:00:05.000Z', '2026-01-05T08:59:59.000Z'].map do |last_run|
      sched.schedule_due?({ schedule: '0 9 * * *', lastRunAt: last_run }, due_now)
    end
    { cronCases: cron_cases, cronErrors: cron_errors, dueCases: due_cases }
  end

  def check_reporting_exports(provider, ref)
    empty_q = { table: 'empty_tbl', measures: [{ field: '*', function: 'count' }] }
    { csvOut: provider.export(ref[:aggQuery], 'csv'), jsonOut: provider.export(ref[:aggQuery], 'json'),
      xlsxOut: provider.export(ref[:aggQuery], 'xlsx'), emptyXlsx: provider.export(empty_q, 'xlsx'),
      tsCsv: provider.export(ref[:tsQuery], 'csv') }
  end

  def check_reporting_schedules(provider, agg_query)
    provider.schedule(name: 'Daily', query: agg_query, format: 'csv', schedule: '0 9 * * *', recipients: ['a@b.c'])
    skip_id = provider.schedule(name: 'Weekly', query: agg_query, format: 'json', schedule: '0 10 * * *')
    provider.schedule(name: 'Broken', query: agg_query, format: 'csv', schedule: '0 9 * * *', recipients: ['fail@b.c'])
    listed = provider.list_schedules.map { |s| s.slice(:name, :format, :recipients, :lastRunAt) }
    { listed:, **run_due_passes(provider, skip_id) }
  end

  def run_due_passes(provider, skip_id)
    due_now = Time.iso8601('2026-01-05T09:00:30.000Z')
    delivered = []
    run1 = provider.run_due_reports(nil, { now: due_now }) { |d| deliver_report(d, delivered) }
    run2 = provider.run_due_reports(nil, { now: due_now }) { nil }
    provider.cancel_schedule(skip_id)
    { delivered:, **summarize_due_runs(run1, run2), afterCancel: provider.list_schedules.map { |s| s[:name] } }
  end

  def summarize_due_runs(run1, run2)
    { run1: { deliveredCount: run1[:delivered].length, skippedCount: run1[:skipped].length,
              failedErrors: run1[:failed].map { |item| item[:error] } },
      run2: { deliveredCount: run2[:delivered].length, skippedCount: run2[:skipped].length,
              failedCount: run2[:failed].length } }
  end

  def deliver_report(delivery, delivered)
    raise 'smtp down' if delivery[:schedule][:name] == 'Broken'

    delivered << { name: delivery[:schedule][:name], format: delivery[:format], bytes: delivery[:data].bytesize }
  end
end

# Parity checks for @molecule/api-workflow-database.
module WorkflowChecks
  def verify_workflow(ref)
    with_sqlite_db(ref[:ddl]) do
      Molecule::Providers::Workflow::Registry.clear_workflow_handlers
      actual = run_workflow_ops(Molecule::Providers::Workflow::Database.new)
      Molecule::Providers::Workflow::Registry.clear_workflow_handlers
      assert_equal ref.except(:ddl), normalize_json(actual)
    end
  end

  def run_workflow_ops(provider)
    workflow = provider.create_workflow(order_workflow_def)
    inst = provider.start_instance(workflow[:id], { items: 0 })
    order = []
    errors = exercise_workflow_errors(provider, inst[:id], order)
    results = exercise_workflow_transitions(provider, inst[:id], errors)
    { errors: errors.map { |e| e.merge(message: e[:message].sub(inst[:id], '<INST>')) }, order:, **results }
  end

  def exercise_workflow_errors(provider, inst_id, order)
    reg = Molecule::Providers::Workflow::Registry
    errs = [capture_wf_error { provider.transition(inst_id, 'submit') }]
    reg.register_guard('hasItems') { |ctx| ctx[:data]['items'].to_i.positive? }
    errs << capture_wf_error { provider.transition(inst_id, 'submit') }
    errs << capture_wf_error { provider.transition(inst_id, 'submit', { items: 2 }) }
    register_hooks_and_action(reg, order, errs, provider, inst_id)
    errs
  end

  def register_hooks_and_action(reg, order, errs, provider, inst_id)
    reg.register_hook('exitDraft') { |ctx| record_step(order, ctx, 'onExit', 'exited') }
    errs << capture_wf_error { provider.transition(inst_id, 'submit', { items: 2 }) }
    reg.register_action('stampSubmit') { |ctx| record_step(order, ctx, 'action', 'stamped') }
    errs << capture_wf_error { provider.transition(inst_id, 'submit', { items: 2 }) }
    reg.register_hook('enterReview') { |ctx| record_step(order, ctx, 'onEnter', 'entered') }
  end

  def record_step(order, ctx, label, field)
    order << label
    ctx[:data][field] = true
  end

  def exercise_workflow_transitions(provider, inst_id, errors)
    avail_draft = provider.get_available_actions(inst_id)
    after_submit = provider.transition(inst_id, 'submit', { items: 2 })
    state_review = provider.get_state(inst_id)
    avail_review = provider.get_available_actions(inst_id)
    after_approve = finish_workflow_checks(provider, inst_id, errors)
    { availDraft: avail_draft, afterSubmit: after_submit.slice(:state, :data), stateReview: state_review,
      availReview: avail_review, afterApprove: after_approve.slice(:state, :data),
      history: map_history(provider.get_history(inst_id)) }
  end

  def finish_workflow_checks(provider, inst_id, errors)
    errors << capture_wf_error { provider.transition(inst_id, 'submit') }
    approved = provider.transition(inst_id, 'approve')
    errors << capture_wf_error { provider.get_state('missing-inst') }
    errors << capture_wf_error { provider.start_instance('missing-wf') }
    approved
  end

  def map_history(events)
    events.map { |e| { action: e[:action], fromState: e[:fromState], toState: e[:toState], data: e[:data] } }
  end

  def order_workflow_def
    { name: 'order-flow', initialState: 'draft',
      states: {
        draft: { onExit: 'exitDraft', transitions: { submit: { target: 'review', guard: 'hasItems',
                                                               action: 'stampSubmit' } } },
        review: { onEnter: 'enterReview', transitions: { approve: { target: 'approved' } } },
        approved: { transitions: {} }
      } }
  end

  def capture_wf_error
    yield
    nil
  rescue Molecule::Providers::Workflow::WorkflowGuardRejectedError => e
    { name: 'WorkflowGuardRejectedError', message: e.message, guard: e.guard }
  rescue StandardError => e
    { name: 'Error', message: e.message, guard: nil }
  end
end

# Published-npm parity tests for the seven database and core-infra bonds.
class DbBondsTest < Minitest::Test
  include LeadershipChecks
  include TenancyChecks
  include AuditChecks
  include FeatureFlagChecks
  include ReportingChecks
  include WorkflowChecks

  raw, err, status = Open3.capture3('node', File.join(__dir__, 'reference/db_bonds.mjs'))
  raise "Published db_bonds reference failed: #{err}" unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    @silent_logger = Object.new
    Molecule::Logger::LEVELS.take(5).each { |lvl| @silent_logger.define_singleton_method(lvl) { |*| nil } }
    Molecule::Logger.logger = @silent_logger
  end

  def teardown
    @pool&.close
    @pool = nil
    %i[database datastore].each { |name| Molecule::Bond.unexpect_bond(name) }
    Molecule::Bond.reset
  end

  def test_instance_leadership_postgresql = verify_leadership(REF.fetch(:instanceLeadershipPostgresql))
  def test_multi_tenancy_schema = verify_tenancy(REF.fetch(:multiTenancySchema))
  def test_audit_database = verify_audit_db(REF.fetch(:auditDatabase))
  def test_audit_file = verify_audit_file(REF.fetch(:auditFile))
  def test_feature_flags_database = verify_feature_flags(REF.fetch(:featureFlagsDatabase))
  def test_reporting_database = verify_reporting(REF.fetch(:reportingDatabase))
  def test_workflow_database = verify_workflow(REF.fetch(:workflowDatabase))

  private

  def with_sqlite_db(ddls)
    @pool = Molecule::Providers::Sql::Pool.new(:sqlite, ':memory:')
    Molecule::Database.pool = @pool
    Molecule::Database.store = Molecule::Providers::Sql::Store.new(@pool)
    ddls.each { |sql| @pool.query(sql) }
    yield
  end

  def normalize_json(value) = JSON.parse(JSON.generate(value), symbolize_names: true)

  def capture_error
    yield
    nil
  rescue StandardError => e
    e.message
  end
end
