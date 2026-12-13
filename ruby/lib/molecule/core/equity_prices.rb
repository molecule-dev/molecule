# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-equity-prices.
  module EquityPrices
    extend Core

    bond_type 'equity-prices', error: 'Equity-prices provider not configured. Call setProvider() first.'

    def self.get_quote(symbol)
      provider.get_quote(symbol)
    end

    def self.get_historical(symbol, range)
      provider.get_historical(symbol, range)
    end

    def self.get_fundamentals(symbol)
      provider.get_fundamentals(symbol)
    end

    def self.search_symbol(query)
      provider.search_symbol(query)
    end

    def self.list_supported_exchanges
      provider.list_supported_exchanges
    end
  end
end
