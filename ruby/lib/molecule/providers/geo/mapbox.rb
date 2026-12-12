# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Geo
      # Mapbox Geocoding v6 and Search Box suggestions.
      class Mapbox < Base
        URL = 'https://api.mapbox.com'
        LABEL = 'Mapbox'

        def self.from_env
          new(accessToken: ENV.fetch('MAPBOX_ACCESS_TOKEN'))
        end

        def geocode(address)
          lookup('forward', { q: address }.merge(common).merge(country: @config[:country]))
        end

        def reverse_geocode(lat, lng)
          lookup('reverse', { longitude: decimal(lng), latitude: decimal(lat) }.merge(common))
        end

        def autocomplete(query, options = nil)
          params = { q: query }.merge(common).merge(preferences(options || {}))
          response = get('search/searchbox/v1/suggest', params)
          Array(response[:suggestions]).map do |item|
            { placeId: item[:mapbox_id], mainText: item[:name],
              secondaryText: item[:place_formatted] || item[:full_address] || '',
              description: item[:full_address] || item[:place_formatted] || item[:name] }
          end
        end

        private

        def common = { access_token: @config[:accessToken], language: @config[:language] }

        def proximity(location)
          location&.values_at(:lng, :lat)&.map { |v| decimal(v) }&.join(',')
        end

        def preferences(options)
          countries = Array(options[:countries])
          proximity = proximity(options[:location])
          { language: options[:language] || @config[:language],
            country: countries.empty? ? @config[:country] : countries.join(','), proximity:,
            limit: options[:limit] && [options[:limit], 10].min, session_token: options[:sessionToken] }
        end

        def formatted(props) = props.values_at(:full_address, :place_formatted, :name).compact.first

        def lookup(path, params)
          data = get("search/geocode/v6/#{path}", params)
          Array(data[:features]).map do |item|
            lng, lat = item.dig(:geometry, :coordinates)
            props = item[:properties]
            address = formatted(props)
            { lat:, lng:, formattedAddress: address, components: components(props[:context] || {}),
              placeId: props[:mapbox_id], bounds: item[:bbox] && bounds(*item[:bbox]) }.compact
          end
        end

        def components(context)
          { streetNumber: context.dig(:address, :address_number) || context.dig(:address, :street_number),
            street: context.dig(:street, :name) || context.dig(:address, :name),
            city: context.dig(:place, :name), state: context.dig(:region, :name),
            stateCode: context.dig(:region, :region_code), country: context.dig(:country, :name),
            countryCode: context.dig(:country, :country_code)&.upcase, postalCode: context.dig(:postcode, :name),
            county: context.dig(:district, :name), neighborhood: context.dig(:neighborhood, :name) }.compact
        end
      end
    end
  end
end
