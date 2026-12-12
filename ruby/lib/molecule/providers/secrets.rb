# frozen_string_literal: true

require_relative 'http'
require_relative 'environment'
require_relative '../http'
require_relative '../analytics'
require_relative '../i18n'
require_relative '../logger'

module Molecule
  module Providers
    # Doppler downloads the entire project at once. Invalidation applies to the whole map.
    class Doppler
      class Failure < StandardError; end
      class Denied < Failure; end

      URL = 'https://api.doppler.com/v3/configs/config/secrets'
      MISSING = 'Doppler token not configured. Set DOPPLER_TOKEN or pass token option.'

      # Accept a completed fetch only if no update or denial invalidated its generation.
      class Cache
        def initialize(ttl)
          @ttl = ttl
          @mutex = Mutex.new
          @generation = 0
        end

        def snapshot
          @mutex.synchronize do
            data = @data if @data && now < @expires
            [@generation, @denial, data]
          end
        end

        def complete(snapshot, data)
          @mutex.synchronize do
            check(snapshot)
            @blocked = false
            return invalidate unless data
            return unless snapshot.first == @generation

            @data = data
            @expires = now + @ttl
          end
        end

        def deny(error)
          @mutex.synchronize do
            @blocked = true
            @denial = error
            invalidate
          end
        end

        def guard(snapshot)
          @mutex.synchronize do
            check(snapshot)
            raise @denial if @blocked
          end
        end

        private

        def check(snapshot)
          raise @denial unless snapshot[1].equal?(@denial)
        end

        def invalidate
          @data = nil
          @generation += 1
        end

        def now = Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)
      end

      # All requests reject redirects and suppress upstream bodies on failure.
      module Requests
        private

        def authenticate(operation)
          return unless @token.to_s.empty?

          fail_request(operation, Molecule::I18n.t('secrets.doppler.error.tokenNotConfigured', default: MISSING))
        end

        def request(operation, url, body = nil)
          authenticate(operation)
          perform(url, body)
        rescue Molecule::HTTP::Error => e
          http_error(operation, e.response&.fetch(:status))
        rescue HTTP::ResponseError => e
          http_error(operation, e.status)
        rescue StandardError => e
          raise if e.is_a?(Failure)

          fail_request(operation, 'Doppler network request failed.')
        end

        def perform(url, body)
          headers = { 'Authorization' => "Bearer #{@token}", 'Content-Type' => 'application/json' }
          method = body ? 'POST' : 'GET'
          return @http.call(method.downcase.to_sym, url, headers:, json: body, timeout: 10).body if @http

          Molecule::HTTP.request(url, method:, body:, headers:, redirect: 'error', responseType: 'text',
                                      timeout: 10_000).fetch(:data)
        end

        def http_error(operation, status)
          fail_request(operation, 'Doppler network request failed.') unless status
          message = Molecule::I18n.t('secrets.doppler.error.apiError', { status: status.to_s, error: '' },
                                     default: 'Doppler API error: {{status}} {{error}}').strip
          fail_request(operation, message, denied: [401, 403].include?(status))
        end

        def fail_request(operation, message, denied: false)
          error = (denied ? Denied : Failure).new(message)
          @cache.deny(error) if denied
          Molecule::Analytics.track_bond_failure(bond: 'secrets-doppler', operation:, error:)
          raise error, cause: nil
        end
      end

      include Requests

      def initialize(http: nil, token: ENV.fetch('DOPPLER_TOKEN', nil), ttl: 60, **config)
        @http = http
        @token = token
        @scope = config.slice(:project, :config).compact
        @cache = Cache.new(config.fetch(:cacheTtl, config.fetch(:cache_ttl, ttl * 1000)))
        default = !/\A(false|0|no|off)\z/i.match?(ENV.fetch('DOPPLER_FALLBACK_TO_ENV', nil))
        @fallback = config.fetch(:fallbackToEnv, config.fetch(:fallback_to_env, default))
      end

      def name = 'doppler'
      def get(key) = read('get')[key]

      def get_many(keys)
        data = read('getMany')
        keys.to_h { |key| [key, data[key]] }
      end

      def set(key, value) = update('set', key, value)
      def delete(key) = update('delete', key, '')

      def available?
        fetch_map('isAvailable')
        true
      rescue Failure
        false
      end

      def sync_to_env(keys)
        data = fetch_map('syncToEnv')
        keys.each { |key| ENV[key] = data[key] if data.key?(key) }
        nil
      rescue Failure
        Molecule::Logger.warn('Failed to sync secrets from Doppler.')
        nil
      end

      private

      def read(operation)
        fetch_map(operation)
      rescue Denied
        raise
      rescue Failure
        raise unless @fallback

        Molecule::Logger.error("Doppler #{operation}() failed. Environment values may be stale.")
        ENV
      end

      def update(operation, key, value)
        snapshot = @cache.snapshot
        request(operation, URL, @scope.merge(secrets: { key => value }))
        @cache.complete(snapshot, nil)
        nil
      rescue Failure
        @cache.guard(snapshot)
        raise
      end

      def fetch_map(operation)
        snapshot = @cache.snapshot
        return snapshot.last if operation != 'isAvailable' && snapshot.last

        query = URI.encode_www_form({ format: 'json' }.merge(@scope.reject { |_, v| v.empty? }))
        data = decode(operation, request(operation, "#{URL}/download?#{query}"))
        @cache.complete(snapshot, data)
        data
      rescue Failure
        @cache.guard(snapshot)
        raise
      end

      def decode(operation, raw)
        data = JSON.parse(raw, freeze: true)
        return data if data.is_a?(Hash) && data.values.all?(String)

        fail_request(operation, 'Doppler returned an invalid secret map.')
      rescue JSON::ParserError
        fail_request(operation, 'Doppler returned an invalid secret map.')
      end
    end
  end
end
