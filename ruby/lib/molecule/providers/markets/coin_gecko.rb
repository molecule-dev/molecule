# frozen_string_literal: true

require_relative 'crypto'

module Molecule
  module Providers
    module Markets
      # CoinGecko public and professional price feeds.
      class CoinGecko < Crypto
        LABEL = 'CoinGecko'
        ENV_KEY = 'COINGECKO'
        HEADER = 'x-cg-pro-api-key'

        def get_price(id, currency = nil)
          currency ||= 'usd'
          data = get('simple/price', ids: id, vs_currencies: currency, include_24hr_change: true,
                                     include_last_updated_at: true)[id]
          raise "CoinGecko returned no price data for coin '#{id}'" unless data

          price = numeric(data[currency])
          raise "CoinGecko returned no '#{currency}' price for coin '#{id}'" unless price

          { id:, vsCurrency: currency, price:, change24h: numeric(data["#{currency}_24h_change"]),
            asOf: timestamp(numeric(data['last_updated_at'])) }
        end

        def get_historical(id, days, currency = nil)
          path = "coins/#{URI.encode_uri_component(id)}/market_chart"
          get(path, vs_currency: currency || 'usd', days:).fetch('prices').map do |ms, price|
            { ts: timestamp(Rational(ms, 1000)), price: }
          end
        end

        def list_supported_symbols = get('coins/list').map { |row| row.fetch('id') }

        def get_market_stats(id, currency = nil)
          currency ||= 'usd'
          data = get("coins/#{URI.encode_uri_component(id)}", localization: false, tickers: false, market_data: true,
                                                              community_data: false, developer_data: false,
                                                              sparkline: false)
          market = data['market_data'] || {}
          price = numeric(market.dig('current_price', currency))
          raise "CoinGecko returned no '#{currency}' price in market_data for coin '#{id}'" unless price

          { id:, vsCurrency: currency, price:, asOf: timestamp(market['last_updated'] || data['last_updated']),
            **stats(market, currency) }
        end

        private

        def stats(data, currency)
          { marketCap: numeric(data.dig('market_cap', currency)),
            volume24h: numeric(data.dig('total_volume', currency)),
            circulatingSupply: numeric(data['circulating_supply']), totalSupply: numeric(data['total_supply']),
            change24h: numeric(data['price_change_percentage_24h']) }
        end

        def default_url
          @api_key ? 'https://pro-api.coingecko.com/api/v3' : 'https://api.coingecko.com/api/v3'
        end

        def listings(currency, limit, page, direction)
          get('coins/markets', vs_currency: currency, order: "market_cap_#{direction}", per_page: limit,
                               page:, sparkline: false, price_change_percentage: '24h')
        end

        def market_row(row, currency)
          { id: row['id'], symbol: row['symbol'], name: row['name'], vsCurrency: currency, price: row['current_price'],
            rank: row['market_cap_rank'], change24h: row['price_change_percentage_24h'],
            asOf: timestamp(row['last_updated']) }
        end
      end
    end
  end
end
