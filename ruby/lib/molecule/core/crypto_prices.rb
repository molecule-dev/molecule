# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-crypto-prices.
  module CryptoPrices
    extend Core

    bond_type 'crypto-prices',
              error: "Crypto-prices provider not configured. Bond one first using bond('crypto-prices', provider)."

    def self.list_coins(options = nil)
      provider.list_coins(options)
    end

    def self.get_price(id, vs_currency = nil)
      provider.get_price(id, vs_currency)
    end

    def self.get_historical(id, days, vs_currency = nil)
      provider.get_historical(id, days, vs_currency)
    end

    def self.list_supported_symbols
      provider.list_supported_symbols
    end

    def self.get_market_stats(id, vs_currency = nil)
      provider.get_market_stats(id, vs_currency)
    end
  end
end
