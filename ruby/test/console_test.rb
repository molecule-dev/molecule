# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require_relative '../lib/molecule/providers/console'

class ConsoleTest < Minitest::Test
  output, status = Open3.capture2('node', File.join(__dir__, 'reference/console.mjs'))
  raise 'Published console contracts failed' unless status.success?

  REF = JSON.parse(output)
  P = Molecule::Providers
  LEVELS = Molecule::Logger::LEVELS.take(5)

  def setup
    @logs = []
    @adapter = Object.new
    logs = @logs
    LEVELS.each do |level|
      @adapter.define_singleton_method(level) { |*args| logs << [level, *args] }
    end
    Molecule::Bond.bond(:logger, @adapter)
  end

  def teardown
    Molecule::Bond.unbond(:logger)
  end

  def test_console
    REF.fetch('basic').each do |method, *args|
      out, err = capture_io { Molecule::Logger::Console.public_send(method, *args) }
      if %w[info debug].include?(method)
        assert_equal "message 123\n", out
        assert_empty err
      else
        assert_equal "message 123\n", err.lines.first
        assert_empty out
      end
    end
  end

  def test_levels
    child = P::LogLevel.new(name: 'child', level: :warn, target: @adapter)
    LEVELS.each { |key| child.public_send(key, 'child') }
    adapter = P::LogLevel.new(target: @adapter)
    REF.fetch('levels').each do |level|
      adapter.level = level
      assert_equal level, adapter.level.to_s
      LEVELS.each { |key| adapter.public_send(key, 'event') }
    end
    check_logs('filtered')
  end

  def test_activity
    P::ConsoleActivity.new.record(id: 'i', type: 'sync', status: 'done', timestamp: 42, detail: 'excluded')
    check_logs('activity')
  end

  def test_errors
    adapter = P::ConsoleErrors.new
    adapter.set_user(id: 'alice')
    ids = messages(adapter)
    ids << adapter.capture_exception('error', user: { id: 'bob' }, request: { path: '/' })
    adapter.set_user(nil)
    ids << adapter.capture_message('clear')
    check_error_logs(adapter, ids)
  end

  def check_error_logs(adapter, ids)
    assert_equal REF.fetch('flushed'), adapter.flush
    assert_equal(ids, @logs.map { |_, _, fields| fields.delete(:eventId) })
    assert_equal 7, ids.uniq.size
    check_logs('errors')
  end

  private

  def messages(adapter)
    %w[debug info warning error fatal].map do |level|
      adapter.capture_message('event', level, tags: { id: 'x' }, extra: { test: true }, ignored: 1)
    end
  end

  def check_logs(name)
    assert_equal REF.fetch(name), JSON.parse(JSON.generate(@logs))
  end
end
