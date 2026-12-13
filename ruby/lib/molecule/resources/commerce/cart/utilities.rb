# frozen_string_literal: true

require 'bigdecimal'
require 'json'
require_relative '../support'

module Molecule
  module Resources
    module Commerce
      module Cart
        TAX_RATE = 0

        # Exact decimal totals and cart assembly matching cart/src/utilities.ts.
        module Utilities
          module_function

          def money(value) = BigDecimal(value.to_s)

          def stored_object(value)
            parsed = value.is_a?(String) ? JSON.parse(value) : value
            parsed.is_a?(Hash) ? parsed : nil
          rescue JSON::ParserError
            nil
          end

          def subtotal_dec(items)
            items.reduce(BigDecimal('0')) { |sum, item| sum + (money(item['price']) * item['quantity']) }
          end

          def discount_dec(coupon, subtotal)
            stored = coupon&.[]('value')
            return BigDecimal('0') unless stored.is_a?(Numeric) || stored.is_a?(String)

            val = Support.js_number(stored)
            return BigDecimal('0') unless val.finite? && val >= 0

            raw = coupon['type'] == 'percentage' ? percentage_discount(subtotal, val) : money(val)
            [subtotal, raw].min
          end

          def percentage_discount(subtotal, value)
            (subtotal * money(value) / 100).round(2, BigDecimal::ROUND_HALF_UP)
          end

          def to_cart_item(row)
            item = row.slice('id', 'productId', 'name', 'quantity')
            item['price'] = Support.js_num(row['price'])
            item.merge!(row.slice('variantId', 'image').reject { |_key, value| value.to_s.empty? })
            meta = stored_object(row['metadata'])
            item['metadata'] = meta if meta
            item
          end

          def compute_subtotal(items) = Support.js_num(subtotal_dec(items))

          def compute_discount(coupon, subtotal)
            Support.js_num(discount_dec(coupon, money(subtotal)))
          end

          def compute_tax(taxable_amount)
            Support.js_num((taxable_amount * TAX_RATE).round / 100.0)
          end

          def assemble_cart(cart_row, item_rows)
            items = item_rows.map { |r| to_cart_item(r) }
            coupon = stored_object(cart_row['coupon'])
            subtotal = subtotal_dec(items)
            discount = discount_dec(coupon, subtotal)
            taxable = subtotal - discount
            tax = compute_tax(taxable.to_f)
            build_cart_hash(cart_row, items, coupon, { subtotal:, discount:, tax:, total: taxable + money(tax) })
          end

          def build_cart_hash(cart_row, items, coupon, totals)
            cart = {
              'id' => cart_row['id'], 'userId' => cart_row['userId'], 'items' => items,
              'subtotal' => Support.js_num(totals[:subtotal]), 'discount' => Support.js_num(totals[:discount]),
              'tax' => totals[:tax], 'total' => Support.js_num(totals[:total]), 'updatedAt' => cart_row['updatedAt']
            }
            cart['coupon'] = coupon if coupon
            cart
          end
        end
      end
    end
  end
end
