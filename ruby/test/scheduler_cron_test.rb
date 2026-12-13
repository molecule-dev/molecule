# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/scheduler/factories'
require_relative '../lib/molecule/providers/cron/factories'

# In-memory BullMQ queue mock matching reference/scheduler_cron.mjs.
class FakeBullmqQueue
  attr_reader :upserts, :kv, :closed, :client

  # In-memory Redis get/set/del facade.
  class FakeClient
    def initialize(store)
      @store = store
    end

    def get(key) = @store[key]
    def set(key, value) = @store[key] = value.to_s
    def del(key) = @store.delete(key) ? 1 : 0
  end

  def initialize
    @kv = {}
    @schedulers = {}
    @upserts = []
    @closed = false
    @client = FakeClient.new(@kv)
  end

  def upsert_job_scheduler(id, repeat_opts, template)
    @upserts << { id:, repeatOpts: repeat_opts, template: }
    @schedulers[id] = { id:, pattern: repeat_opts[:pattern], next: 1_767_225_600_000 }
  end

  def remove_job_scheduler?(id)
    !@schedulers.delete(id).nil?
  end
  alias remove_job_scheduler remove_job_scheduler?

  def get_job_scheduler(id) = @schedulers[id]

  def close
    @closed = true
  end
end

# Shared helpers for scheduler and cron parity tests.
module SchedulerCronChecks
  def capture
    { ok: yield }
  rescue StandardError => e
    { error: e.message }
  end

  def summarize_cf(status)
    {
      name: status[:name], nextRunAt: status[:nextRunAt], isRunning: status[:isRunning],
      lastError: status[:lastError], totalRuns: status[:totalRuns], totalFailures: status[:totalFailures],
      hasLastRun: !status[:lastRunAt].nil?, hasLastSuccess: !status[:lastSuccessAt].nil?,
      enabled: status[:enabled]
    }
  end

  def summarize_nc(job)
    {
      name: job[:name], cron: job[:cron], status: job[:status],
      runCount: job[:runCount], hasLast: !job[:lastRun].nil?, hasNext: !job[:nextRun].nil?
    }
  end

  def summarize_bq(job)
    out = job.except(:lastRun).merge(hasLastRun: !job[:lastRun].nil?)
    out[:nextRun] = out[:nextRun].utc.iso8601(3) if out[:nextRun].is_a?(Time)
    out
  end

  def format_upserts(upserts)
    upserts.map do |item|
      opts = item[:repeatOpts].transform_values { |v| v.is_a?(Time) ? v.utc.iso8601(3) : v }
      item.merge(repeatOpts: opts)
    end
  end
end

# Assertions for Cloudflare, Default and PostgreSQL schedulers.
module SchedulerAssertions
  S = Molecule::Providers::Scheduler

  def check_cloudflare(expected)
    cf = S::Cloudflare.new
    ran = register_cf_tasks(cf)
    assert_equal expected[:cfBeforeStart], cf.run_due_tasks
    cf.start
    assert_equal(expected[:cfStatuses], cf.run_due_tasks.map { |s| summarize_cf(s) })
    check_cloudflare_teardown(cf, ran, expected)
  end

  def check_cloudflare_teardown(scheduler, ran, expected)
    assert_equal [expected[:cfRan], expected[:cfUnscheduled]],
                 [ran, [scheduler.unschedule('ok'), scheduler.unschedule('missing')]]
    scheduler.stop
    assert_equal expected[:cfAfterStop], scheduler.run_due_tasks
  end

  def register_cf_tasks(scheduler)
    ran = []
    scheduler.schedule(name: 'ok', intervalMs: 1000, handler: -> { ran << 'ok' })
    scheduler.schedule(name: 'disabled', intervalMs: 1000, enabled: false, handler: -> { ran << 'disabled' })
    scheduler.schedule(name: 'boom', intervalMs: 1000, handler: boom_handler(ran))
    ran
  end

  def boom_handler(ran)
    lambda do
      ran << 'boom'
      raise TypeError, 'secret detail'
    end
  end

  def check_default(expected)
    errors = [capture { S::Default.new(staggerMs: -1) },
              capture { S::Default.new(staggerMs: 0).schedule(name: 'bad', intervalMs: 0, handler: -> {}) }]
    assert_equal expected[:defErrors], errors
    sched = S::Default.new(staggerMs: 0)
    done = Queue.new
    count = schedule_one_off(sched, done)
    assert_equal expected[:defBefore], sched.get_status('tick')
    run_default_tick(sched, done, count, expected)
  end

  def schedule_one_off(sched, done)
    box = [0]
    sched.schedule(name: 'tick', intervalMs: 60_000, handler: lambda {
      box[0] += 1
      sched.unschedule('tick')
      done << true
    })
    box
  end

  def run_default_tick(sched, done, count, expected)
    sched.start
    done.pop
    assert_equal expected[:defCount], count[0]
    assert_nil sched.get_status('tick')
    sched.stop
  end
