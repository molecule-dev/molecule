# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class GeoTest < Minitest::Test
  Geo = Molecule::Providers::Geo
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/geo.mjs'))
  raise 'Published geolocation packages unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, headers:, timeout:, **options)
    @calls << [url, headers.transform_keys(&:to_sym)]
    assert_equal 1234, timeout
    assert_equal 'text', options.fetch(:responseType)
    if @sample[:status] != 200
      raise Molecule::HTTP::Error.new('status', request: {}, response: { status: @sample[:status] })
    end

    { data: JSON.generate(@sample[:data]) }
  end

  def test_google = exercise(:google, Geo::Google)
  def test_mapbox = exercise(:mapbox, Geo::Mapbox)
  def test_nominatim = exercise(:nominatim, Geo::Nominatim)
  def test_photon = exercise(:photon, Geo::Photon)

  private

  def exercise(id, klass)
    @provider = klass.new(**REF[:config])
    expected = REF[:results].fetch(id)
    [nil, 'mi', 'km'].zip(expected[:distances]) do |unit, value|
      assert_in_delta value, @provider.distance(REF[:from], REF[:to], unit), 1e-9
    end
    Time.stub(:now, Time.at(1_700_000_000)) do
      expected[:cases].each { |sample| compare(sample) }
    end
  end

  def compare(sample)
    @sample = sample
    @calls = []
    actual = invoke(sample)
    assert_equal sample[:calls], @calls
    assert_equal sample[:result], actual
  end

  def invoke(sample)
    method = { 'reverseGeocode' => :reverse_geocode, 'getTimezone' => :get_timezone }.fetch(sample[:method],
                                                                                            sample[:method])
    @provider.public_send(method, *sample[:args])
  rescue RuntimeError => e
    { error: e.message }
  end
end
