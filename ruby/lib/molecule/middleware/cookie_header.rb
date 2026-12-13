# frozen_string_literal: true

require_relative 'cookies'

module Molecule
  class Middleware
    module Cookies
      # Keep the expiration timestamp and relative lifetime consistent.
      class Header
        NAME = /\A[!#$%&'*+.^_\x60|~\w-]+\z/
        SAFE = /[^A-Za-z0-9_.!~*'()-]/

        def initialize(parser, now: -> { Time.now })
          @parser = parser
          @now = now
        end

        def serialize(name, value, **options)
          raise ArgumentError, 'Invalid cookie name' unless NAME.match?(name)

          value = @parser.sign(value) if options[:signed]
          encoded = options[:encode] ? options[:encode].call(value) : URI::DEFAULT_PARSER.escape(value, SAFE)
          raise ArgumentError, 'Invalid cookie value' if encoded.match?(/[;,\s\\"]|[^\x21-\x7e]/)

          (["#{name}=#{encoded}"] + attributes(options)).join('; ')
        end

        private

        def attributes(options)
          age = options[:maxAge]
          expiry = age ? @now.call + (age / 1000.0) : options[:expires]
          attributes = []
          attributes << "Max-Age=#{(age / 1000.0).floor}" if age
          attributes.concat(scope(options))
          attributes << "Expires=#{expiry.getutc.httpdate}" if expiry
          attributes + flags(options)
        end

        def scope(options)
          attributes = []
          attributes << attribute('Domain', options[:domain]) if options[:domain]
          path = options.fetch(:path, '/')
          attributes << attribute('Path', path) if path
          attributes
        end

        def attribute(name, value)
          raise ArgumentError, 'Invalid cookie attribute' if value.to_s.match?(/[^\x20-\x7e]|;/)

          "#{name}=#{value}"
        end

        def flags(options)
          flags = []
          flags << 'HttpOnly' if options[:httpOnly]
          flags << 'Secure' if options[:secure]
          flags << 'Partitioned' if options[:partitioned]
          flags << attribute('Priority', options[:priority].to_s.capitalize) if options[:priority]
          flags << same_site(options[:sameSite]) if options[:sameSite]
          flags
        end

        def same_site(site)
          attribute('SameSite', site == true ? 'Strict' : site.to_s.capitalize)
        end
      end
    end
  end
end
