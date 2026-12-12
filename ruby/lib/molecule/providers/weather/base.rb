# frozen_string_literal: true

require 'time'
require_relative '../../http'

module Molecule
  module Providers
    module Weather
      # Normalized WMO code descriptions and time-series operations.
      class Base
        WMO = {
          0 => 'Clear sky', 1 => 'Mainly clear', 2 => 'Partly cloudy', 3 => 'Overcast', 45 => 'Fog', 48 => 'Fog',
          51 => 'Light drizzle', 53 => 'Moderate drizzle', 55 => 'Dense drizzle', 56 => 'Freezing drizzle',
          57 => 'Freezing drizzle', 61 => 'Light rain', 63 => 'Moderate rain', 65 => 'Heavy rain',
          66 => 'Freezing rain', 67 => 'Freezing rain', 71 => 'Light snow', 73 => 'Moderate snow', 75 => 'Heavy snow',
          77 => 'Snow grains', 80 => 'Light rain showers', 81 => 'Moderate rain showers', 82 => 'Violent rain showers',
          85 => 'Light snow showers', 86 => 'Heavy snow showers', 95 => 'Thunderstorm',
          96 => 'Thunderstorm with hail', 99 => 'Thunderstorm with hail'
        }.freeze

        def self.summarize_wmo_code(code) = WMO.fetch(code, 'Unknown')

        def initialize(**config)
          @url = config.fetch(:baseUrl, self.class::URL)
          @config = config
        end

        def get_current(location)
          data = fetch(location, :current, 1)
          return observation(data[:current]) if data[:current]
          unless data[:hourly] && data[:hourly] != []
            raise "#{self.class::LABEL} response did not include a current weather block"
          end

          first = rows(data[:hourly], 1).first
          raise "#{self.class::LABEL} response contained neither a current nor an hourly block" unless first

          observation(first)
        end

        def get_forecast(location, days = nil)
          days ||= 7
          rows(fetch(location, :daily, days)[:daily], days).map { |entry| daily(entry) }
        end

        def get_hourly(location, hours = nil)
          hours ||= 24
          rows(fetch(location, :hourly, hours)[:hourly], hours).map { |entry| observation(entry) }
        end

        private

        def decimal(num) = num.to_s.delete_suffix('.0')

        def wind(speed, direction, gust)
          info = { speedKmh: speed, directionDeg: direction }
          info[:gustKmh] = gust unless gust.nil?
          info
        end

        def request(path, params)
          url = "#{@url}/#{path}?#{URI.encode_www_form(params)}"
          result = Molecule::HTTP.get(url, headers: { 'Accept' => 'application/json' },
                                           timeout: @config.fetch(:timeout, 10_000), responseType: 'text')
          JSON.parse(result.fetch(:data), symbolize_names: true)
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          raise "#{self.class::LABEL} API request failed with status #{e.response[:status]}", cause: nil
        end
      end
    end
  end
end
