# frozen_string_literal: true

require 'minitest/autorun'
require 'open3'
require 'json'
require_relative '../lib/molecule/providers/amadeus/flights'
require_relative '../lib/molecule/providers/amadeus/hotels'
require_relative '../lib/molecule/providers/amadeus/travel'
require_relative '../lib/molecule/providers/shipping/easypost'
require_relative '../lib/molecule/providers/shipping/shippo'

# Shared mock HTTP client and normalization helpers for travel/shipping parity tests.
module TravelShippingSupport
  BASE_URL = 'https://amadeus.test'
  Amadeus = Molecule::Providers::Amadeus

  # Deterministic Molecule::HTTP mock supporting queued or route-matched replies.
  class MockHttp
    attr_reader :calls

    def initialize(replies: nil, route_map: nil)
      @replies = replies&.dup
      @route_map = route_map
      @calls = []
    end

    def get(url, **) = request(url, **, method: 'GET')
    def post(url, body = nil, **) = request(url, **, method: 'POST', body:)

    def request(url, **options)
      record_call(url, options)
      reply = next_reply(url)
      raise reply[:throwError] if reply[:throwError]

      deliver(reply)
    end

    private

    def record_call(url, options)
      headers = options.fetch(:headers, {}).transform_keys { |k| k.to_s.downcase.to_sym }
      @calls << { url:, method: options.fetch(:method, 'GET').to_s.upcase, headers:, body: options[:body] }
    end

    def next_reply(url)
      return match_route(url) if @route_map

      @replies.shift || { status: 200, body: {} }
    end

    def match_route(url)
      _, reply = @route_map.find { |pattern, _| url.include?(pattern.to_s) }
      reply || { status: 404, body: { errors: [{ detail: "Unhandled #{url}" }] } }
    end

    def deliver(reply)
      status = reply[:status] || 200
      body = reply[:body]
      raw = body.is_a?(String) ? body : JSON.generate(body || {})
      res = { status:, data: raw, headers: reply[:headers] || { 'content-type' => 'application/json' } }
      return res if status.between?(200, 299)

      raise Molecule::HTTP::Error.new("HTTP #{status}", request: {}, response: res)
    end
  end

  module_function

  def normalize(value)
    case value
    when Time then value.utc.iso8601(3)
    when Array then value.map { |item| normalize(item) }
    when Hash then value.transform_values { |val| normalize(val) }
    else value
    end
  end

  def with_env(overrides)
    saved = overrides.keys.to_h { |key| [key.to_s, ENV.fetch(key.to_s, nil)] }
    apply_env(overrides)
    yield
  ensure
    apply_env(saved || {})
  end

  def apply_env(values)
    values.each { |key, val| val.nil? ? ENV.delete(key.to_s) : ENV[key.to_s] = val }
  end

  def target_for(klass, base, name)
    case name
    when 'missing_creds'
      opts = klass == Amadeus::Flights ? {} : { clientId: '', clientSecret: '' }
      klass.new(baseUrl: BASE_URL, **opts)
    when 'oauth_429' then klass.new(baseUrl: BASE_URL, clientId: 'cid', clientSecret: 'csec')
    when 'mint_fail' then klass.new(baseUrl: BASE_URL, clientId: 'cid', clientSecret: 'bad')
    else base
    end
  end

  ERROR_FIELDS = { code: :code, status: :status,
                   retryAfterSeconds: :retry_after_seconds, offerId: :offer_id }.freeze

  def format_error(error)
    out = { error: error.message }
    ERROR_FIELDS.each { |key, reader| out[key] = error.public_send(reader) if error.respond_to?(reader) }
    out
  end

  def format_shipping_error(error)
    { error: error.message.sub(/(returned invalid JSON: ).*/, '\1<PARSE_ERROR>') }
  end

  def sort_calls(calls) = calls.sort_by { |call| [call[:url], call[:method]] }
end

