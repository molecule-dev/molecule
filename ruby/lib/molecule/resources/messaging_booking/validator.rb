# frozen_string_literal: true

require 'uri'
require_relative '../../middleware/validation'
require_relative 'support'

module Molecule
  module Resources
    module MessagingBooking
      # String format helpers for Zod 4 compatible schema validation.
      module StringFormats
        UUID_RE = Middleware::Validation::Schema::UUID
        EMAIL_RE = /\A(?:[A-Za-z0-9_'+-]+\.)*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@
                     (?:[A-Za-z0-9][A-Za-z0-9-]*\.)+[A-Za-z]{2,}\z/x

        module_function

        def check_length(issues, field, val, opts)
          len = val.encode('UTF-16LE').bytesize / 2
          min = opts[:min]
          max = opts[:max]
          add(issues, field, 'too_small', "Too small: expected string to have >=#{min} characters") if min && len < min
          add(issues, field, 'too_big', "Too big: expected string to have <=#{max} characters") if max && len > max
        end

        def check_patterns(issues, field, val, opts)
          check_regex(issues, field, val, opts) if opts[:regex]
          check_formats(issues, field, val, opts)
          check_refines(issues, field, val, opts)
        end

        def check_formats(issues, field, val, opts)
          add(issues, field, 'invalid_format', 'Invalid email address') if opts[:email] && !EMAIL_RE.match?(val)
          add(issues, field, 'invalid_format', 'Invalid UUID') if opts[:uuid] && !UUID_RE.match?(val)
          add(issues, field, 'invalid_format', 'Invalid URL') if opts[:url] && !valid_url?(val)
        end

        def check_refines(issues, field, val, opts)
          if opts[:non_blank] && blank_after_trim?(val)
            add(issues, field, 'custom', opts[:non_blank_msg] || 'Message body must be non-empty')
          end
          check_date(issues, field, val, opts)
        end

        def check_date(issues, field, val, opts)
          if opts[:calendar_date] && !DateSupport.valid_calendar_date?(val)
            add(issues, field, 'custom', 'date must be a valid calendar date')
          end
          return unless opts[:date_string] && !DateSupport.valid_date_string?(val)

          add(issues, field, 'custom', 'Invalid date')
        end

        def blank_after_trim?(val) = !val.empty? && val.strip.empty?

        def check_regex(issues, field, val, opts)
          return if opts[:regex].match?(val)

          js_src = opts[:regex].source.sub(/\A\\A/, '^').sub(/\\z\z/, '$').gsub('\\-', '-')
          msg = opts[:regex_msg] || "Invalid string: must match pattern /#{js_src}/"
          add(issues, field, 'invalid_format', msg)
        end

        def valid_url?(val)
          uri = URI.parse(val)
          !uri.scheme.nil? && !uri.scheme.empty?
        rescue URI::InvalidURIError
          false
        end

        def add(issues, field, code, message)
          issues << { field: field.to_s, message:, code: }
          nil
        end
      end

      # Zod 4 compatible primitive validators and Express-style validation middlewares.
      module Validator
        TYPE_NAMES = { NilClass => 'null', String => 'string', Array => 'array', Hash => 'object',
                       TrueClass => 'boolean', FalseClass => 'boolean' }.freeze

        module_function

        def type_of(value)
          return TYPE_NAMES[value.class] if TYPE_NAMES.key?(value.class)
          return value.finite? ? 'number' : 'NaN' if value.is_a?(Numeric)

          'unknown'
        end

        def add_issue(issues, field, code, message) = StringFormats.add(issues, field, code, message)

        def invalid_type(issues, field, expected, input, key)
          actual = input.key?(key) ? type_of(input[key]) : 'undefined'
          add_issue(issues, field, 'invalid_type', "Invalid input: expected #{expected}, received #{actual}")
        end

        def check_string(issues, field, input, key, opts = {})
          return opts[:default] if !input.key?(key) && opts.key?(:default)
          return nil if skip_value?(input, key, opts)

          val = input[key]
          return invalid_type(issues, field, 'string', input, key) unless val.is_a?(String)

          StringFormats.check_length(issues, field, val, opts)
          StringFormats.check_patterns(issues, field, val, opts)
          val
        end

        def skip_value?(input, key, opts)
          (!input.key?(key) && opts[:optional]) || (input[key].nil? && opts[:nullable])
        end

        def check_enum(issues, field, input, key, opts = {})
          return opts[:default] if !input.key?(key) && opts.key?(:default)
          return nil if !input.key?(key) && opts[:optional]

          values = opts.fetch(:values)
          val = input[key]
          return val if values.include?(val)

          list = values.map { |v| %("#{v}") }.join('|')
          add_issue(issues, field, 'invalid_value', "Invalid option: expected one of #{list}")
        end

        def check_boolean(issues, field, input, key, opts = {})
          return opts[:default] if !input.key?(key) && opts.key?(:default)
          return nil if !input.key?(key) && opts[:optional]

          val = input[key]
          [true, false].include?(val) ? val : invalid_type(issues, field, 'boolean', input, key)
        end

        def check_int(issues, field, input, key, opts = {})
          return opts[:default] if !input.key?(key) && opts.key?(:default)
          return nil if skip_value?(input, key, opts)

          validate_int_value(issues, field, input, key, opts)
        end

        def validate_int_value(issues, field, input, key, opts)
          val = input[key]
          return invalid_type(issues, field, 'number', input, key) unless val.is_a?(Numeric) && val.finite?
          unless val == val.to_i
            return add_issue(issues, field, 'invalid_type',
                             'Invalid input: expected int, received number')
          end

          int_bounds(issues, field, val.to_i, opts)
        end

        def int_bounds(issues, field, num, opts)
          min = opts[:min]
          max = opts[:max]
          add_issue(issues, field, 'too_small', "Too small: expected number to be >=#{min}") if min && num < min
          add_issue(issues, field, 'too_big', "Too big: expected number to be <=#{max}") if max && num > max
          num
        end

        def ensure_object(input)
          return [input.transform_keys(&:to_s), []] if input.is_a?(Hash)

          msg = "Invalid input: expected object, received #{type_of(input)}"
          [nil, [{ field: '', message: msg, code: 'invalid_type' }]]
        end

        def validate_body(&) = validation_middleware(:body, &)
        def validate_query(&) = validation_middleware(:query, &)

        def validation_middleware(section, &schema_fn)
          lambda do |req, res, nxt|
            result = schema_fn.call(req.public_send(section))
            return fail_validation(res, result[:issues]) unless result[:success]

            req.public_send(:"#{section}=", result[:data])
            nxt.call
          end
        end

        def fail_validation(res, issues)
          msg = I18n.t('validation.failed', default: 'Validation failed')
          res.status(400).json({ 'error' => msg, 'errors' => issues.map { |i| i.transform_keys(&:to_s) } })
        end

        def prefix_issues(issues, prefix)
          issues.map { |issue| issue.merge(field: [prefix, issue[:field]].reject(&:empty?).join('.')) }
        end
      end

      # Declarative field builder for concise object schemas.
      class SchemaParser
        attr_reader :obj, :issues, :data

        def initialize(raw)
          @obj, @issues = Validator.ensure_object(raw)
          @data = {}
        end

        def valid_object? = !@obj.nil?

        def str(key, opts = {})
          return unless opts[:required] || @obj.key?(key) || opts.key?(:default)

          @data[key] = Validator.check_string(@issues, key, @obj, key, opts)
        end

        def int(key, opts = {})
          return unless opts[:required] || @obj.key?(key) || opts.key?(:default)

          @data[key] = Validator.check_int(@issues, key, @obj, key, opts)
        end

        def bool(key, opts = {})
          return unless opts[:required] || @obj.key?(key) || opts.key?(:default)

          @data[key] = Validator.check_boolean(@issues, key, @obj, key, opts)
        end

        def enum(key, values, opts = {})
          return unless opts[:required] || @obj.key?(key) || opts.key?(:default)

          @data[key] = Validator.check_enum(@issues, key, @obj, key, opts.merge(values:))
        end

        def any(key)
          @data[key] = @obj[key] if @obj.key?(key)
        end

        def array(key, max: nil, &parse_entry)
          return unless @obj.key?(key)
          return Validator.invalid_type(@issues, key, 'array', @obj, key) unless @obj[key].is_a?(Array)

          values = @obj[key]
          @data[key] = values.map.with_index { |entry, index| array_entry(parse_entry.call(entry), "#{key}.#{index}") }
          return unless max && values.size > max

          Validator.add_issue(@issues, key, 'too_big', "Too big: expected array to have <=#{max} items")
        end

        def array_entry(parsed, path)
          @issues.concat(Validator.prefix_issues(parsed[:issues], path)) unless parsed[:success]
          parsed[:data]
        end

        def result
          return { success: false, issues: @issues } unless valid_object? && @issues.empty?

          { success: true, data: @data }
        end
      end
    end
  end
end
