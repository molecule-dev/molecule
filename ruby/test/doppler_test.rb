# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class DopplerTest < Minitest::Test
  Doppler = Molecule::Providers::Doppler
  A = 'RUBY_TEST_SAMPLE_A'
  B = 'RUBY_TEST_SAMPLE_B'
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/doppler.mjs'), err: File::NULL)
  raise 'Doppler reference unavailable' unless status.success?

  REF = JSON.parse(raw.lines.last, symbolize_names: true)

  def setup
    @saved = ENV.values_at(A, B)
    ENV[A] = 'local'
    ENV[B] = 'alternate'
    Molecule::HTTP.client = self
    @calls = []
  end

  def teardown
    ENV[A], ENV[B] = @saved
    Molecule::Bond.reset
  end

  def request(url, **opts)
    @calls << [url, opts[:method], opts[:headers].transform_keys(&:to_sym), opts[:redirect], opts[:body]]
    assert_equal 10_000, opts[:timeout]
    assert_equal 'text', opts[:responseType]
    return @transport.call(url) if @transport

    response = { status: @sample[:status], data: @sample[:body] }
    raise Molecule::HTTP::Error.new('failure', response:, request: {}) if response[:status] >= 400

    response
  end

  def test_reference
    capture_io do
      REF[:results].each do |row|
        @doppler = Doppler.new(**REF[:config], **row[:options])
        assert_equal 'doppler', @doppler.name
        row[:cases].each { |sample| compare(sample) }
      end
    end
  end

  def test_sync
    doppler = Doppler.new(**REF[:config])
    @sample = { status: 200, body: JSON.generate(A => 'remote') }
    doppler.sync_to_env([A, B])
    assert_equal %w[remote alternate], ENV.values_at(A, B)
    assert_equal({ A => 'remote', B => nil }, doppler.get_many([A, B]))
    assert_equal 1, @calls.size
  end

  def test_concurrent_denial
    doppler = Doppler.new(**REF[:config])
    finish = ::Queue.new
    thread, started = read_in_background(doppler, finish)
    assert started.pop(timeout: 3)
    assert_raises(Doppler::Denied) { doppler.get(B) }
    finish.push(true)
    assert_instance_of Doppler::Denied, thread.value
    assert_raises(Doppler::Denied) { doppler.get(A) }
  ensure
    finish&.push(true)
  end

  private

  def read_in_background(doppler, finish)
    started = ::Queue.new
    slow_request(started, finish)
    thread = Thread.new do
      doppler.get(A)
    rescue Doppler::Denied => e
      e
    end
    [thread, started]
  end

  def slow_request(started, finish)
    @transport = lambda do |_url|
      if @calls.size == 1
        started.push(true)
        finish.pop
        next({ data: JSON.generate(A => 'old') })
      end
      raise Molecule::HTTP::Error.new('failure', response: { status: 403 }, request: {})
    end
  end

  def compare(sample)
    @sample = sample
    @calls = []
    actual = invoke(sample)
    assert_equal sample[:calls], JSON.parse(JSON.generate(@calls), symbolize_names: true)
    assert_equal [sample[:result]], [actual]
  end

  def invoke(sample)
    method = { 'isAvailable' => :available?, 'getMany' => :get_many }.fetch(sample[:method], sample[:method])
    result = @doppler.public_send(method, *sample[:args])
    result.is_a?(Hash) ? result.compact.transform_keys(&:to_sym) : result
  rescue Doppler::Failure, ArgumentError => e
    { error: e.message }
  end
end
