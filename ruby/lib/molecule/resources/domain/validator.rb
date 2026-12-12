# frozen_string_literal: true

require 'date'
require 'time'
require 'uri'
require_relative '../../middleware/validation'
require_relative 'support'

module Molecule
  module Resources
    module Domain
      # String checks shared by the domain schemas.
      module StringRules
        UUID_RE = Middleware::Validation::Schema::UUID

        module_function

        def check_bounds(issues, field, value, options)
          length = value.encode('UTF-16LE').bytesize / 2
          min, max = options.values_at(:min, :max)
          if min && length < min
            Validator.add_issue(issues, field, 'too_small', "Too small: expected string to have >=#{min} characters")
          end
          return unless max && length > max

          Validator.add_issue(issues, field, 'too_big', "Too big: expected string to have <=#{max} characters")
        end

        def check_format(issues, field, value, options)
          regex = options[:regex]
          if options[:uuid] && !UUID_RE.match?(value)
            Validator.add_issue(issues, field, 'invalid_format',
                                'Invalid UUID')
          end
          Validator.add_issue(issues, field, 'invalid_format', 'Invalid URL') if options[:url] && !valid_url?(value)
          return unless regex && !regex.match?(value)

          source = regex.source.sub(/\A\\A/, '^').sub(/\\z\z/, '$')
          Validator.add_issue(issues, field, 'invalid_format', "Invalid string: must match pattern /#{source}/")
        end

        def valid_url?(value)
          uri = URI.parse(value)
          !uri.scheme.to_s.empty? && (!uri.host.to_s.empty? || !uri.opaque.to_s.empty?)
        rescue URI::InvalidURIError => _e
          # An unparseable URI fails the schema format check.
          false
        end
      end

      # Date parsing shared by domain schemas.
      module DateRules
        MAX_DATE_MS = 8_640_000_000_000_000

        module_function

        def valid_date_input?(value)
          return false unless value.is_a?(String)

          match = /\A(\d{4})-(\d{2})-(\d{2})\z/.match(value)
          return Date.valid_date?(*match.captures.map(&:to_i)) if match

          (Time.parse(value).to_f * 1000).round.abs <= MAX_DATE_MS
        rescue ArgumentError => _e
          # An unparseable value fails the date schema.
          false
        end
      end

      # Zod 4 compatible validation primitives and middleware for domain resources.
      module Validator
        TYPES = { NilClass => 'null', String => 'string', TrueClass => 'boolean',
                  FalseClass => 'boolean', Array => 'array', Hash => 'object' }.freeze

        UUID_RE = Middleware::Validation::Schema::UUID

        module_function

        def type_of(value)
          return value.finite? ? 'number' : 'NaN' if value.is_a?(Numeric)

          TYPES.fetch(value.class, 'unknown')
        end

        def skip_value?(input, key, opts)
          (!input.key?(key) && opts[:optional]) || (input[key].nil? && opts[:nullable])
        end

        def add_issue(issues, field, code, message)
          issues << { 'field' => field.to_s, 'message' => message, 'code' => code }
          nil
        end

        def invalid_type(issues, field, expected, input, key)
          actual = input.key?(key) ? type_of(input[key]) : 'undefined'
          add_issue(issues, field, 'invalid_type', "Invalid input: expected #{expected}, received #{actual}")
        end

        def ensure_object(input)
          return [input.transform_keys(&:to_s), []] if input.is_a?(Hash)

          msg = "Invalid input: expected object, received #{type_of(input)}"
          [nil, [{ 'field' => '', 'message' => msg, 'code' => 'invalid_type' }]]
        end

        def check_string(issues, field, input, key, opts = {})
          return opts[:default] if !input.key?(key) && opts.key?(:default)
          return nil if skip_value?(input, key, opts)

          val = input[key]
          return invalid_type(issues, field, 'string', input, key) unless val.is_a?(String)

          StringRules.check_bounds(issues, field, val, opts)
          StringRules.check_format(issues, field, val, opts)
          val
        end

        def check_number(issues, field, input, key, opts = {})
          return opts[:default] if !input.key?(key) && opts.key?(:default)
          return nil if skip_value?(input, key, opts)

          val = opts[:coerce] ? coerce_num(input[key]) : input[key]
          return invalid_type(issues, field, 'number', input, key) unless val.is_a?(Numeric) && val.finite?

          validate_number(issues, field, val, opts)
        end

        def validate_number(issues, field, val, opts)
          return check_num_bounds(issues, field, val, opts) unless opts[:int]
          return check_num_bounds(issues, field, val.to_i, opts) if val == val.to_i

          add_issue(issues, field, 'invalid_type', 'Invalid input: expected int, received number')
        end

        def coerce_num(val)
          return 0 if val.nil? || val.to_s.strip.empty?

          Float(val, exception: false) || Float::NAN
        end

        def check_num_bounds(issues, field, num, opts)
          add_issue(issues, field, 'too_small', 'Too small: expected number to be >0') if opts[:positive] && num <= 0
          if opts[:min] && num < opts[:min]
            add_issue(issues, field, 'too_small',
                      "Too small: expected number to be >=#{opts[:min]}")
          end
          if opts[:max] && num > opts[:max]
            add_issue(issues, field, 'too_big',
                      "Too big: expected number to be <=#{opts[:max]}")
          end
          num
        end

        def check_boolean(issues, field, input, key, opts = {})
          return opts[:default] if !input.key?(key) && opts.key?(:default)
          return nil if !input.key?(key) && opts[:optional]

          val = input[key]
          [true, false].include?(val) ? val : invalid_type(issues, field, 'boolean', input, key)
        end

        def check_enum(issues, field, input, key, values)
          val = input[key]
          return val if values.include?(val)

          list = values.map { |v| %("#{v}") }.join('|')
          add_issue(issues, field, 'invalid_value', "Invalid option: expected one of #{list}")
        end

        def valid_date_input?(value) = DateRules.valid_date_input?(value)

        def validate_section(section, &schema_fn)
          lambda do |req, res, nxt|
            raw = req.public_send(section)
            result = schema_fn.call(raw)
            unless result[:success]
              msg = I18n.t('validation.failed', default: 'Validation failed')
              return res.status(400).json({ 'error' => msg, 'errors' => result[:issues] })
            end
            req.public_send(:"#{section}=", result[:data])
            nxt.call
          end
        end

        def validate_body(&) = validate_section(:body, &)
        def validate_query(&) = validate_section(:query, &)
        def validate_params(&) = validate_section(:params, &)
      end
    end
  end
end
