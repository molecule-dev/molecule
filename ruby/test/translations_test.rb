# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class TranslationsTest < Minitest::Test
  Adapters = Molecule::Providers::Translations
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/translations.mjs'))
  raise 'Published translation providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_deepl = exercise(:deepl, Adapters::DeepL)
  def test_google = exercise(:google, Adapters::Google)

  def post(url, body, **opts) = exchange('POST', url, body, opts)
  def get(url, **opts) = exchange('GET', url, nil, opts)

  private

  def exchange(method, url, body, opts)
    call = @calls.shift
    assert_equal call.fetch(:method), method
    assert_equal call.fetch(:url), url
    assert_equal call.fetch(:headers), opts[:headers].transform_keys(&:to_sym)
    assert_equal 'manual', opts[:redirect]
    body ? assert_equal(call.fetch(:body), body) : assert_nil(call.fetch(:body))
    reply(call)
  end

  def reply(call)
    { status: call.fetch(:status), data: call.fetch(:text), headers: { 'retry-after' => '0' } }
  end

  def exercise(name, klass)
    @provider = klass.new(**REF.fetch(:config), sleeper: ->(delay) { @waits << delay })
    REF.fetch(:traces).fetch(name).each do |trace|
      @calls = trace.fetch(:calls).dup
      @waits = []
      assert_equal trace.slice(:result, :error), perform(trace)
      assert_empty @calls
      assert_equal trace.fetch(:waits), @waits
    end
  end

  def perform(trace)
    method = trace[:method].gsub(/[A-Z]/) { |letter| "_#{letter.downcase}" }
    result = @provider.public_send(method, *trace.values_at(:arg).compact)
    result[:characterLimit] = 'Infinity' if result.is_a?(Hash) && result[:characterLimit] == Float::INFINITY
    { result: }
  rescue Adapters::Error => e
    { error: { message: e.message, status: e.status } }
  end
end
