# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class EmbeddingsTest < Minitest::Test
  Adapters = Molecule::Providers::Embeddings
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/embeddings.mjs'))
  raise 'Published embeddings unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_gemini
    REF.fetch(:gemini).each { |trace| compare_adapter(Adapters::Gemini, trace) }
  end

  def test_openai
    REF.fetch(:openai).each { |trace| compare_adapter(Adapters::OpenAI, trace) }
  end

  def post(url, body, **opts)
    check_options(opts)
    status, payload, retry_after = @trace.fetch(:replies).fetch(@calls.length)
    @calls << [url, 'POST', opts[:headers].transform_keys(&:to_sym), body, opts[:redirect]]
    raise IOError if status.zero?

    data = payload.is_a?(String) ? payload : JSON.generate(payload)
    { status:, data:, headers: { 'retry-after' => retry_after || '0' } }
  end

  private

  def check_options(opts)
    assert_equal 60_000, opts[:timeout]
    assert_equal 'text', opts[:responseType]
    assert_operator opts.dig(:response_limits, :success), :>, 0
  end

  def compare_adapter(klass, trace)
    @trace = trace
    @calls = []
    actual = execute(klass, trace)
    assert_equal trace.fetch(:calls), @calls
    assert_equal trace.slice(:error, :result), actual
  end

  def execute(klass, trace)
    provider = klass.new(**trace.fetch(:config), sleeper: ->(seconds) { assert_equal 0, seconds })
    method = trace.fetch(:method).gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
    { result: provider.public_send(method, trace.fetch(:arg)) }
  rescue Adapters::Error => e
    { error: { message: e.message, status: e.status, code: e.code }.compact }
  end
end
