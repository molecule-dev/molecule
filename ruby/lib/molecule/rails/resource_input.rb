# frozen_string_literal: true

require_relative '../middleware/validation'

module Molecule
  # Apply the declared fields in schema order and keep the canonical nested error paths.
  class ResourceInput
    attr_reader :errors, :data

    def initialize(input, errors = [], prefix = '')
      @input = input
      @errors = errors
      @prefix = prefix
      @data = {}
    end

    def field(key, type, required: false, nullable: false, **)
      return unless required || @input.key?(key)

      value = @input[key]
      return @data[key] = nil if nullable && value.nil? && @input.key?(key)

      @data[key] = public_send(type, key, value, **)
    end

    def string(key, value, min: 0, max: nil)
      return invalid(key, 'string', value) unless value.is_a?(String)

      length = value.encode('UTF-16LE').bytesize / 2
      issue(key, 'too_small', "Too small: expected string to have >=#{min} characters") if length < min
      issue(key, 'too_big', "Too big: expected string to have <=#{max} characters") if max && length > max
      value
    end

    def uuid(key, value)
      value = string(key, value)
      issue(key, 'invalid_format', 'Invalid UUID') if value && !Middleware::Validation::Schema::UUID.match?(value)
      value
    end

    def boolean(key, value)
      [true, false].include?(value) ? value : invalid(key, 'boolean', value)
    end

    def string_boolean(key, value)
      case value.to_s.downcase
      when 'true', '1', 'yes', 'on', 'y', 'enabled' then true
      when 'false', '0', 'no', 'off', 'n', 'disabled' then false
      else issue(key, 'invalid_union', 'Invalid input')
      end
    end

    def number(key, value)
      value.is_a?(Numeric) ? value : invalid(key, 'number', value)
    end

    def integer(key, value, min: nil, max: nil, coerce: false)
      value = coerce_number(value) if coerce
      return invalid(key, 'number', value) unless value.is_a?(Numeric) && value.finite?
      return invalid(key, 'int', value) unless value == value.to_i

      bounds(key, value, min, max)
    end

    def bounds(key, value, min, max)
      issue(key, 'too_small', "Too small: expected number to be >=#{min}") if min && value < min
      issue(key, 'too_big', "Too big: expected number to be <=#{max}") if max && value > max
      value.to_i
    end

    def choice(key, value, choices:)
      unless choices.include?(value)
        issue(key, 'invalid_value', "Invalid option: expected one of #{choices.map(&:inspect).join('|')}")
      end
      value
    end

    def date(key, value)
      return unless string(key, value)

      if /\A\d{4}-\d{2}-\d{2}\z/.match?(value)
        Date.iso8601(value)
      else
        Time.parse(value)
      end
      value
    rescue ArgumentError
      issue(key, 'custom', 'Invalid date')
    end

    private

    def coerce_number(value)
      return 0 if value.to_s.strip.empty?

      Float(value, exception: false) || Float::NAN
    end

    def issue(key, code, message)
      @errors << { field: "#{@prefix}#{key}", message:, code: }
      nil
    end

    def invalid(key, expected, value)
      actual = @input.key?(key) ? type_of(value) : 'undefined'
      issue(key, 'invalid_type', "Invalid input: expected #{expected}, received #{actual}")
    end

    def type_of(value)
      case value
      when nil then 'null'
      when Numeric then value.finite? ? 'number' : 'NaN'
      when String then 'string'
      when Array then 'array'
      when Hash then 'object'
      else 'boolean'
      end
    end
  end
end