end

# Assertions for PostgreSQL-coordinated scheduler and advisory locks.
module PostgresSchedulerAssertions
  S = Molecule::Providers::Scheduler

  def check_postgresql(expected)
    keys = ['nightly-sweep', 'billing-sync', 'cleanup', 'emoji-🚀'].map do |name|
      S::PostgresLockMath.advisory_key_for_task(name)
    end
    assert_equal expected[:advisoryKeys], keys
    check_pg_lock(expected)
    check_pg_provider(expected)
  end

  def check_pg_lock(expected)
    queries = []
    grant = [true]
    client = fake_pg_client(queries) { grant[0] }
    lock = S::PostgresTaskRunLock.new(connectionString: 'postgres://test/db', lockClassId: 8_675_311,
                                      connect: ->(_) { client })
    assert_pg_lock_runs(lock, grant, queries, expected)
  end

  def assert_pg_lock_runs(lock, grant, queries, expected)
    runs = 0
    assert_equal expected[:pgWon], lock.run_exclusive('nightly-sweep') { runs += 1 }
    grant[0] = false
    assert_equal expected[:pgSkipped], lock.run_exclusive('nightly-sweep') { runs += 1 }
    lock.close
    assert_equal [expected[:pgRuns], expected[:pgQueries], expected[:pgMissingUrl]],
                 [runs, queries, missing_url_error]
  end

  def fake_pg_client(queries, &grant)
    client = Object.new
    client.define_singleton_method(:query) do |sql, params|
      queries << { sql:, params: }
      sql.include?('pg_try_advisory_lock') ? { rows: [{ locked: grant.call }] } : { rows: [] }
    end
    client.define_singleton_method(:end) { nil }
    client
  end

  def missing_url_error
    prev = ENV.delete('DATABASE_URL')
    capture { S::PostgresTaskRunLock.new({}).run_exclusive('x', -> {}) }
  ensure
    ENV['DATABASE_URL'] = prev if prev
  end

  def check_pg_provider(expected)
    done = Queue.new
    runs = [0]
    prov = S::Postgresql.new(staggerMs: 0, lock: pass_through_lock)
    prov.schedule(name: 'job', intervalMs: 60_000, handler: pg_job_handler(runs, done))
    prov.start
    done.pop
    sleep 0.02
    assert_equal [expected[:pgProvRuns], expected[:pgStatusSummary]],
                 [runs[0], pg_status_summary(prov.get_status('job'))]
    prov.stop
  end

  def pg_job_handler(runs, done)
    lambda do
      runs[0] += 1
      done << true
    end
  end

  def pass_through_lock
    lock = Object.new
    lock.define_singleton_method(:run_exclusive) do |_name, **_opts, &blk|
      blk.call
      true
    end
    lock
  end

  def pg_status_summary(status)
    { name: status[:name], totalRuns: status[:totalRuns], totalFailures: status[:totalFailures],
      lastError: status[:lastError], hasLastRun: !status[:lastRunAt].nil?, enabled: status[:enabled] }
  end
end

