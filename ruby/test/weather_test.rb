# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class WeatherTest < Minitest::Test
  Weather = Molecule::Providers::Weather
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/weather.mjs'))
  raise 'Published weather providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  METHODS = { 'getCurrent' => :get_current, 'getForecast' => :get_forecast, 'getHourly' => :get_hourly }.freeze

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, headers:, timeout:, **options)
    @calls << [url, headers.transform_keys(&:to_sym)]
    assert_equal 1450, timeout
    assert_equal 'text', options.fetch(:responseType)
    raise 'test sample redaction' if @sample[:status].zero?
    if @sample[:status] != 200
      raise Molecule::HTTP::Error.new('failure', request: {}, response: { status: @sample[:status] })
    end

    { data: JSON.generate(@sample[:data]) }
  end

  def test_open_meteo = exercise(:'open-meteo', Weather::OpenMeteo)
  def test_open_weather = exercise(:openweather, Weather::OpenWeather)

  private

  def exercise(id, klass)
    expected = REF[:reference].fetch(id)
    assert_equal(expected[:codes], (0..100).map { |i| klass.summarize_wmo_code(i) })
    expected[:owm].each_with_index { |code, index| assert_equal code, klass.owm_code_to_wmo_code(index) }
    @provider = klass.new(**REF[:config])
    expected[:cases].each { |sample| compare(sample) }
  end

  def compare(sample)
    @calls = []
    @sample = sample
    actual = invoke(sample)
    assert_equal sample[:calls], @calls
    assert_equal sample[:result], actual
  end

  def invoke(sample)
    result = @provider.public_send(METHODS.fetch(sample[:op]), *sample[:args])
    rows = result.is_a?(Hash) ? [result] : result
    rows.each do |row|
      field = row.key?(:time) ? :time : :date
      row[field] = row[field].utc.iso8601(3)
    end
    result
  rescue RuntimeError => e
    { error: e.message }
  end
end
