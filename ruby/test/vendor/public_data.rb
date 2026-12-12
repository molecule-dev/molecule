# frozen_string_literal: true

# Run explicitly in a credentialed environment. Only public data is queried.
require 'minitest/autorun'
require_relative '../../lib/molecule/providers'

class PublicDataTest < Minitest::Test
  Providers = Molecule::Providers

  def setup
    Molecule::HTTP.client = Molecule::HTTP::Client.new(use_env_proxy: true)
  end

  def teardown
    Molecule::Bond.reset
  end

  def test_brave
    check('BRAVE_SEARCH_API_KEY') do
      results = Providers::Brave.new.search('Ruby language documentation', count: 2)
      refute_empty results.fetch(:results)
      assert(results[:results].all? { |row| row.fetch(:url).start_with?('http') })
    end
  end

  def test_mapbox
    check('MAPBOX_ACCESS_TOKEN') { city(Providers::Geo::Mapbox.from_env) }
  end

  def test_google
    check('GOOGLE_MAPS_API_KEY') { city(Providers::Geo::Google.from_env) }
  end

  def test_open_weather
    check('OPENWEATHER_API_KEY') { conditions(Providers::Weather::OpenWeather.from_env) }
  end

  def test_open_meteo
    check { conditions(Providers::Weather::OpenMeteo.new) }
  end

  def test_ecb
    check { rates(Providers::Markets::Ecb.new) }
  end

  def test_open_exchange
    check('OPENEXCHANGE_APP_ID') { rates(Providers::Markets::OpenExchange.new) }
  end

  def test_coin_gecko
    check { quote(Providers::Markets::CoinGecko.from_env, 'bitcoin') }
  end

  def test_coin_market_cap
    check('COINMARKETCAP_API_KEY') { quote(Providers::Markets::CoinMarketCap.from_env, '1') }
  end

  def test_alpha_vantage
    check('ALPHA_VANTAGE_API_KEY') { equity(Providers::Markets::AlphaVantage.new) }
  end

  def test_polygon_exchanges
    check('POLYGON_API_KEY') do
      names = Providers::Markets::Polygon.new.list_supported_exchanges
      refute_empty names
      assert_equal names.uniq.sort, names
    end
  end

  def test_polygon
    check('POLYGON_API_KEY') { equity(Providers::Markets::Polygon.new) }
  end

  private

  def equity(adapter)
    result = adapter.get_quote('IBM')
    assert_equal 'USD', result[:currency]
    assert_operator result[:price], :>, 0
    assert_instance_of Time, Time.iso8601(result[:ts])
  end

  def quote(adapter, id)
    result = adapter.get_price(id)
    assert_equal 'usd', result[:vsCurrency]
    assert_operator result[:price], :>, 0
    assert_instance_of Time, Time.iso8601(result[:asOf])
  end

  def rates(adapter)
    daily = adapter.get_daily_rates
    assert_equal 1, daily[:rates].fetch(daily[:pivot])
    assert_operator adapter.get_rate('EUR', 'USD'), :>, 0
    assert_in_delta 1, adapter.get_rate('EUR', 'USD') * adapter.get_rate('USD', 'EUR'), 1e-10
  end

  def city(provider)
    result = provider.geocode('Paris, France').fetch(0)
    assert_in_delta 48.8566, result.fetch(:lat), 0.3
    assert_in_delta 2.3522, result.fetch(:lng), 0.3
    assert_equal 'FR', result.dig(:components, :countryCode)
  end

  def conditions(provider)
    result = provider.get_current(lat: 48.8566, lon: 2.3522, timezone: 'UTC')
    assert_instance_of Time, result.fetch(:time)
    assert_kind_of Numeric, result.fetch(:temperatureC)
    assert_kind_of Numeric, result.dig(:wind, :speedKmh)
  end

  def check(key = nil)
    skip 'No credential configured' if key && ENV[key].to_s.empty?
    yield
  rescue StandardError => e
    code = e.message[/status (\d{3})/, 1] || e.message[/API error: ([A-Z_]+)/, 1]
    flunk "Vendor request failed (#{[e.class, code].compact.join(' ')})"
  end
end
