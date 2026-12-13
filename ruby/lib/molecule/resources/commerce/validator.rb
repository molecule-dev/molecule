# frozen_string_literal: true

require_relative '../../middleware/validation'
require_relative 'support'

module Molecule
  module Resources
    module Commerce
      # Zod 4 compatible schema primitives and request validation middleware.
      module Validator
        TYPES = { NilClass => 'null', String => 'string', TrueClass => 'boolean',
                  FalseClass => 'boolean', Array => 'array', Hash => 'object' }.freeze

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

          check_string_bounds(issues, field, val, opts)
          val
        end

        def check_string_bounds(issues, field, val, opts)
          len = val.encode('UTF-16LE').bytesize / 2
          min = opts[:min]
          max = opts[:max]
          if min && len < min
            add_issue(issues, field, 'too_small',
                      "Too small: expected string to have >=#{min} characters")
          end
          return unless max && len > max

          add_issue(issues, field, 'too_big',
                    "Too big: expected string to have <=#{max} characters")
        end

        def check_number(issues, field, input, key, opts = {})
          return opts[:default] if !input.key?(key) && opts.key?(:default)
          return nil if skip_value?(input, key, opts)

          val = input[key]
          return invalid_type(issues, field, 'number', input, key) unless val.is_a?(Numeric) && val.finite?

          check_num_bounds(issues, field, val, opts)
          val
        end

        def check_num_bounds(issues, field, val, opts)
          add_issue(issues, field, 'too_small', 'Too small: expected number to be >0') if opts[:positive] && val <= 0
          if opts[:min] && val < opts[:min]
            add_issue(issues, field, 'too_small',
                      "Too small: expected number to be >=#{opts[:min]}")
          end
          return unless opts[:max] && val > opts[:max]

          add_issue(issues, field, 'too_big',
                    "Too big: expected number to be <=#{opts[:max]}")
        end

        def check_enum(issues, field, input, key, values)
          val = input[key]
          return val if values.include?(val)

          opts_str = values.map { |v| %("#{v}") }.join('|')
          add_issue(issues, field, 'invalid_value', "Invalid option: expected one of #{opts_str}")
        end

        def validate_body(&schema_fn)
          lambda do |req, res, nxt|
            result = schema_fn.call(req.body)
            unless result[:success]
              msg = I18n.t('validation.failed', default: 'Validation failed')
              return res.status(400).json({ 'error' => msg, 'errors' => result[:issues] })
            end
            req.body = result[:data]
            nxt.call
          end
        end
      end
    end
  end
end
