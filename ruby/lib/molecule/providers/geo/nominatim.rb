# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Geo
      # OpenStreetMap search with language, country and proximity preferences.
      class Nominatim < Base
        URL = 'https://nominatim.openstreetmap.org'
        LABEL = 'Nominatim'

        def self.from_env
          new(**{ baseUrl: ENV.fetch('NOMINATIM_BASE_URL', URL), email: ENV.fetch('NOMINATIM_EMAIL', nil),
                  userAgent: ENV.fetch('NOMINATIM_USER_AGENT', 'molecule-app') }.compact)
        end

        def geocode(address)
          search(address, @config.fetch(:limit, 10), {}).map { |item| result(item) }
        end

        def reverse_geocode(lat, lng)
          data = get('reverse', common.merge(lat: decimal(lat), lon: decimal(lng)), headers)
          data.key?(:error) ? [] : [result(data)]
        end

        def autocomplete(query, options = nil)
          options ||= {}
          limit = options.fetch(:limit, [@config.fetch(:limit, 10), 10].min)
          search(query, limit, options).map { |item| suggestion(result(item), item[:name]) }
        end

        private

        def headers = { 'User-Agent' => @config[:userAgent], 'Accept' => 'application/json' }

        def common
          { format: 'jsonv2', addressdetails: 1, 'accept-language': @config[:language], email: @config[:email] }
        end

        def country_codes(options)
          countries = Array(options[:countries])
          countries.empty? ? Array(@config[:countryCodes]) : countries
        end

        def search(query, limit, options)
          params = common.compact.merge(q: query, limit:)
          params[:'accept-language'] = options[:language] if options[:language]
          countries = country_codes(options)
          params[:countrycodes] = countries.join(',').downcase unless countries.empty?
          apply_viewbox(params, options) if options[:location]
          get('search', params, headers)
        end

        def apply_viewbox(params, options)
          params[:viewbox] = viewbox(options[:location], options.fetch(:radius, 50_000))
          params[:bounded] = 0
        end

        def viewbox(center, radius)
          lat, lng = center.values_at(:lat, :lng)
          y = radius / 111_320.0
          x = radius / (111_320 * Math.cos(radians(lat)))
          [lng - x, lat - y, lng + x, lat + y].map { |v| decimal(v) }.join(',')
        end

        def result(item)
          geo = { lat: item[:lat].to_f, lng: item[:lon].to_f, formattedAddress: item[:display_name],
                  components: components(item[:address] || {}), placeId: item[:place_id].to_s }
          if item[:boundingbox]
            south, north, west, east = item[:boundingbox].map(&:to_f)
            geo[:bounds] = bounds(west, south, east, north)
          end
          geo
        end

        def components(address)
          address.slice(:state, :country, :county).merge(
            streetNumber: address[:house_number], street: address[:road],
            city: address.values_at(:city, :town, :village, :municipality).compact.first,
            stateCode: address[:'ISO3166-2-lvl4']&.split('-')&.at(1),
            countryCode: address[:country_code]&.upcase, postalCode: address[:postcode],
            neighborhood: address[:neighbourhood] || address[:suburb]
          ).compact
        end
      end
    end
  end
end
