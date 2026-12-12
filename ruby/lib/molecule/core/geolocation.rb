# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-geolocation.
  module Geolocation
    extend Core

    bond_type 'geolocation',
              error: "Geolocation provider not configured. Bond one first using bond('geolocation', provider)."

    def self.geocode(address)
      provider.geocode(address)
    end

    def self.reverse_geocode(lat, lng)
      provider.reverse_geocode(lat, lng)
    end

    def self.distance(from, to, unit = nil)
      provider.distance(from, to, unit)
    end

    def self.autocomplete(query, options = nil)
      unless provider.respond_to?(:autocomplete)
        raise Bond::ConfigurationError, 'The bonded geolocation provider does not support autocomplete.'
      end

      provider.autocomplete(query, options)
    end

    def self.get_timezone(lat, lng)
      unless provider.respond_to?(:get_timezone)
        raise Bond::ConfigurationError, 'The bonded geolocation provider does not support timezone lookups.'
      end

      provider.get_timezone(lat, lng)
    end
  end
end
