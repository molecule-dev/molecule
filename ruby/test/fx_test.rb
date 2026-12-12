# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers/markets'

class FxTest < Minitest::Test
  Markets = Molecule::Providers::Markets
  raw, status = Open3.capture2({ 'PATH' => ENV.fetch('PATH') }, 'node', File.join(__dir__, 'reference/fx.mjs'),
                               unsetenv_others: true)
  raise 'Published FX providers unavailable' unless status.success?

  REF = JSON.parse(raw)
  METHODS = { 'getRate' => :get_rate, 'getDailyRates' => :get_daily_rates, 'convert' => :convert,
              'listSupportedCurrencies' => :list_supported_currencies }.freeze

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(key, **params)
    return request(key, **params) unless params.empty?

    @events << ['get', key]
    raise 'cache' if @mode == 'broken'

    @cache[key]
  end

  def set(key, value, ttl:)
    @events << ['set', key, value, ttl]
    raise 'cache' if @mode == 'broken'

    @cache[key] = JSON.parse(JSON.generate(value))
  end

  def request(url, headers:, timeout:, **params)
    assert_equal 1450, timeout
    assert_equal 'text', params.fetch(:responseType)
    @events << ['get-url', url, headers]
    raise Molecule::HTTP::Error.new('failure', request: {}, response: { status: 403 }) if @mode == 'error'

    { data: if @kind == 'ecb'
              REF['xml']
            else
              JSON.generate(REF.fetch(url.include?('currencies.json') ? 'codes' : 'json'))
            end }
  end

  def test_ecb = exercise('ecb', Markets::Ecb)
  def test_open = exercise('open', Markets::OpenExchange)

  def test_rejects_doctype
    assert_raises(RuntimeError) { Markets::Ecb.parse_ecb_xml('<!DOCTYPE Envelope><Envelope/>') }
  end

  private

  def exercise(kind, klass)
    @kind = kind
    REF.fetch('samples').fetch(kind).each do |sample|
      prepare(sample)
      results = (@mode == 'cache' ? 2 : 1).times.flat_map { replay(klass) }
      compare(sample, JSON.parse(JSON.generate(results)))
    end
  end

  def compare(sample, results)
    assert_equal sample['results'].length, results.length
    results.each_with_index { |row, i| assert_equal sample['results'][i], row, "#{@kind} #{@mode} #{i}" }
    assert_equal sample['events'], JSON.parse(JSON.generate(@events)), @mode
  end

  def prepare(sample)
    @events = []
    @cache = {}
    @mode = sample.fetch('mode')
    Molecule::Bond.unbond(:cache)
    Molecule::Bond.bond(:cache, self) if %w[cache broken].include?(@mode)
  end

  def replay(klass)
    provider = klass.new(timeout: 1450, app_id: @mode == 'missing' ? '' : 'sample +/id',
                         cache_ttl_ms: @mode == 'disabled' ? 0 : 5500)
    REF.fetch('ops').map do |method, *args|
      args = args.map { |arg| arg.is_a?(Hash) ? { as_of: Time.iso8601(arg['asOf']) } : arg }
      { 'value' => provider.public_send(METHODS.fetch(method), *args) }
    rescue RuntimeError => e
      { 'error' => e.message }
    end
  end
end
