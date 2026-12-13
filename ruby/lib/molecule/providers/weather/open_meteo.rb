# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Weather
      # The Open-Meteo endpoint returns parallel arrays in local time.
      class OpenMeteo < Base
        URL = 'https://api.open-meteo.com/v1'
        LABEL = 'Open-Meteo'
        POINT = %i[temperature_2m apparent_temperature relative_humidity_2m precipitation wind_speed_10m
                   wind_direction_10m wind_gusts_10m weather_code].freeze
        DAILY = %i[temperature_2m_min temperature_2m_max apparent_temperature_min apparent_temperature_max
                   relative_humidity_2m_mean precipitation_sum wind_speed_10m_max wind_direction_10m_dominant
                   wind_gusts_10m_max weather_code].freeze

        def self.from_env
          new(baseUrl: ENV.fetch('OPEN_METEO_BASE_URL', URL), apiKey: ENV.fetch('OPEN_METEO_API_KEY', nil))
        end

        private

        def base_params(location)
          params = { latitude: decimal(location[:lat]), longitude: decimal(location[:lon]),
                     timezone: location[:timezone] || @config[:defaultTimezone] || 'auto' }
          params[:apikey] = @config[:apiKey] unless @config[:apiKey].to_s.empty?
          params
        end

        def fetch(location, period, count)
          params = base_params(location)
          params[period] = (period == :daily ? DAILY : POINT).join(',')
          params[:forecast_days] = count if period == :daily
          params[:forecast_days] = [(count / 24.0).ceil, 1].max if period == :hourly
          request('forecast', params)
        end

        def rows(series, limit)
          return [] unless series

          [series[:time].length, limit].min.times.map do |index|
            series.transform_values { |column| column[index] }
          end
        end

        def observation(row)
          temp, feels, humidity, rain, speed, direction, gust, code = row.values_at(*POINT)
          { time: Time.parse(row[:time]), temperatureC: temp, feelsLikeC: feels,
            humidity:, precipitationMm: rain, wind: wind(speed, direction, gust), code:,
            summary: self.class.summarize_wmo_code(code) }
        end

        def daily(row)
          low, high, min, max, humidity, rain, speed, direction, gust, code = row.values_at(*DAILY)
          { date: Time.iso8601("#{row[:time]}T00:00:00Z"), temperatureMinC: low, temperatureMaxC: high,
            feelsLikeMinC: min, feelsLikeMaxC: max, humidity:, precipitationMm: rain,
            wind: wind(speed, direction, gust), code:, summary: self.class.summarize_wmo_code(code) }
        end
      end
    end
  end
end
