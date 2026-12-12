# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class DecisionsTest < Minitest::Test
  Decisions = Molecule::Providers::Decisions
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/decisions.mjs'))
  raise 'Published decision providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def post(url, body, headers:, signal:, **options)
    assert_nil signal
    assert_equal 'text', options.fetch(:responseType)
    @calls << [url, 'POST', headers, body]
    status = @statuses.shift || 200
    response = { status:, data: @body, headers: { 'retry-after' => '0.001' } }
    return response if status == 200

    raise Molecule::HTTP::Error.new('failure', request: {}, response:)
  end

  def outcome(provider, data)
    { result: provider.decide(data) }
  rescue Decisions::Failure => e
    { error: e.message, status: e.status }
  rescue RuntimeError => e
    { error: e.message }
  end

  def build(name, config)
    options = { base_url: config[:baseUrl], api_key: config[:apiKey], model: config[:model],
                headers: -> { { 'x-request' => 'fixture' } } }
    options[:max_options] = config[:maxOptions] if config.key?(:maxOptions)
    return Decisions::Liquid.new(**options, decisions_url: config[:decisionsUrl]) if name == 'liquid-d1'

    Decisions::Provider.new(name, **options)
  end

  def serialized(value) = value.is_a?(String) ? value : JSON.generate(value)

  def verify(name, row)
    provider = build(name, row[:config])
    @statuses = row[:statuses].dup
    @body = serialized(row[:result])
    @calls = []
    actual = outcome(provider, row[:data])
    assert_equal row[:outcome], actual
    assert_equal row[:calls], JSON.parse(JSON.generate(@calls), symbolize_names: true)
  end

  (Decisions::Provider::SETTINGS.keys + ['liquid-d1']).each do |name|
    define_method("test_#{name.tr('-', '_')}") do
      slot, factory = Molecule::Providers::FACTORIES.fetch("ai-decisions-#{name}")
      assert_equal :'ai-decisions', slot
      assert_equal name, factory.call.name
      REF.fetch(name.to_sym).each { |row| verify(name, row) }
    end
  end
end
