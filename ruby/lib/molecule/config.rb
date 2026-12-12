# frozen_string_literal: true

require 'json'
require_relative 'core'

module Molecule
  # Typed configuration reads preserve false, zero and explicit defaults.
  module Config
    extend Core

    bond_type 'config', error: 'No configuration provider set. Call setProvider() first.', required: false

    class << self
      def get(key, default = nil) = provider.get(key, default)
      def get_required(key) = provider.get_required(key)
      def get_string(key, default = nil) = get(key, default)
      def has?(key) = provider.has?(key)

      def get_boolean(key, default = nil)
        value = provider.get(key)
        value.nil? ? default : %w[true 1 yes].include?(value.downcase)
      end

      def get_number(key, default = nil)
        value = provider.get(key)
        return default if value.nil?

        number(value.to_s.strip, default)
      end

      def get_json(key, default = nil)
        value = provider.get(key)
        value.nil? ? default : JSON.parse(value)
      rescue JSON::ParserError
        default
      end

      def validate(schema)
        unless provider.respond_to?(:validate)
          raise ArgumentError,
                'Current configuration provider does not support validation.'
        end

        provider.validate(schema)
      end

      private

      def number(text, default)
        return 0 if text.empty?
        return default if text.include?('_')
        return Integer(text, 0) if text.match?(/\A0[xob]/i)
        return Float::INFINITY if %w[Infinity +Infinity].include?(text)
        return -Float::INFINITY if text == '-Infinity'

        Float(text.delete_suffix('.'))
      rescue ArgumentError
        default
      end
    end
  end
end
