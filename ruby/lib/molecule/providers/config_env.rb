# frozen_string_literal: true

require_relative '../config'
require_relative '../i18n'
require_relative '../locales'

module Molecule
  module Providers
    # Validate a supplied environment or the process environment without copying secrets into errors.
    class ConfigEnv
      MESSAGES = Locales.load('config').fetch('en')

      def initialize(environment = ENV)
        @environment = environment
      end

      def get(key, default = nil) = @environment.fetch(key, default)
      def has?(key) = @environment.key?(key)
      def all = @environment.to_h.dup
      alias get_all all

      def get_required(key)
        @environment.fetch(key) { raise ArgumentError, message(key, 'required') }
      end

      def set(key, value)
        @environment[key] = I18n.stringify(value)
      end

      def validate(schema)
        errors = schema.flat_map { |entry| validate_entry(entry.transform_keys(&:to_sym)) }
        { valid: errors.empty?, errors: errors, warnings: [] }
      end

      private

      def message(key, kind, **values)
        code = "config.error.#{kind}"
        I18n.t(code, values.merge(key: key), default: MESSAGES.fetch(code))
      end

      def validate_entry(rule)
        key = rule.fetch(:key)
        value = get(key)
        messages = value.nil? ? missing(rule) : violations(rule, value)
        messages.map { |text| { key: key, message: text } }
      end

      def missing(rule)
        rule[:required] ? [message(rule[:key], 'required')] : []
      end

      def violations(rule, value)
        key = rule.fetch(:key)
        errors = type_errors(rule, value)
        pattern = rule[:pattern]
        if pattern && !Regexp.new(pattern, timeout: 1).match?(value)
          errors << message(key, 'patternMismatch', pattern: pattern)
        end
        choices = rule[:enum]
        errors << message(key, 'invalidEnum', values: choices.join(', ')) if choices && !choices.include?(value)
        errors
      end

      def type_errors(rule, value)
        case rule[:type]
        when 'number' then return numeric_errors(rule, Config.number(value.strip))
        when 'boolean'
          return [message(rule[:key], 'mustBeBoolean')] unless %w[true false 0 1].include?(value.downcase)
        when 'json' then JSON.parse(value)
        end
        []
      rescue JSON::ParserError
        [message(rule[:key], 'mustBeJson')]
      end

      def numeric_errors(rule, value)
        key = rule.fetch(:key)
        return [message(key, 'mustBeNumber')] unless value

        errors = []
        errors << message(key, 'minValue', min: rule[:min]) if rule[:min] && value < rule[:min]
        errors << message(key, 'maxValue', max: rule[:max]) if rule[:max] && value > rule[:max]
        errors
      end
    end
  end
end
