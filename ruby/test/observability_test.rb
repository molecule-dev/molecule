# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/logger'
require_relative '../lib/molecule/analytics'

class ObservabilityTest < Minitest::Test
  output, status = Open3.capture2({ 'LOG_LEVEL' => 'DeBuG' }, 'node', File.join(__dir__, 'reference/observability.mjs'))
  raise 'Published observability packages unavailable' unless status.success?

  REFERENCE = JSON.parse(output)
  API = Molecule::Analytics
  LOG = Molecule::Logger

  def setup
    @previous = ENV.fetch('LOG_LEVEL', nil)
    ENV['LOG_LEVEL'] = 'DeBuG'
    @events = []
    @adapter = Object.new
    events = @events
    @adapter.define_singleton_method(:track) { |**event| events << event }
  end

  def teardown
    ENV['LOG_LEVEL'] = @previous
    API.reset_failure_throttle
    Molecule::Bond.reset
  end

  def test_logger
    previous = LOG.instance_variable_get(:@level)
    LOG.instance_variable_set(:@level, nil)
    trace = [LOG.level.to_s, LOG.logger?]
    output = []
    LOG::LEVELS.each { |level| exercise_level(level, trace, output) }
    LOG.reset
    assert_equal REFERENCE.fetch('logging'), trace << LOG.logger?
    assert_equal REFERENCE.fetch('output'), output
  ensure
    LOG.instance_variable_set(:@level, previous)
  end

  def test_console
    assert_output("info 1\n", "warning\n") do
      LOG::Console.info('info', 1)
      LOG::Console.warn('warning')
    end
  end

  def exercise_level(level, trace, output)
    LOG.level = level
    adapter = Object.new
    LOG::LEVELS.each do |key|
      adapter.define_singleton_method(key) { |*args| output << [level.to_s, key.to_s, *args] }
    end
    LOG.logger = adapter
    trace.push(LOG.level.to_s, LOG.logger?)
    LOG::LEVELS.take(5).each { |key| LOG.public_send(key, 'test', 1) }
  end

  def test_analytics
    trace = [API.provider?, missing { API.provider }]
    API.provider = @adapter
    trace.push(API.provider?, missing { API.group('a') }, API.flush, API.reset)
    assert_equal REFERENCE.fetch('analytics'), trace
  end

  def test_operations
    calls = []
    API.provider = recorder(calls)
    exercise_analytics
    assert_equal REFERENCE.fetch('calls'), JSON.parse(JSON.generate(calls))
  end

  def test_failure
    API.provider = @adapter
    errors = [RuntimeError.new('first'), RuntimeError.new('second'), nil, 'bad', { name: 'custom' }, 'bad']
    errors.each do |error|
      API.track_bond_failure(bond: 'mail', operation: 'send', error:, detail: 'x' * 540)
    end
    API.reset_failure_throttle
    API.track_bond_failure(bond: 'mail', operation: 'send', error: RuntimeError.new('y' * 600))
    assert_equal REFERENCE.fetch('events'), JSON.parse(JSON.generate(@events))
  end

  def test_throttle
    assert API.first_failure?('sign', 0)
    refute API.first_failure?('sign', 29)
    assert API.first_failure?('sign', 30)
    API.provider = Object.new
    assert_nil API.track_bond_failure(bond: 'test', operation: 'send')
  end

  private

  def missing(&)
    assert_raises(Molecule::Bond::ConfigurationError, &).message
  end

  def exercise_analytics
    API.identify(user_id: 'a')
    API.page(name: 'index')
    API.track(name: 'open')
    API.group('group', size: 2)
    API.flush
    API.reset
  end

  def recorder(calls)
    instance = Object.new
    %i[identify page track group flush reset].each do |key|
      instance.define_singleton_method(key) { |*args| calls << [key, *args] }
    end
    instance
  end
end
