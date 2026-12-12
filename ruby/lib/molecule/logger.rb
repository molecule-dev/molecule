# frozen_string_literal: true

require_relative 'bond'

module Molecule
  # The facade keeps following replacements, including when retained by an initializer.
  module Logger
    LEVELS = %i[trace debug info warn error silent].freeze

    # Default output follows console stream conventions.
    module Console
      def self.trace(*)
        warn(*)
        Kernel.warn caller(2)
      end

      def self.debug(*) = info(*)
      def self.info(*args) = $stdout.puts(args.join(' '))
      def self.warn(*args) = Kernel.warn(args.join(' '))
      def self.error(*) = warn(*)
    end

    def self.level
      @level ||= LEVELS.find { |name| name.to_s == ENV['LOG_LEVEL']&.downcase } || :info
    end

    def self.level=(value)
      raise ArgumentError unless LEVELS.include?(value.to_sym)

      @level = value.to_sym
    end

    def self.logger=(instance)
      Bond.bond(:logger, instance)
    end

    def self.reset
      self.logger = Console
    end

    def self.logger? = Bond.bonded?(:logger) && Bond.get(:logger) != Console

    LEVELS.take(5).each_with_index do |severity, priority|
      define_singleton_method(severity) do |*args|
        (Bond.get(:logger) || Console).public_send(severity, *args) if priority >= LEVELS.index(level)
        nil
      end
    end
  end
end
