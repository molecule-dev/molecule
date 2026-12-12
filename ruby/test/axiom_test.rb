# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/axiom/logger'

module AxiomFixture
  Response = Struct.new(:code, :body) do
    def [](_key) = '0'
  end

  def options(codes)
    @requests = []
    @codes = codes
    { token: ' fixture ', dataset: ' demo/one ', org_id: ' test ', edge_url: 'https://ingest.invalid///',
      env: 'dev', region: '', service: 'api', stamp: { app: 'chat' }, retry_base_ms: 1, max_retries: 2,
      flush_interval_ms: 60_000, before_send: method(:redact), transport: method(:request) }
  end

  def redact(event)
    return if event[:event] == 'skip'

    event[:_time] = 'clock' unless event[:event] == 'sample'
    event
  end

  def request(url, body, headers, timeout:)
    raise unless timeout == 10

    @requests << { url:, headers: headers.transform_keys(&:downcase), documents: body.lines.map { |s| JSON.parse(s) } }
    code = @codes.shift || 200
    raise IOError if code.zero?

    Response.new(code.to_s, JSON.generate(failed: code == 201 ? 1 : 0))
  end

  def exercise(provider)
    provider.identify(user_id: 'id', email: 'a@example.org', name: 'Ana', traits: { flag: false, name: 'override' })
    provider.track(name: 'sample', anonymous_id: 'anon',
                   timestamp: Time.iso8601('2025-01-02T03:04:05.987Z'), properties: { n: 2 })
    provider.track(name: 'skip')
    provider.page(name: 'home', path: '/', properties: { name: 'ignored' })
    provider.group('group', flag: true)
  end

  def reference
    output, error, status = Open3.capture3({ 'PATH' => ENV.fetch('PATH') }, 'node',
                                           File.join(__dir__, 'reference/axiom.mjs'), unsetenv_others: true)
    assert status.success?, error
    JSON.parse(output)
  end
end

class AxiomTest < Minitest::Test
  include AxiomFixture

  Provider = Molecule::Providers::Axiom

  def test_ingest
    expected = reference.fetch('cases')
    cases = [[[], {}], [[429, 503, 201], {}], [[0, 500, 502], {}], [[400], {}],
             [[], { max_queue_events: 2 }], [[], { token: '' }]]
    assert_equal expected.length, cases.size
    cases.each_with_index do |(codes, extra), index|
      result = replay(Provider.new(**options(codes), **extra))
      expected[index].each { |key, value| assert_equal [value], [result.fetch(key)], "#{index} #{key}" }
    end
  end

  def replay(provider)
    exercise(provider)
    queued = provider.stats
    provider.flush
    flushed = provider.stats
    provider.shutdown
    provider.track(name: 'late')
    JSON.parse(JSON.generate(enabled: provider.enabled?, dataset: provider.dataset, queued:, flushed:,
                             closed: provider.stats, requests: @requests))
  end

  def test_utilities
    expected = reference
    cycle = { n: 1 }
    cycle[:me] = cycle
    assert_equal expected.fetch('cycle'), Provider::Serializer.dump(cycle)
    assert_equal expected.fetch('url'), Provider::Delivery.url('a b+/', nil)
    retry_headers = ['0', '0.125', '123', 'wrong', nil, 'Wed, 21 Oct 2015 07:28:00 GMT']
    assert_equal(expected.fetch('retry'), retry_headers.map { |h| Provider::Delivery.retry_after(h) })
  end

  def test_logs
    expected = reference.fetch('logs')
    %i[json object].each_with_index do |mode, index|
      local = []
      inner = recorder(local)
      log(Provider::Logger.new(inner:, fields_mode: mode, **options([])))
      assert_equal expected[index], JSON.parse(JSON.generate(requests: @requests, local:))
    end
  end

  def recorder(local)
    inner = Object.new
    %i[trace debug info warn error].each do |name|
      inner.define_singleton_method(name) do |*args|
        local << [name, *args]
      end
    end
    inner
  end

  def log(logger)
    logger.trace('trace')
    logger.debug('quiet')
    logger.info('hello', 1, true, { n: 2 }, { n: 3 }, nil, [2])
    logger.warn('warning')
    logger.error({ n: 4 }, 'boom')
    logger.flush
    logger.shutdown
  end

  def test_concurrent_drain
    provider = Provider.new(**options([]), max_batch_events: 8)
    5.times.map { |n| Thread.new { 40.times { |i| provider.track(name: "#{n}-#{i}") } } }.each(&:value)
    provider.shutdown
    verify_events(provider)
  end

  def verify_events(provider)
    events = @requests.flat_map { |request| request.fetch(:documents) }
    assert_equal 200, events.uniq.length
    assert_equal({ queued: 200, sent: 200, dropped: 0, pending: 0 }, provider.stats)
    assert(@requests.all? { |batch| batch[:documents].size <= 8 })
  end

  def test_deadline
    adapter = Provider.new(**options([]), max_batch_bytes: 1024)
    adapter.track(name: 'large', properties: { value: '➡' * 400 })
    adapter.track(name: 'pending')
    adapter.shutdown(deadline_ms: 0)
    assert_equal({ queued: 1, pending: 0, dropped: 2, sent: 0 }, adapter.stats)
    assert_empty @requests
  end
end
