# frozen_string_literal: true

require 'uri'
require_relative '../bond'

module Molecule
  class Middleware
    # Rack adapter for the browser origin policy. Mount inside the API engine.
    class Cors
      SLOT = 'middleware:cors'
      FACTORY = 'middleware:cors:factory'
      HINT = 'Install a CORS bond (e.g., @molecule/api-middleware-cors-express).'
      CAPACITOR_ORIGINS = %w[capacitor://localhost https://localhost capacitor-electron://-].freeze
      LOOPBACK = %r{\Ahttps?://(?:localhost|127\.0\.0\.1)(?::\d+)?\z}

      def self.provider=(instance)
        Bond.bond(SLOT, instance)
      end

      def self.factory=(factory)
        Bond.bond(FACTORY, factory)
      end

      def self.provider? = Bond.bonded?(SLOT)
      def self.factory = Bond.get(FACTORY)

      def self.provider
        Bond.get(SLOT) || raise(Bond::ConfigurationError, "No CORS implementation has been bonded. #{HINT}")
      end

      def self.create(**)
        maker = factory || raise(Bond::ConfigurationError, "No CORS factory has been bonded. #{HINT}")
        maker.call(**)
      end

      def self.call(env, &) = provider.call(env, &)

      def self.defaults(env = ENV)
        origin = mobile_origins(env)
        origin << LOOPBACK if %w[development test].include?(env['NODE_ENV'])
        %w[APP_ORIGIN SITE_ORIGIN CORS_ORIGIN APP_URL].each do |key|
          origin.concat(origins(env[key]))
        end
        origin << "#{env['APP_URL_SCHEME']}://-" unless env['APP_URL_SCHEME'].to_s.empty?
        { origin: origin.uniq, credentials: true, exposedHeaders: 'authorization, set-authorization' }
      end

      def self.mobile_origins(env)
        list = [CAPACITOR_ORIGINS.first, CAPACITOR_ORIGINS.last]
        list << android(env) if %w[true 1].include?(env['CAPACITOR_ANDROID'])
        list
      end

      def self.android(env)
        host = env['CAPACITOR_ANDROID_HOSTNAME'].to_s.strip
        "https://#{/\A[a-z0-9.-]+\z/i.match?(host) ? host : 'localhost'}"
      end

      def self.origins(raw)
        raw.to_s.split(',').map(&:strip).reject(&:empty?).map do |value|
          uri = URI.parse(value)
          uri.is_a?(URI::HTTP) && uri.host ? "#{uri.scheme}://#{uri.authority.downcase}" : value
        rescue URI::InvalidURIError
          value
        end
      end

      def initialize(app)
        @app = app
        @fallback = Policy.new(**Cors.defaults)
      end

      def call(env)
        policy = Bond.get(SLOT) || @fallback
        status, headers, body = policy.call(env) { @app.call(env) }
        # Rack forbids Content-Length on a 204, even for an empty preflight.
        headers.delete('content-length') if status == 204 && headers['content-length'] == '0'
        [status, headers, body]
      end

      # Both server profiles implement the same header and preflight protocol.
      class Policy
        def initialize(profile: :hono, origin: '*', **options)
          if profile == :hono && options[:credentials] && ['*', true, nil].include?(origin)
            raise ArgumentError, 'Credentialed CORS requires an explicit origin allowlist.'
          end

          @allow = origin
          @options = options
        end

        def call(env)
          origin = env['HTTP_ORIGIN']
          return yield unless @allow
          return yield if @allow.respond_to?(:call) && !@allow.call(origin)

          headers = response_headers(origin)
          if env['REQUEST_METHOD'] == 'OPTIONS'
            preflight(headers, env['HTTP_ACCESS_CONTROL_REQUEST_HEADERS'])
            return finish(headers) unless @options[:preflightContinue]
          end
          merge(yield, headers)
        end

        private

        def merge(response, extra)
          status, headers, body = response
          vary = [headers['vary'], extra['vary']].compact.flat_map { |v| v.split(/,\s*/) }.uniq(&:downcase)
          headers = headers.merge(extra)
          headers['vary'] = vary.include?('*') ? '*' : vary.join(', ') unless vary.empty?
          [status, headers, body]
        end

        def finish(headers)
          headers['content-length'] = '0'
          [@options.fetch(:optionsSuccessStatus, 204), headers, []]
        end

        def response_headers(origin)
          headers = {}
          headers['vary'] = 'Origin' unless @allow == '*'
          headers['access-control-allow-origin'] = allowed_origin(origin)
          headers['access-control-allow-credentials'] = 'true' if @options[:credentials]
          headers['access-control-expose-headers'] = join(@options[:exposedHeaders])
          headers.compact
        end

        def allowed_origin(origin)
          return @allow if @allow.is_a?(String)
          return origin if @allow == true || @allow.respond_to?(:call)

          matching_origin(origin) if origin
        end

        def matching_origin(origin)
          origin if Array(@allow).any? { |rule| rule.is_a?(Regexp) ? rule.match?(origin) : rule == origin }
        end

        def join(value) = value.is_a?(Array) ? value.join(',') : value

        def preflight(headers, requested)
          headers['access-control-allow-methods'] = join(@options.fetch(:methods, 'GET,HEAD,PUT,PATCH,POST,DELETE'))
          allowed = join(@options[:allowedHeaders])
          headers['vary'] = [headers['vary'], 'Access-Control-Request-Headers'].compact.join(', ') unless allowed
          headers['access-control-allow-headers'] = allowed || requested if allowed || requested
          headers['access-control-max-age'] = @options[:maxAge].to_s if @options[:maxAge]
        end
      end
    end
  end
end
