# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/providers/monitoring'

class MonitoringTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/monitoring.mjs'))
  raise 'Published monitoring unavailable' unless status.success?

  REF = JSON.parse(output)
  API = Molecule::Monitoring
  Molecule::Bond.unexpect_bond(:monitoring)

  def setup
    @store = Molecule::Providers::DefaultMonitoring.new(check_timeout_ms: 30)
    @events = []
    @calls = []
    @snapshots = []
    @status = 'degraded'
    logger = Object.new
    events = @events
    %i[debug info warn].each { |key| logger.define_singleton_method(key) { |message| events << [key.to_s, message] } }
    Molecule::Bond.bond(:logger, logger)
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_registry
    assert_nil API.get_optional_provider
    refute API.provider?
    assert_equal REF['missing'], assert_raises(Molecule::Bond::ConfigurationError) { API.provider }.message
    API.provider = @store
    assert_same @store, API.provider
    assert_nil API.latest
  end

  def test_health
    API.provider = @store
    snapshot
    register
    2.times { snapshot }
    remove_broken
    connect
    snapshot
    @status = 'operational'
    snapshot
    compare
  end

  def test_http
    now = 0
    request = lambda do |_uri|
      now += 15
      204
    end
    rows = [{}, { expected_status: 200 }, { degraded_threshold_ms: 10 }].map do |options|
      check = API.http_check('https://api.example.test/ready', request:, clock: -> { now }, **options)
      [check.name, check.category, check.check]
    end
    assert_equal REF['http'], JSON.parse(JSON.generate(rows))
  end

  private

  def register
    @store.register(API.cache_check)
    @store.register(API.database_check)
    @store.register(API.bond_check('cache'))
    @store.register(API.custom_check('vendor') { { status: @status } })
    @store.register(API.custom_check('broken') { raise 'broken' })
    @store.register(API.custom_check('slow') { sleep 1 })
    assert_equal REF['names'], @store.registered_checks
  end

  def remove_broken
    assert_equal(REF['removed'], %w[broken slow none].map { |name| @store.deregister(name) })
  end

  def connect
    calls = @calls
    adapter = Object.new
    adapter.define_singleton_method(:query) { |sql| calls << sql }
    %i[set get delete].each do |method|
      adapter.define_singleton_method(method) { |*args| calls << [method, *args] }
    end
    Molecule::Bond.bond(:database, adapter)
    Molecule::Bond.bond(:cache, adapter)
  end

  def snapshot
    report = API.run_all
    assert_same report, API.latest
    rows = report[:checks].values.map do |row|
      timed = Time.iso8601(row[:checkedAt]) && row[:latencyMs] >= 0
      row.except(:latencyMs, :checkedAt).merge(timed:)
    end
    @snapshots << [report[:status], rows]
  end

  def compare
    assert_equal REF['snapshots'], JSON.parse(JSON.generate(@snapshots))
    assert_equal REF['events'], @events
    calls = JSON.parse(JSON.generate(@calls))
    assert_equal REF['calls'].grep(String), calls.grep(String)
    assert_equal REF['calls'].grep(Array), calls.grep(Array)
  end
end
