# frozen_string_literal: true

require 'minitest/autorun'
require 'json'
require 'open3'
require 'time'
require_relative '../lib/molecule/providers/redis_rate_limit'

class RateLimitTest < Minitest::Test
  P = Molecule::Providers
  START = 1_700_000_000_123

  def setup
    require_relative '../lib/molecule/rate_limit'
    @prefix = SecureRandom.uuid
    @now = START
    @clock = -> { @now }
    output, status = Open3.capture2('node', File.join(__dir__, 'reference/rate-limit.mjs'), @prefix)
    raise 'Published rate limit contracts unavailable' unless status.success?

    @ref = JSON.parse(output, symbolize_names: true)
  end

  def teardown
    Molecule::Bond.unexpect_bond('rate-limit')
    Molecule::Bond.reset
  end

  def test_memory
    exercise(:memory, P::MemoryRateLimit.new(clock: @clock))
  end

  def test_workspace_windows
    exercise(:workspace, P::MemoryRateLimit.new(clock: @clock))
  end

  def test_redis
    adapter = P::RedisRateLimit.new(clock: @clock)
    adapter.configure(keyPrefix: @prefix, windowMs: 2500, max: 3)
    assert_equal 1, adapter.remaining('shared')
    adapter.reset('shared')
    exercise(:redis, adapter)
  end

  def test_atomic
    [P::MemoryRateLimit.new, P::RedisRateLimit.new].each do |adapter|
      adapter.configure(keyPrefix: @prefix, max: 7)
      workers = Array.new(24) { Thread.new { adapter.consume('burst') } }
      assert_equal(7, workers.map(&:value).count { |result| result[:allowed] })
      assert_equal 0, adapter.remaining('burst')
      adapter.reset('burst')
    end
  end

  def test_failure
    client = Object.new
    closed = P::RedisRateLimit.new(client:, fail_mode: 'closed')
    opened = P::RedisRateLimit.new(client:, fail_mode: 'open')
    refute closed.consume('a')[:allowed]
    assert_equal 0, closed.remaining('a')
    assert opened.consume('a')[:allowed]
    assert_equal 100, opened.remaining('a')
    refute opened.consume('a', 101)[:allowed]
  end

  def test_http
    error = assert_raises(Molecule::Bond::ConfigurationError) { Molecule::RateLimit.provider }
    assert_equal @ref[:missing], error.message
    Molecule::RateLimit.provider = P::MemoryRateLimit.new(clock: @clock)
    @now += 2500
    app = ->(env) { [env['status'], {}, []] }
    middleware = Molecule::RateLimit::Middleware.new(app, max: 1, windowMs: 4000, keyPrefix: 'route:',
                                                          skipFailedRequests: true)
    assert_equal(@ref[:http], [500, 201, 200].map { |status| request(middleware, status) })
  end

  private

  def request(middleware, code)
    status, headers, body = middleware.call('REMOTE_ADDR' => 'ip', 'status' => code)
    assert_equal 'application/json', headers.delete('content-type') if status == 429
    result = { status:, headers: headers.transform_keys(&:to_sym) }
    result[:body] = JSON.parse(body.join, symbolize_names: true) unless body.empty?
    result
  end

  def exercise(name, provider)
    Molecule::RateLimit.provider = provider
    Molecule::RateLimit.configure(keyPrefix: @prefix, windowMs: 2500, max: 3)
    reference = @ref.fetch(name)
    assert_equal(reference[:results], reference[:ops].map { |operation, *args| run_operation(operation, args) })
  end

  def run_operation(operation, args)
    if operation == 'wait'
      @now += args.first
      return
    end
    result = Molecule::RateLimit.public_send(operation == 'getRemaining' ? :remaining : operation, *args)
    result[:resetAt] = result[:resetAt].iso8601(3) if result.is_a?(Hash) && result[:resetAt]
    result
  rescue RangeError => e
    e.message
  end
end
