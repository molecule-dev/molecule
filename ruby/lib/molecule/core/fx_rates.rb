# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-fx-rates.
  module FxRates
    extend Core

    bond_type 'fx-rates', error: 'FX-rates provider not configured. Call setProvider() first.'

    def self.get_rate(from, to, options = nil)
      provider.get_rate(from, to, options)
    end

    def self.get_daily_rates(options = nil)
      provider.get_daily_rates(options)
    end

    def self.convert(amount_minor, from, to, options = nil)
      provider.convert(amount_minor, from, to, options)
    end

    def self.list_supported_currencies
      provider.list_supported_currencies
    end
  end
end
