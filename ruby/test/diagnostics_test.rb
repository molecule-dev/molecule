# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'json'
require_relative '../lib/molecule/notifications'

class DiagnosticsTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/diagnostics.mjs'))
  raise 'Published diagnostics unavailable' unless status.success?

  REF = JSON.parse(output)
  B = Molecule::Bond
  N = Molecule::Notifications

  def setup
    @logs = []
    @metrics = []
    install('two')
  end

  def teardown
    B.reset
  end

  def test_proxies
    logger = B.logger
    analytics = B.analytics
    B.unbond_singleton(:analytics)
    analytics.track(name: 'before')
    %w[one two].each { |id| exercise(id, logger, analytics) }
    B.unbond_singleton(:analytics)
    analytics.track(name: 'after')
    assert_equal REF.fetch('diagnostics'), normalized(logs: @logs, metrics: @metrics)
  end

  def test_errors
    require_relative '../lib/molecule/core/error_tracking'
    api = Molecule::ErrorTracking
    reports = [observe(api)]
    adapter = Object.new
    %i[capture_message capture_exception set_user flush].each do |key|
      adapter.define_singleton_method(key) { |*| raise 'test' }
    end
    api.provider = adapter
    assert_equal REF.fetch('reports'), normalized(reports.push(observe(api), @logs))
  end

  def test_notifications
    trace = [N.provider?, N.notify_all(name: 'test')]
    %w[ok fail throws].each { |id| add_channel(id) }
    results = N.notify_all(name: 'test')
    check_time(results)
    trace.push(N.provider?, N.providers.keys, results, @logs)
    assert_equal REF.fetch('channels'), normalized(trace)
  end

  private

  def check_time(results)
    times = results.map { |result| result.delete(:sentAt) }
    assert_equal 1, times.uniq.size
    assert_instance_of Time, Time.iso8601(times.first)
  end

  def normalized(data) = JSON.parse(JSON.generate(data))

  def exercise(id, logger, analytics)
    install(id)
    logger.debug('connected')
    analytics.identify(userId: 'a')
    analytics.track(name: 'event')
    analytics.page(path: '/')
  end

  def observe(api)
    [api.capture_exception(RuntimeError.new('x')), api.capture_message('x'), api.scope_user(nil), api.flush]
  end

  def install(id)
    B.bond_singleton(:logger, recorder(id, @logs, %i[debug warn error]))
    B.bond_singleton(:analytics, recorder(id, @metrics, %i[identify track page]))
  end

  def recorder(id, destination, methods)
    instance = Object.new
    methods.each do |key|
      instance.define_singleton_method(key) { |message, *| destination << [id, key, message] }
    end
    instance
  end

  def add_channel(id)
    instance = Object.new
    instance.define_singleton_method(:deliver) do |item|
      raise 'delivery' if id == 'throws'

      id == 'fail' ? { success: false, error: 'rejected' } : { success: true, channel: 'overridden', id: item[:name] }
    end
    N.register(id, instance)
    assert_same instance, N.provider(id)
  end
end
