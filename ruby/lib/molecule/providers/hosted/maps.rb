# frozen_string_literal: true

require_relative 'service'
require_relative '../geo/base'

module Molecule
  module Providers
    module Hosted
      # Geocoding uses the broker, while distance is always calculated locally.
      class Maps < Service
        include Geo::Distance

        KIND = 'geocoding'
        SCOPE = 'maps'
        LIMIT = 'Addresses are limited to 300 characters.'

        def geocode(address)
          invalid('The address must be non-empty text.') unless address.is_a?(String) && !address.strip.empty?
          validate_size(address, 300, 'address')
          request('geocoding/geocode', address:)
        end

        def reverse_geocode(lat, lng)
          coordinate(lat, 'lat', 90)
          coordinate(lng, 'lng', 180)
          request('geocoding/reverse', lat:, lng:)
        end

        private

        def coordinate(value, key, max)
          return if value.is_a?(Numeric) && value.finite? && value.abs <= max

          invalid("\"#{key}\" must be a number between -#{max} and #{max}.")
        end

        def invalid(message)
          raise ServiceError.new(message, 400, 'hostedServices.error.invalidInput')
        end
      end
    end
  end
end
