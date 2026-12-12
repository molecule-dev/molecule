# frozen_string_literal: true

require_relative '../../http'

module Molecule
  module Providers
    module Geo
      # Spherical distance in kilometres or miles, independent of any transport.
      module Distance
        def distance(from, to, unit = nil)
          a = haversine(from, to)
          km = 12_742 * Math.atan2(Math.sqrt(a), Math.sqrt([1 - a, 0].max))
          unit.to_s == 'mi' ? km * 0.621371 : km
        end

        private

        def haversine(from, to)
          angle = radians(to[:lat] - from[:lat])
          longitude = radians(to[:lng] - from[:lng])
          scale = cosine(from) * cosine(to)
          half_sine_squared(angle) + (scale * half_sine_squared(longitude))
        end

        def half_sine_squared(angle) = Math.sin(angle / 2)**2
        def cosine(point) = Math.cos(radians(point[:lat]))
        def radians(angle) = angle * Math::PI / 180
      end

      # Shared JSON transport for map providers.
      class Base
        include Distance

        def initialize(**config)
          @config = config
          @url = config.fetch(:baseUrl, self.class::URL)
        end

        private

        def decimal(value) = value.to_s.delete_suffix('.0')

        def bounds(west, south, east, north)
          { northeast: { lat: north, lng: east }, southwest: { lat: south, lng: west } }
        end

        def get(path, params, headers = {})
          query = URI.encode_www_form(params.compact)
          response = Molecule::HTTP.get("#{@url}/#{path}?#{query}", headers:, timeout: @config.fetch(:timeout, 10_000),
                                                                    responseType: 'text')
          JSON.parse(response[:data], symbolize_names: true)
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          raise "#{self.class::LABEL} API request failed with status #{e.response[:status]}"
        end

        def suggestion_id(result)
          result[:placeId] || "photon:#{decimal(result[:lat])},#{decimal(result[:lng])}"
        end

        def suggestion(result, name = nil)
          parts = result[:components]
          address = result[:formattedAddress]
          secondary = [parts[:city], parts[:state] || parts[:stateCode], parts[:country]]
          { placeId: suggestion_id(result),
            mainText: name || parts[:street] || address.split(',', -1).first.to_s,
            secondaryText: secondary.compact.reject(&:empty?).join(', '), description: address,
            location: result.slice(:lat, :lng) }
        end
      end
    end
  end
end
