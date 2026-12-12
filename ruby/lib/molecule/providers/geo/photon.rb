# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Geo
      # Photon emits GeoJSON coordinates in longitude-first order.
      class Photon < Base
        URL = 'https://photon.komoot.io'
        LABEL = 'Photon'

        def self.from_env
          new(baseUrl: ENV.fetch('PHOTON_BASE_URL', URL), language: ENV.fetch('PHOTON_LANG', nil))
        end

        def initialize(**)
          super
          @url = @url.sub(%r{/+\z}, '')
          @limit = @config.fetch(:limit, 10).clamp(1, 50)
        end

        def geocode(address)
          filter(features('api', q: address, limit: @limit), @config[:countryCodes])
        end

        def reverse_geocode(lat, lng)
          features('reverse', lat: decimal(lat), lon: decimal(lng), limit: 1)
        end

        def autocomplete(query, options = nil)
          options ||= {}
          params = { q: query, limit: [options.fetch(:limit, @limit), 50].min }
          params[:lang] = options[:language] if options[:language]
          params.merge!(proximity(options)) if options[:location]
          filter(features('api', **params), options[:countries] || @config[:countryCodes]).map { |geo| suggestion(geo) }
        end

        private

        def proximity(options)
          center = options[:location]
          params = { lat: decimal(center[:lat]), lon: decimal(center[:lng]) }
          params[:zoom] = Math.log2(40_075_016.0 / options[:radius]).round.clamp(1, 16) if options[:radius]&.positive?
          params
        end

        def filter(results, countries)
          wanted = Array(countries).map(&:upcase)
          wanted.empty? ? results : results.select { |geo| wanted.include?(geo.dig(:components, :countryCode)) }
        end

        def features(path, **params)
          query = { lang: @config[:language] }.compact.merge(params)
          data = get(path, query, 'Accept' => 'application/json')
          Array(data[:features]).filter_map { |feature| result(feature) }
        end

        def number(value)
          n = Float(value, exception: false)
          n if n&.finite?
        end

        def text(value)
          Array(value).find { |part| part.is_a?(String) && !part.empty? }
        end

        def result(feature)
          lng, lat = Array(feature.dig(:geometry, :coordinates)).map { |v| number(v) }
          return unless lng && lat

          props = feature[:properties] || {}
          fields = props.transform_values { |v| text(v) }
          { lat:, lng:, formattedAddress: address(fields), components: components(fields) }.merge(extra(props, fields))
        end

        def extra(props, fields)
          id = number(props[:osm_id])
          metadata = {}
          metadata[:placeId] = "photon:#{fields[:osm_type].downcase}#{decimal(id)}" if id && fields[:osm_type]
          add_bounds(metadata, props[:extent])
          metadata
        end

        def add_bounds(metadata, values)
          west, north, east, south = extent = Array(values).map { |v| number(v) }
          metadata[:bounds] = bounds(west, south, east, north) if extent.size == 4 && extent.all?
        end

        def address(fields)
          street = fields.values_at(:housenumber, :street).compact.join(' ')
          name = fields[:name] unless fields[:name] == street
          [name, street, *fields.values_at(:city, :state, :country)].compact.reject(&:empty?).join(', ')
        end

        def components(fields)
          fields.slice(:street, :city, :state, :country, :county).merge(
            streetNumber: fields[:housenumber], countryCode: fields[:countrycode]&.upcase,
            postalCode: fields[:postcode], neighborhood: fields[:district]
          ).compact
        end
      end
    end
  end
end
