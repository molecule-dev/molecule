# frozen_string_literal: true

require_relative '../validator'

module Molecule
  module Resources
    module Commerce
      module Invoice
        INVOICE_STATUSES = %w[draft sent partial paid overdue void].freeze
        MAX_AMOUNT = 9_999_999_999.99

        # Zod-compatible request payload validators for invoices.
        module Validation
          module_function

          def parse_create(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            data = { 'client_id' => Validator.check_string(issues, 'client_id', input, 'client_id', min: 1, max: 255) }
            data['items'] = parse_items(issues, input, required: true)
            parse_optional_invoice_fields(issues, input, data)
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def parse_update(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            data = {}
            data['items'] = parse_items(issues, input, required: false) if input.key?('items')
            parse_optional_invoice_fields(issues, input, data)
            if input.key?('status')
              data['status'] =
                Validator.check_enum(issues, 'status', input, 'status', INVOICE_STATUSES)
            end
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def parse_record_payment(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            amount = Validator.check_number(issues, 'amount', input, 'amount', positive: true, max: MAX_AMOUNT)
            issues.empty? ? { success: true, data: { 'amount' => amount } } : { success: false, issues: }
          end

          def parse_optional_invoice_fields(issues, input, data)
            data['due_date'] = Validator.check_string(issues, 'due_date', input, 'due_date') if input.key?('due_date')
            data['notes'] = Validator.check_string(issues, 'notes', input, 'notes') if input.key?('notes')
            if input.key?('tax_rate')
              data['tax_rate'] =
                Validator.check_number(issues, 'tax_rate', input, 'tax_rate', min: 0, max: 100)
            end
            return unless input.key?('currency')

            data['currency'] =
              Validator.check_string(issues, 'currency', input, 'currency', min: 3, max: 8)
          end

          def parse_items(issues, input, required:)
            val = input['items']
            return Validator.invalid_type(issues, 'items', 'array', input, 'items') unless val.is_a?(Array)

            if required && val.empty?
              Validator.add_issue(issues, 'items', 'too_small',
                                  'Too small: expected array to have >=1 items')
            end
            val.each_with_index.map { |item, idx| parse_line_item(issues, "items.#{idx}", item) }
          end

          def parse_line_item(issues, prefix, raw)
            return invalid_line_item(issues, prefix, raw) unless raw.is_a?(Hash)

            item = raw.transform_keys(&:to_s)
            {
              'description' => Validator.check_string(issues, "#{prefix}.description", item, 'description', min: 1),
              'quantity' => line_amount(issues, prefix, item, 'quantity', positive: true),
              'unit_price' => line_amount(issues, prefix, item, 'unit_price', min: 0)
            }
          end

          def line_amount(issues, prefix, item, key, options)
            Validator.check_number(issues, "#{prefix}.#{key}", item, key, options.merge(max: MAX_AMOUNT))
          end

          def invalid_line_item(issues, prefix, raw)
            Validator.add_issue(issues, prefix, 'invalid_type',
                                "Invalid input: expected object, received #{Validator.type_of(raw)}")
          end
        end
      end
    end
  end
end
