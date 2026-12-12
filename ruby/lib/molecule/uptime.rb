# frozen_string_literal: true

require 'uri'
require_relative 'public_addresses'
require_relative 'core'

module Molecule
  # Validation and verdicts are shared by all transports.
  module Uptime
    extend Core
    extend PublicAddresses

    bond_type 'uptime', error: 'Uptime provider not configured. Call setProvider() first.'
    DEFAULTS = { method: 'GET', timeoutMs: 10_000, degradedLatencyMs: 2000 }.freeze
    LIMITS = { maxUrlChars: 2048, minTimeoutMs: 1000, maxTimeoutMs: 30_000, defaultTimeoutMs: 10_000,
               maxExpectTextChars: 256, defaultDegradedLatencyMs: 2000, maxDegradedLatencyMs: 30_000,
               maxRedirects: 3, maxBodyBytes: 1_000_000 }.freeze

    def self.probe(spec) = provider.probe(spec)

    def self.validate(raw)
      raise ArgumentError, '"spec" must be an object with a "url".' unless raw.is_a?(Hash)

      spec = DEFAULTS.merge(raw.slice(:url, :method, :timeoutMs, :expectStatus, :expectText, :degradedLatencyMs))
      check_url(spec[:url])
      raise ArgumentError, '"method" must be "GET" or "HEAD".' unless %w[GET HEAD].include?(spec[:method])

      check_options(spec)
      { ok: true, spec: }
    rescue ArgumentError => e
      { ok: false, message: e.message }
    end

    def self.check_url(url)
      check_text(:url, url, 2048)
      uri = URI.parse(url)
      raise URI::InvalidURIError unless uri.is_a?(URI::HTTP) && uri.hostname
    rescue URI::InvalidURIError
      raise ArgumentError, '"url" must be an absolute http(s) URL.'
    end

    def self.check_options(spec)
      check_number(:timeoutMs, spec, 1000..30_000)
      check_number(:expectStatus, spec, 100..599)
      if spec.key?(:expectText)
        check_text(:expectText, spec[:expectText], 256)
        raise ArgumentError, '"expectText" needs the body — HEAD carries none; use GET.' if spec[:method] == 'HEAD'
      end
      check_number(:degradedLatencyMs, spec, 0..30_000)
    end

    def self.check_text(key, value, limit)
      return if value.is_a?(String) && (value.encode('UTF-16LE').bytesize / 2).between?(1, limit)

      raise ArgumentError, %("#{key}" must be 1-#{limit} characters.)
    end

    def self.check_number(key, spec, range)
      return unless spec.key?(key)

      value = spec[key]
      return if value.is_a?(Integer) && range.cover?(value)

      raise ArgumentError, %("#{key}" must be an integer from #{range.first} to #{range.last}.)
    end

    def self.derive(observation, spec)
      return { status: 'down', message: observation[:failure] } if observation.key?(:failure)
      return { status: 'down', message: 'No response arrived.' } unless observation[:httpStatus]

      status = verdict(observation[:httpStatus], spec[:expectStatus])
      return missing_text(status) if spec[:expectText] && observation[:expectTextMatched] == false
      return status unless status[:status] == 'operational'

      latency(status, observation[:latencyMs], spec[:degradedLatencyMs])
    end

    def self.missing_text(status)
      suffix = status[:message] ? " — #{status[:message]}" : ''
      { status: 'down', message: %("expectText" not found in the first 1000000 bytes#{suffix}.) }
    end

    def self.latency(status, elapsed, threshold)
      return status unless elapsed && threshold && elapsed > threshold

      { status: 'degraded', message: "Responded in #{elapsed}ms (degraded threshold #{threshold}ms)." }
    end

    def self.verdict(code, expected)
      if expected && code != expected
        return { status: 'down', message: %("expectStatus" wanted #{expected}, got #{code}.) }
      end
      return { status: 'operational' } if expected || code.between?(200, 299)
      return { status: 'degraded', message: "Ended on a redirect status (#{code})." } if code.between?(300, 399)

      { status: 'down', message: "HTTP #{code}." }
    end
  end
end
