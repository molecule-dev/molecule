# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/markets'

class EquityTest < Minitest::Test
  Markets = Molecule::Providers::Markets
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/equity.mjs'))
  raise 'Published equity providers unavailable' unless status.success?

  REF = JSON.parse(raw)
  METHODS = { 'getQuote' => :get_quote, 'getHistorical' => :get_historical, 'searchSymbol' => :search_symbol,
              'getFundamentals' => :get_fundamentals, 'listSupportedExchanges' => :list_supported_exchanges }.freeze

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, headers:, timeout:, **options)
    assert_equal 1450, timeout
    assert_equal 'text', options.fetch(:responseType)
    body = @sample['bodies'].fetch(@requests.size)
    @requests << [url, headers, options[:redirect]]
    return { data: JSON.generate(body) } if @sample['status'] == 200

    response = { status: @sample['status'], headers: { 'retry-after' => '3.2' } }
    raise Molecule::HTTP::Error.new('failure', request: {}, response:)
  end

  def test_alpha = exercise('alpha', Markets::AlphaVantage)
  def test_iex = exercise('iex', Markets::Iex)
  def test_polygon = exercise('polygon', Markets::Polygon)

  private

  def exercise(kind, klass)
    REF['result'].fetch(kind).each do |sample|
      @sample = sample
      @requests = []
      adapter = klass.new(api_key: sample['apiKey'], timeout: 1450, clock: -> { Time.iso8601(REF['now']) })
      actual = replay(adapter)
      assert_equal sample['calls'], @requests
      assert_equal sample.slice('error', 'value'), JSON.parse(JSON.generate(actual)), sample['method']
    end
  end

  def replay(adapter)
    { value: adapter.public_send(METHODS.fetch(@sample['method']), *@sample.fetch('args')) }
  rescue Markets::Equity::Error => e
    assert_nil e.cause
    refute_includes e.message, 'sample'
    { error: { message: e.message, details: e.details } }
  end
end
