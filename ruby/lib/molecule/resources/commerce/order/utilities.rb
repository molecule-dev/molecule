# frozen_string_literal: true

require 'json'
require 'time'
require_relative '../support'
require_relative 'amounts'
require_relative 'schema'

module Molecule
  module Resources
    module Commerce
      module Order
        ORDERS_TABLE = 'orders'
        ORDER_ITEMS_TABLE = 'order_items'
        ORDER_EVENTS_TABLE = 'order_events'
        ORDER_ITEMS_IN_ORDER = [{ field: 'position', direction: 'asc' }, { field: 'id', direction: 'asc' }].freeze

        # Row serializers and subtotal calculation matching order/src/utilities.ts.
        module Utilities
          module_function

          def to_order_item(row)
            row.slice('id', 'productId', 'name', 'quantity')
               .merge(optional_text(row, 'variantId', 'image'), 'price' => Support.js_num(row['price']))
          end

          def to_order_event(row)
            event = { 'id' => row['id'], 'orderId' => row['orderId'], 'status' => row['status'],
                      'createdAt' => row['createdAt'] }
            meta = parse_order_object(row['metadata'])
            event['metadata'] = meta if meta
            event
          end

          def parse_order_object(raw)
            val = raw.is_a?(String) ? JSON.parse(raw) : raw
            val.is_a?(Hash) ? val : nil
          rescue JSON::ParserError
            nil
          end

          def assemble_order(order_row, item_rows)
            order = base_order(order_row, item_rows.map { |r| to_order_item(r) })
            attach_optional_order_fields(order, order_row)
          end

          def base_order(row, items)
            {
              'id' => row['id'], 'userId' => row['userId'], 'status' => row['status'], 'items' => items,
              'subtotal' => Support.js_num(row['subtotal']), 'tax' => Support.js_num(row['tax']),
              'shipping' => Support.js_num(row['shipping']), 'discount' => Support.js_num(row['discount']),
              'total' => Support.js_num(row['total']), 'createdAt' => row['createdAt'], 'updatedAt' => row['updatedAt']
            }
          end

          def attach_optional_order_fields(order, row)
            addresses = row.slice('shippingAddress', 'billingAddress').transform_values do |value|
              parse_order_object(value)
            end
            order.merge(addresses.compact, optional_text(row, 'paymentId', 'notes'))
          end

          def optional_text(row, *fields)
            row.slice(*fields).reject { |_key, value| value.to_s.empty? }
          end

          def compute_subtotal(items)
            items.sum { |item| item['price'] * item['quantity'] }
          end
        end

        # Atomic persistence helpers matching order/src/persistence.ts.
        module Persistence
          module_function

          def with_order_transaction(&)
            Support.transactions_supported? ? Database.with_transaction(&) : yield
          end

          def persist_order_status(order, status, metadata = nil)
            updated_at = monotonic_timestamp(order['updatedAt'])
            with_order_transaction do
              changes = { 'status' => status, 'updatedAt' => updated_at }
              next nil unless apply_status_change?(order, changes)

              Database.create(ORDER_EVENTS_TABLE, { orderId: order['id'], status:,
                                                    metadata: metadata ? JSON.generate(metadata) : nil,
                                                    createdAt: updated_at })
              order.merge(changes)
            end
          end

          def apply_status_change?(order, changes)
            if Database.active_transaction
              where = [{ field: 'id', operator: '=', value: order['id'] },
                       { field: 'status', operator: '=', value: order['status'] }]
              !Database.update_many(ORDERS_TABLE, where, changes)[:affected].zero?
            else
              Database.update_by_id(ORDERS_TABLE, order['id'], changes)
              true
            end
          end

          def monotonic_timestamp(prev_str)
            prev_ms = parse_time_ms(prev_str)
            now_ms = (Time.now.to_f * 1000).floor
            ms = [now_ms, prev_ms ? prev_ms + 1 : 0].max
            Time.at(ms / 1000.0).utc.iso8601(3)
          end

          def parse_time_ms(raw)
            (Time.parse(raw.to_s).to_f * 1000).floor
          rescue ArgumentError
            nil
          end
        end
      end
    end
  end
end
