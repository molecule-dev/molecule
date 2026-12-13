# frozen_string_literal: true

require_relative 'fx'

module Molecule
  module Providers
    module Markets
      # Keep the application identifier out of exception messages and causes.
      class OpenExchange < Fx
        URL = 'https://openexchangerates.org/api'
        LABEL = 'OpenExchange'

        def list_supported_currencies
          local('currencies') || remember('currencies', fetch_json('currencies.json', {}).keys.sort)
        end

        private

        def fetch_latest = snapshot('latest.json')

        def historical(date)
          cached(date) || store(date, snapshot("historical/#{date}.json"))
        end

        def snapshot(path)
          result = fetch_json(path, base: @options.fetch(:base, 'USD'))
          base = result.fetch('base')
          { base:, asOf: Time.at(result.fetch('timestamp')).utc.iso8601(3),
            rates: result.fetch('rates').merge(base => 1) }
        end

        def app_id
          value = @options.fetch(:app_id) { ENV.fetch('OPENEXCHANGE_APP_ID', nil) }
          return value unless value.to_s.empty?

          raise 'OpenExchangeRates provider is missing app_id (set OPENEXCHANGE_APP_ID or pass config.appId)'
        end

        def fetch_json(path, params)
          endpoint = "#{@url}/#{path}"
          raise ArgumentError, 'HTTPS required' unless URI(endpoint).is_a?(URI::HTTPS)

          url = "#{endpoint}?#{URI.encode_www_form(params.merge(app_id: app_id))}"
          JSON.parse(fetch_text(url, 'application/json'))
        rescue Molecule::HTTP::Error => e
          safe_url = params.empty? ? endpoint : "#{endpoint}?#{URI.encode_www_form(params)}"
          status = e.response ? " with status #{e.response[:status]}" : ''
          raise "OpenExchange request to #{safe_url} failed#{status}", cause: nil
        end
      end
    end
  end
end
