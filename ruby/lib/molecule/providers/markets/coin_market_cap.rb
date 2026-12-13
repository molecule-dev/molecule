# frozen_string_literal: true

require_relative 'crypto'

module Molecule
  module Providers
    module Markets
      # CoinMarketCap accepts both currency symbols and numeric asset IDs.
      class CoinMarketCap < Crypto
        LABEL = 'CoinMarketCap'
        ENV_KEY = 'COINMARKETCAP'
        HEADER = 'X-CMC_PRO_API_KEY'
        PAGE_SIZE = 5000

        def get_price(id, currency = nil) = quote(id, currency || 'usd', false)
        def get_market_stats(id, currency = nil) = quote(id, currency || 'usd', true)

        def get_historical(id, days, currency = nil)
          currency ||= 'usd'
          row = lookup('historical', id, currency, dates(days))
          return [] unless row

          row.fetch('quotes').filter_map do |sample|
            price = numeric(pick(sample, currency)['price'])
            { ts: timestamp(sample['timestamp']), price: } if price
          end
        end

        def list_supported_symbols
          ids = []
          1.step do |page|
            rows = listings('usd', PAGE_SIZE, page, 'desc')
            ids.concat(rows.map { |row| row.fetch('id').to_s })
            break if rows.size < PAGE_SIZE
          end
          ids
        end

        private

        def default_url = 'https://pro-api.coinmarketcap.com/v1'

        def listings(currency, limit, page, direction)
          get('cryptocurrency/listings/latest', start: ((page - 1) * limit) + 1, limit:, convert: currency.upcase,
                                                sort: 'market_cap', sort_dir: direction).fetch('data')
        end

        def dates(days)
          now = @clock.call.getutc
          days = 1 unless days.is_a?(Numeric) && days.finite? && days.positive?
          { time_start: (now - (days * 86_400)).iso8601(3), time_end: now.iso8601(3) }
        end

        def lookup(path, id, currency, params = {})
          key = /\A\d+\z/.match?(id.strip) ? :id : :symbol
          rows = get("cryptocurrency/quotes/#{path}", key => id, **params, convert: currency.upcase).fetch('data')
          row = rows[id] || rows[id.upcase]
          row.is_a?(Array) ? row.first : row
        end

        def pick(row, currency)
          prices = row['quote'] || {}
          prices[currency.upcase] || prices[currency] || {}
        end

        def market_row(row, currency)
          fields = common(row, currency, pick(row, currency))
          { **fields, price: fields[:price] || 0, id: row['id'].to_s, symbol: row['symbol'], name: row['name'],
                      rank: numeric(row['cmc_rank']) }
        end

        def common(row, currency, value)
          { vsCurrency: currency, price: numeric(value['price']), change24h: numeric(value['percent_change_24h']),
            asOf: timestamp(value['last_updated'] || row['last_updated']) }
        end

        def quote(id, currency, market)
          row = lookup('latest', id, currency)
          raise "CoinMarketCap returned no #{market ? 'market' : 'price'} data for coin '#{id}'" unless row

          value = pick(row, currency)
          fields = common(row, currency, value).merge(id:)
          unless fields[:price]
            raise "CoinMarketCap returned no '#{currency}' price#{' in market_data' if market} for coin '#{id}'"
          end

          market ? fields.merge(stats(row, value)) : fields
        end

        def stats(row, value)
          { marketCap: numeric(value['market_cap']), volume24h: numeric(value['volume_24h']),
            circulatingSupply: numeric(row['circulating_supply']), totalSupply: numeric(row['total_supply']) }
        end
      end
    end
  end
end
