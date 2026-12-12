# frozen_string_literal: true

require 'json'
require_relative 'core'

module Molecule
  # Analytics failures must never replace the original application error.
  module Analytics
    extend Core

    bond_type 'analytics', required: false, error: 'Analytics provider not configured. Call setProvider() first.'

    @mutex = Mutex.new
    @seen = {}

    def self.identify(user) = provider.identify(user)
    def self.track(event) = provider.track(**event)
    def self.page(view) = provider.page(view)

    def self.group(id, traits = nil)
      adapter = provider
      raise Bond::ConfigurationError, 'Analytics provider does not support group().' unless adapter.respond_to?(:group)

      adapter.group(id, traits)
    end

    def self.reset
      adapter = provider
      adapter.reset if adapter.respond_to?(:reset)
    end

    def self.flush
      adapter = provider
      adapter.flush if adapter.respond_to?(:flush)
    end

    def self.track_bond_failure(bond:, operation:, error: nil, detail: nil)
      return unless provider?

      name = error_name(error)
      return unless first_failure?([bond, operation, name])

      properties = failure_properties(bond, operation, name, error, detail)
      track(name: 'bond.failure', properties:)
      nil
    rescue StandardError
      nil
    end

    def self.failure_properties(bond, operation, name, error, detail)
      properties = { bond:, operation:, errorName: name }
      message = error_message(error)
      properties[:message] = message[0, 500] unless message.to_s.empty?
      properties[:detail] = detail[0, 500] unless detail.to_s.empty?
      properties
    end

    def self.error_name(error)
      return 'Error' if error.instance_of?(RuntimeError)
      return error.class.name if error.is_a?(Exception)
      return 'string' if error.is_a?(String) && !error.empty?

      custom_name(error)
    end

    def self.custom_name(error)
      name = error[:name] || error['name'] if error.is_a?(Hash)
      name.is_a?(String) && !name.empty? ? name : 'unknown'
    end

    def self.error_message(error)
      return error.message if error.is_a?(Exception)
      return error if error.nil? || error.is_a?(String)

      JSON.generate(error)
    rescue JSON::JSONError
      '[unserializable thrown value]'
    end

    def self.first_failure?(signature, now = Process.clock_gettime(Process::CLOCK_MONOTONIC))
      @mutex.synchronize do
        return false if @seen.key?(signature) && now - @seen[signature] < 30

        @seen.delete_if { |_, time| now - time >= 30 } if @seen.size >= 5000
        @seen.shift while @seen.size >= 5000
        @seen[signature] = now
        true
      end
    end

    def self.reset_failure_throttle
      @mutex.synchronize { @seen.clear }
    end
  end
end
