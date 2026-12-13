# frozen_string_literal: true

require 'date'
require 'json'
require_relative '../support'

module Molecule
  module Resources
    module Commerce
      module Invoice
        MAX_CENTS = 999_999_999_999

        # Exact integer-scaled decimal arithmetic and date normalization for invoices.
        module Money
          module_function

          def decimal(value)
            mantissa, exp = value.to_f.to_s.split(/[eE]/)
            int_part, frac_part = mantissa.split('.')
            frac = frac_part.to_s
            { coeff: "#{int_part}#{frac}".to_i, scale: frac.length - exp.to_i }
          end

          def add(left, right)
            scale = [left[:scale], right[:scale]].max
            coeff = (left[:coeff] * (10**(scale - left[:scale]))) + (right[:coeff] * (10**(scale - right[:scale])))
            { coeff:, scale: }
          end

          def cents(val)
            coeff, scale = val.values_at(:coeff, :scale)
            return coeff * (10**(2 - scale)) if scale <= 2

            divisor = 10**(scale - 2)
            sign = coeff.negative? ? -1 : 1
            sign * ((coeff.abs + (divisor / 2)) / divisor)
          end

          def money(cent_value)
            if cent_value > MAX_CENTS
              raise CodedError.new('invoice.invalidAmount', 'Invoice amount exceeds the supported range',
                                   status_code: 400)
            end

            Support.js_num(cent_value / 100.0)
          end

          def compute_totals(items, tax_rate)
            sum = items.reduce({ coeff: 0, scale: 0 }) { |acc, item| add(acc, item_product(item)) }
            subtotal = cents(sum)
            rate = decimal(tax_rate)
            tax = cents({ coeff: subtotal * rate[:coeff], scale: rate[:scale] + 4 })
            { 'subtotal' => money(subtotal), 'tax_amount' => money(tax), 'total' => money(subtotal + tax) }
          end

          def item_product(raw)
            item = raw.transform_keys(&:to_s)
            qty = decimal(item['quantity'])
            price = decimal(item['unit_price'])
            { coeff: qty[:coeff] * price[:coeff], scale: qty[:scale] + price[:scale] }
          end

          def due_date(value)
            return nil if value.nil?

            day = value.to_s[0, 10]
            validate_due_day!(day)
            day
          end

          def validate_due_day!(day)
            unless /\A\d{4}-\d{2}-\d{2}\z/.match?(day) && !day.start_with?('0000-')
              raise CodedError.new('invoice.invalidDueDate', 'Invoice due date is invalid', status_code: 400)
            end
            return if Date.iso8601(day).iso8601 == day

            raise CodedError.new('invoice.invalidDueDate', 'Invoice due date is invalid', status_code: 400)
          rescue Date::Error
            raise CodedError.new('invoice.invalidDueDate', 'Invoice due date is invalid', status_code: 400)
          end

          def to_invoice(row)
            items = row['items'].is_a?(String) ? JSON.parse(row['items']) : row['items']
            totals = %w[subtotal tax_rate tax_amount total amount_paid].to_h { |key| [key, Support.js_num(row[key])] }
            row.merge(totals, date_fields(row), 'items' => items)
          end

          def date_fields(row)
            { 'issue_date' => to_date_string(row['issue_date']) || '', 'due_date' => to_date_string(row['due_date']),
              'paid_at' => to_iso(row['paid_at']), 'created_at' => to_iso(row['created_at']) || '',
              'updated_at' => to_iso(row['updated_at']) || '' }
          end

          def to_iso(value)
            return nil unless value

            value.respond_to?(:iso8601) ? value.utc.iso8601(3) : value.to_s
          end

          def to_date_string(value)
            iso = to_iso(value)
            return nil unless iso

            iso.length >= 10 ? iso[0, 10] : iso
          end
        end
      end
    end
  end
end