# Assertions for node-cron and BullMQ cron providers.
module CronAssertions
  def check_node_cron_lifecycle(cron, expected)
    calls = [0]
    handler = lambda do
      calls[0] += 1
      raise 'manual fail' if calls[0] == 2
    end
    id = cron.schedule('lifecycle', '0 0 1 1 *', handler, { runOnInit: true, maxRuns: 3 })
    snaps = run_node_cron_steps(cron, id, expected)
    assert_node_cron_finish(cron, id, snaps, calls[0], expected)
  end

  def run_node_cron_steps(cron, id, expected)
    snaps = [nc_snap(cron)]
    cron.pause(id)
    assert_equal(expected[:ncManualFail], capture { cron.run_now(id) })
    snaps << nc_snap(cron)
    cron.resume(id)
    snaps << nc_snap(cron)
    cron.run_now(id)
    snaps << nc_snap(cron)
  end

  def nc_snap(cron) = summarize_nc(cron.list.first)

  def assert_node_cron_finish(cron, id, snaps, calls, expected)
    assert_equal [expected[:ncSnaps], expected[:ncCalls]], [snaps, calls]
    assert_equal expected[:ncLimitErr], capture { cron.run_now(id) }[:error].gsub(id, '<id>')
    assert_equal(expected[:ncMissingErr], capture { cron.cancel('missing-id') })
    cron.cancel(id)
    assert_equal expected[:ncAfterCancel], cron.list
  end

  def check_bullmq_lifecycle(bull, queue, expected)
    calls = [0]
    opts = { maxRuns: 5, startDate: '2026-01-01T00:00:00.000Z', endDate: '2027-01-01T00:00:00.000Z',
             runOnInit: true, noOverlap: true }
    id = bull.schedule('nightly', '0 3 * * *', -> { calls[0] += 1 }, opts)
    assert_equal [expected[:bqId], expected[:bqListActive]], [id, bq_summaries(bull)]
    check_bullmq_pause(bull, queue, id, expected, calls)
  end

  def check_bullmq_pause(bull, queue, id, expected, calls)
    bull.pause(id)
    assert_equal expected[:bqPauseVal], queue.kv['test-cron:cron-paused:nightly']
    assert_equal expected[:bqListPaused], bq_summaries(bull)
    check_bullmq_worker_and_cancel(bull, queue, id, expected, calls)
  end

  def bq_summaries(bull) = bull.list.map { |j| summarize_bq(j) }

  def check_bullmq_worker_and_cancel(bull, queue, id, expected, calls)
    bull.process_job('nightly')
    assert_equal expected[:bqCallsWhilePaused], calls[0]
    bull.resume(id)
    bull.process_job('nightly')
    bull.run_now(id)
    assert_equal expected[:bqCalls], calls[0]
    assert_bullmq_errors_and_close(bull, queue, id, expected)
  end

  def assert_bullmq_errors_and_close(bull, queue, id, expected)
    bull.schedule('failing', '0 4 * * *', -> { raise 'private db message' })
    assert_equal [expected[:bqWorkerFail], expected[:bqCancelMissing], expected[:upserts]],
                 [capture { bull.process_job('failing') }, capture { bull.cancel('ghost') },
                  format_upserts(queue.upserts)]
    [id, 'failing'].each { |job_id| bull.cancel(job_id) }
    bull.close
  end
end

# Behavioral parity tests for scheduler-{cloudflare,default,postgresql} and cron-{node-cron,bullmq}.
class SchedulerCronTest < Minitest::Test
  include SchedulerCronChecks
  include SchedulerAssertions
  include PostgresSchedulerAssertions
  include CronAssertions

  C = Molecule::Providers::Cron
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/scheduler_cron.mjs'))
  raise 'Published scheduler/cron reference unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    silent = Object.new
    %i[trace debug info warn error].each { |lvl| silent.define_singleton_method(lvl) { |*| nil } }
    Molecule::Bond.bond(:logger, silent)
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_scheduler_cloudflare = check_cloudflare(REF[:cloudflare])
  def test_scheduler_default = check_default(REF[:default])
  def test_scheduler_postgresql = check_postgresql(REF[:postgresql])

  def test_cron_node_cron
    expected = REF[:nodeCron]
    nc = C::NodeCron.new(timezone: 'UTC')
    assert_equal(expected[:ncInvalidErr], capture { nc.schedule('bad', 'not-a-cron', -> {}) })
    check_node_cron_lifecycle(nc, expected)
  ensure
    nc&.close
  end

  def test_cron_bullmq
    expected = REF[:bullmq]
    assert_equal(expected[:bqBadUrl], capture { C::Bullmq.new(connection: { url: 'http://not-redis' }) })
    queue = FakeBullmqQueue.new
    bq = C::Bullmq.new(connection: { url: 'rediss://alice:s%40cret@redis.test:6380/2' },
                       queueName: 'test-cron', timezone: 'UTC', queue:)
    assert_equal expected[:connection], bq.connection_options
    check_bullmq_lifecycle(bq, queue, expected)
  end
end
