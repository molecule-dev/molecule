# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/providers'

class HostedTest < Minitest::Test
  Hosted = Molecule::Providers::Hosted
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/hosted.mjs'))
  raise 'Published hosted packages unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def setup
    Molecule::HTTP.client = self
  end

  def teardown
    Molecule::Bond.reset
  end

  def get(url, **opts) = exchange('GET', url, nil, opts)
  def post(url, body, **opts) = exchange('POST', url, body, opts)

  def test_geolocation = exercise(:'geolocation-molecule', Hosted::Maps)
  def test_web_search = exercise(:'web-search-molecule', Hosted::WebSearch)
  def test_brave = exercise(:'web-search-brave', Molecule::Providers::Brave)

  def test_private_services
    %w[localhost [::1] 127.0.0.1 10.1.1.1 host.docker.internal 172.16.0.1].each do |host|
      assert Hosted::Maps.new(servicesUrl: "http://#{host}")
    end
    %w[example.org 127.example.org 172.32.0.1 192.169.0.1 user@localhost].each do |host|
      assert_raises(ArgumentError) { Hosted::Maps.new(servicesUrl: "http://#{host}") }
    end
  end

  private

  def exchange(verb, url, body, opts)
    assert_equal 6400, opts[:timeout]
    assert_equal 'text', opts[:responseType]
    assert_equal 'error', opts[:redirect]
    @calls << [verb, url, opts[:headers].transform_keys(&:to_sym), body]
    response = { status: @sample[:status], data: @sample[:text] }
    raise Molecule::HTTP::Error.new('error', request: {}, response:) if response[:status] >= 400

    response
  end

  def exercise(id, klass)
    expected = REF[:results].fetch(id)
    assert_equal expected[:name], klass.new.name
    expected[:cases].each do |sample|
      @calls = []
      @sample = sample
      actual = invoke(klass, sample)
      assert_equal sample[:calls], @calls
      compare(sample[:result], actual)
    end
  end

  def compare(expected, actual)
    return assert_in_delta expected, actual, 1e-9 if expected.is_a?(Numeric)

    assert_equal expected, actual
  end

  def invoke(klass, sample)
    provider = klass.new(**REF[:config], **sample[:opts])
    method = sample[:op] == 'reverseGeocode' ? :reverse_geocode : sample[:op]
    provider.public_send(method, *sample[:args])
  rescue Hosted::ServiceError, Molecule::Providers::Brave::Error => e
    { error: e.message, status: e.status, errorKey: e.respond_to?(:error_key) ? e.error_key : nil }.compact
  end
end
