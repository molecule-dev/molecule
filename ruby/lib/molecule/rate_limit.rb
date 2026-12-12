# frozen_string_literal: true

require 'json'
require_relative 'core'
require_relative 'quota_headers'
require_relative 'i18n'
require_relative 'logger'

module Molecule
  # The shared facade and Rack adapter resolve the active provider for every request.
  module RateLimit
    extend Core

    MISSING = "Rate-limit provider not configured. Bond one first using bond('rate-limit', provider)."
    bond_type 'rate-limit', error: MISSING

    def self.provider
      super
    rescue Bond::ConfigurationError
      raise Bond::ConfigurationError, I18n.t('rateLimit.error.noProvider', default: MISSING)
    end

    def self.check(key) = provider.check(key)

    def self.consume(key, cost = 1, options = nil)
      options ? provider.consume(key, cost, options) : provider.consume(key, cost)
    end

    def self.refund(key, cost = 1) = provider.refund(key, cost)
    def self.remaining(key) = provider.remaining(key)
    def self.reset(key) = provider.reset(key)
    def self.configure(options) = provider.configure(options)

    # Rack 3 requires lowercase header names.
    class Middleware
      def initialize(app, **options)
        @app = app
        @options = options
        @limits = options.slice(:max, :windowMs)
      end

      def call(env)
        provider = RateLimit.provider
        key = "#{@options[:keyPrefix]}#{env['REMOTE_ADDR'] || 'unknown'}"
        quota = @options.empty? ? provider.consume(key) : provider.consume(key, 1, @limits)
        headers = QuotaHeaders.for(quota)
        return rejected(headers) unless quota[:allowed]

        status, response, body = @app.call(env)
        refund(provider, key) if @options[status >= 400 ? :skipFailedRequests : :skipSuccessfulRequests]
        [status, response.merge(headers), body]
      end

      private

      def rejected(headers)
        error = I18n.t('rateLimit.error.tooManyRequests', default: 'Too many requests. Please try again later.')
        response = headers.merge('content-type' => 'application/json')
        [429, response, [JSON.generate(error:)]]
      end

      def refund(provider, key)
        provider.refund(key)
      rescue StandardError
        Logger.warn('[api-rate-limit] failed to refund a skipped request; its token stays counted')
      end
    end
  end
end