class TravelShippingTest < Minitest::Test
  Amadeus = Molecule::Providers::Amadeus
  Shipping = Molecule::Providers::Shipping
  Support = TravelShippingSupport
  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/travel_shipping.mjs'))
  raise 'Published travel/shipping providers unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)
  METHODS = {
    'searchFlights' => :search_flights, 'getOffer' => :get_offer, 'priceOffer' => :price_offer,
    'searchHotels' => :search_hotels, 'getHotelOffers' => :get_hotel_offers, 'bookHotel' => :book_hotel,
    'searchTripOptions' => :search_trip_options, 'searchActivities' => :search_activities, 'searchCars' => :search_cars,
    'listSupportedCarriers' => :list_supported_carriers, 'createShipment' => :create_shipment,
    'getRates' => :get_rates, 'createLabel' => :create_label, 'voidLabel' => :void_label,
    'trackPackage' => :track_package
  }.freeze

  def teardown
    Molecule::Bond.reset
  end

  def test_flights_amadeus
    base = Amadeus::Flights.new(baseUrl: Support::BASE_URL, clientId: 'cid', clientSecret: 'csec',
                                timeout: 4000, offerCacheSize: 2)
    REF.fetch(:flights).each { |row| verify_amadeus(Support.target_for(Amadeus::Flights, base, row[:name]), row) }
  end

  def test_hotels_amadeus
    base = Amadeus::Hotels.new(baseUrl: Support::BASE_URL, clientId: 'cid', clientSecret: 'csec', timeout: 3000)
    REF.fetch(:hotels).each { |row| verify_amadeus(Support.target_for(Amadeus::Hotels, base, row[:name]), row) }
  end

  def test_travel_amadeus
    base = Amadeus::Travel.new(baseUrl: Support::BASE_URL, clientId: 'cid', clientSecret: 'csec', timeout: 4000)
    REF.fetch(:travel).each { |row| verify_travel(Support.target_for(Amadeus::Travel, base, row[:name]), row) }
  end

  def test_shipping_easypost
    provider = Shipping::EasyPost.new
    REF.fetch(:easypost).each { |row| verify_shipping(provider, row, %w[EASYPOST_API_KEY EASYPOST_API_URL]) }
  end

  def test_shipping_shippo
    provider = Shipping::Shippo.new
    REF.fetch(:shippo).each { |row| verify_shipping(provider, row, %w[SHIPPO_API_KEY SHIPPO_API_URL]) }
  end

  private

  def verify_amadeus(target, row)
    mock = install_mock(replies: row[:replies])
    outcome = invoke_amadeus(target, row)
    assert_equal row[:calls], mock.calls, row[:name]
    assert_equal row[:outcome], outcome, row[:name]
  end

  def verify_travel(target, row)
    mock = install_mock(route_map: row[:routeMap])
    outcome = invoke_amadeus(target, row)
    assert_equal Support.sort_calls(row[:calls]), Support.sort_calls(mock.calls), row[:name]
    assert_equal row[:outcome], outcome, row[:name]
  end

  def invoke_amadeus(target, row)
    res = target.public_send(METHODS.fetch(row[:op]), *row[:args])
    if row[:op] == 'priceOffer' && res.is_a?(Hash)
      assert_kind_of Time, res[:pricedAt]
      res = res.merge(pricedAt: '<DATE>')
    end
    { result: res }
  rescue StandardError => e
    Support.format_error(e)
  end

  def verify_shipping(provider, row, keys)
    mock = install_mock(replies: row[:replies])
    env = keys.to_h { |key| [key, row[:env][key.to_sym]] }
    outcome = Support.with_env(env) { invoke_shipping(provider, row) }
    assert_equal row[:calls], mock.calls, row[:name]
    assert_equal row[:outcome], outcome, row[:name]
  end

  def invoke_shipping(provider, row)
    { result: Support.normalize(provider.public_send(METHODS.fetch(row[:op]), *row[:args])) }
  rescue StandardError => e
    Support.format_shipping_error(e)
  end

  def install_mock(replies: nil, route_map: nil)
    mock = Support::MockHttp.new(replies:, route_map:)
    Molecule::HTTP.client = mock
    mock
  end
end
