# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/markets'

class CryptoPricesTest < Minitest::Test
  Markets = Molecule::Providers::Markets
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/crypto-prices.mjs'))
  raise 'Published crypto providers unavailable' unless status.success?

  REF = JSON.parse(raw)
  METHODS = { 'listCoins' => :list_coins, 'getPrice' => :get_price, 'getHistorical' => :get_historical,
              'getMarketStats' => :get_market_stats, 'listSupportedSymbols' => :list_supported_symbols }.freeze

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, headers:, timeout:, **options)
    assert_equal 1450, timeout
    assert_equal 'text', options.fetch(:responseType)
    @requests << [url, headers]
    return { data: JSON.generate(@sample['data']) } if @sample['status'] == 200

    response = { status: @sample['status'], headers: { 'retry-after' => @sample['delay'] } }
    raise Molecule::HTTP::Error.new('failure', request: {}, response:)
  end

  def test_gecko = exercise('gecko', Markets::CoinGecko)
  def test_cap = exercise('cap', Markets::CoinMarketCap)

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
    args = @sample.fetch('args').map { |arg| arg.is_a?(Hash) ? arg.transform_keys(&:to_sym) : arg }
    { value: adapter.public_send(METHODS.fetch(@sample['method']), *args) }
  rescue Markets::Crypto::RateLimitedError => e
    { error: { message: e.message, retry: e.retry_after_seconds } }
  rescue Markets::Crypto::HttpError => e
    { error: { message: e.message, status: e.status } }
  rescue RuntimeError => e
    { error: { message: e.message } }
  end
end
