# frozen_string_literal: true

module Molecule
  # Optional runtime services for adapters that only depend on Bond.
  module Bond
    # Retained proxies re-resolve the provider after replacement or teardown.
    module LogProxy
      LEVELS = %i[trace debug info warn error silent].freeze

      LEVELS.take(5).each_with_index do |severity, priority|
        define_singleton_method(severity) do |*args|
          target = Bond.get(:logger)
          return target.public_send(severity, *args) if target

          minimum = LEVELS.index { |level| level.to_s == ENV['LOG_LEVEL']&.downcase } || 2
          return if priority < minimum

          stream = %i[debug info].include?(severity) ? $stdout : $stderr
          stream.puts(args.join(' '))
          stream.puts(caller) if severity == :trace
        end
      end
    end

    # Early startup and optional deployments can operate with analytics unconfigured.
    module AnalyticsProxy
      def self.identify(user) = Bond.get(:analytics)&.identify(user)
      def self.track(event) = Bond.get(:analytics)&.track(**event)
      def self.page(view) = Bond.get(:analytics)&.page(view)
    end

    def self.logger = LogProxy
    def self.analytics = AnalyticsProxy
  end
end
