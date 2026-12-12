# frozen_string_literal: true

require_relative 'http'

module Molecule
  module Providers
    # Read values at the point of use so injected credentials can be rotated.
    class Environment
      def get(key) = ENV.fetch(key, nil)
      def get_many(keys) = keys.to_h { |key| [key, get(key)] }
      def set(key, value) = ENV[key] = value
      def delete(key) = ENV.delete(key)
    end

    # Doppler service tokens select the project and config.
    class Doppler
      ENDPOINT = 'https://api.doppler.com/v3/configs/config/secrets/download?format=json'

      def initialize(http: HTTP.new, ttl: 300)
        @http = http
        @ttl = ttl
        @lock = Mutex.new
      end

      def get(key) = values[key]
      def get_many(keys) = keys.to_h { |key| [key, get(key)] }

      private

      def values
        @lock.synchronize do
          now = Process.clock_gettime(Process::CLOCK_MONOTONIC)
          return @values if @expires && @expires > now

          headers = { 'Authorization' => "Bearer #{ENV.fetch('DOPPLER_TOKEN')}" }
          response = @http.call(:get, ENDPOINT, headers:)
          @values = JSON.parse(response.body, freeze: true)
          @expires = now + @ttl
          @values
        end
      end
    end
  end
end
