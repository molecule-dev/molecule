# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Geo
      # Google Maps Geocoding, Places and Time Zone APIs.
      class Google < Base
        URL = 'https://maps.googleapis.com'
        LABEL = 'Google Maps'
        FIELDS = { streetNumber: 'street_number', street: 'route', city: 'locality',
                   state: 'administrative_area_level_1', country: 'country', postalCode: 'postal_code',
                   county: 'administrative_area_level_2', neighborhood: 'neighborhood' }.freeze

        def self.from_env
          new(apiKey: ENV.fetch('GOOGLE_MAPS_API_KEY'))
        end

        def initialize(**)
          super
          @url = URI(@url).origin
        end

        def geocode(address) = lookup(address:)
        def reverse_geocode(lat, lng) = lookup(latlng: pair(lat, lng))

        def get_timezone(lat, lng)
          data = call_api('timezone', 'Timezone', location: pair(lat, lng), timestamp: Time.now.to_i)
          data.slice(:timeZoneId, :timeZoneName, :rawOffset, :dstOffset)
        end

        def autocomplete(query, options = nil)
          options ||= {}
          params = { input: query }.merge(preferences(options))
          predictions = Array(call_api('place/autocomplete', 'Places Autocomplete', **params)[:predictions])
          predictions = predictions[0...options[:limit]] if options[:limit] && !options[:limit].zero?
          predictions.map { |item| prediction(item) }
        end

        private

        def prediction(item)
          { placeId: item[:place_id], mainText: item.dig(:structured_formatting, :main_text),
            secondaryText: item.dig(:structured_formatting, :secondary_text), description: item[:description] }.compact
        end

        def pair(lat, lng) = "#{decimal(lat)},#{decimal(lng)}"

        def preferences(options)
          center = options[:location]
          { location: center && pair(center[:lat], center[:lng]), radius: options[:radius],
            components: Array(options[:countries]).map { |code| "country:#{code}" }.join('|'),
            language: options[:language], sessiontoken: options[:sessionToken] }.compact
        end

        def call_api(path, name, **options)
          common = { key: @config[:apiKey], language: @config[:language], region: @config[:region] }.compact
          data = get("maps/api/#{path}/json", common.merge(options).reject { |_, v| v == '' })
          return data if data[:status] == 'OK' || (data[:status] == 'ZERO_RESULTS' && path != 'timezone')

          raise "Google #{name} API error: #{data.fetch(:status,
                                                        'undefined')} — #{data[:error_message] || 'Unknown error'}"
        end

        def lookup(**params)
          Array(call_api('geocode', 'Geocoding', **params)[:results]).map do |item|
            geometry = item[:geometry]
            geometry[:location].slice(:lat, :lng).merge(
              formattedAddress: item[:formatted_address], components: components(item[:address_components]),
              placeId: item[:place_id], bounds: geometry[:bounds] || geometry[:viewport]
            ).compact
          end
        end

        def components(parts)
          by_type = {}
          parts.each { |part| part[:types].each { |type| by_type[type] ||= part } }
          by_type['locality'] ||= by_type['sublocality_level_1']
          FIELDS.transform_values { |type| by_type.dig(type, :long_name) }.merge(
            stateCode: by_type.dig(FIELDS[:state], :short_name), countryCode: by_type.dig('country', :short_name)
          ).compact
        end
      end
    end
  end
end
