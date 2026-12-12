# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Weather
      # OpenWeather One Call v3, normalized to WMO codes and km/h.
      class OpenWeather < Base
        URL = 'https://api.openweathermap.org/data/3.0'
        LABEL = 'OpenWeather'
        MISSING = 'OpenWeather API key is not configured. Set OPENWEATHER_API_KEY or pass `apiKey` to createProvider().'
        EXCLUDE = { current: 'minutely,hourly,daily', daily: 'current,minutely,hourly',
                    hourly: 'current,minutely,daily' }.freeze
        GROUPS = { 2 => 95, 3 => 53, 5 => 63, 6 => 73, 7 => 45 }.freeze
        CODES = {
          300 => 51, 310 => 51, 313 => 51, 302 => 55, 312 => 55, 314 => 55,
          500 => 61, 502 => 65, 503 => 65, 504 => 65, 511 => 66, 520 => 80, 521 => 81, 522 => 82, 531 => 82,
          600 => 71, 602 => 75, 611 => 67, 612 => 67, 613 => 67, 615 => 67, 616 => 67, 620 => 85, 621 => 86,
          622 => 86, 801 => 1, 802 => 2, 803 => 3, 804 => 3
        }.freeze

        def self.owm_code_to_wmo_code(code) = CODES.fetch(code) { GROUPS.fetch(code.div(100), 0) }

        def self.from_env
          new(baseUrl: ENV.fetch('OPENWEATHER_BASE_URL', URL))
        end

        private

        def fetch(location, period, _count)
          key = @config[:apiKey]
          key = ENV.fetch('OPENWEATHER_API_KEY', nil) if key.to_s.empty?
          raise MISSING if key.to_s.empty?

          forecast(location, period, key)
        end

        def forecast(location, period, key)
          request('onecall', lat: decimal(location[:lat]), lon: decimal(location[:lon]), appid: key,
                             units: 'metric', exclude: EXCLUDE.fetch(period))
        rescue StandardError => e
          raise e.message.gsub(key, '[REDACTED]'), cause: nil
        end

        def rows(series, limit) = Array(series).first([limit, 0].max)

        def common(row)
          code = self.class.owm_code_to_wmo_code(row.dig(:weather, 0, :id) || 800)
          gust = row[:wind_gust] && (row[:wind_gust] * 3.6)
          { humidity: row[:humidity], wind: wind(row[:wind_speed] * 3.6, row[:wind_deg], gust),
            code:, summary: self.class.summarize_wmo_code(code) }
        end

        def observation(row)
          rain = row.dig(:rain, :'1h') || 0
          snow = row.dig(:snow, :'1h') || 0
          common(row).merge(time: Time.at(row[:dt]).utc, temperatureC: row[:temp], feelsLikeC: row[:feels_like],
                            precipitationMm: rain + snow)
        end

        def daily(row)
          min, max = row[:feels_like].values_at(:morn, :day, :eve, :night).minmax
          common(row).merge(date: Time.at(row[:dt]).utc, temperatureMinC: row.dig(:temp, :min),
                            temperatureMaxC: row.dig(:temp, :max), feelsLikeMinC: min, feelsLikeMaxC: max,
                            precipitationMm: (row[:rain] || 0) + (row[:snow] || 0))
        end
      end
    end
  end
end
