# frozen_string_literal: true

require_relative 'transactions'
require_relative 'utilities'

module Molecule
  module Resources
    module Commerce
      module Inventory
        MAX_STOCK = 2_147_483_647
        ADJUSTMENT_TYPES = %w[add remove set].freeze

        # Validation or availability error raised before a stock adjustment commits.
        class StockAdjustmentError < StandardError
          attr_reader :status, :key

          def initialize(status, key, message)
            @status = status
            @key = key
            super(message)
          end
        end

        # Atomic stock adjustment logic matching inventory/src/stock-adjustment.ts.
        module StockAdjustment
          module_function

          def valid_adjustment?(input)
            return false unless input.is_a?(Hash)

            stock_integer?(input['quantity']) && ADJUSTMENT_TYPES.include?(input['type']) &&
              input.values_at('variantId', 'reason').all? { |value| value.nil? || value.is_a?(String) }
          end

          def stock_integer?(qty) = qty.is_a?(Numeric) && qty.finite? && qty == qty.to_i && qty.abs <= MAX_STOCK

          alias valid_adjustment valid_adjustment?

          def adjust_stock(product_id, input)
            variant_id = input['variantId']
            Transactions.write_inventory do |locked|
              row = locked.stock(product_id, variant_id, create: true)
              total = compute_total(row, input['type'], input['quantity'])
              validate_total!(row, total, input['type'])
              updated = persist_stock(row, product_id, variant_id, total)
              record_movement(product_id, variant_id, input, total)
              Utilities.to_stock_info(updated)
            end
          end

          def compute_total(row, type, count)
            prev = row ? row['total'] : 0
            case type
            when 'add' then prev + count
            when 'remove' then row ? prev - count : 0
            else count
            end
          end

          def validate_total!(row, total, type)
            raise limit_error if total > MAX_STOCK
            return unless row && total < row['reserved']

            raise reserved_error if type == 'set'

            raise StockAdjustmentError.new(409, 'inventory.error.insufficientStock',
                                           'Cannot remove: would drop below reserved quantity')
          end

          def limit_error
            StockAdjustmentError.new(400, 'inventory.error.invalidAdjustment', 'Stock exceeds the supported quantity')
          end

          def reserved_error
            StockAdjustmentError.new(409, 'inventory.error.insufficientStockSet',
                                     'Cannot set: value is below reserved quantity')
          end

          def persist_stock(row, product_id, variant_id, total)
            if row
              result = Database.update_by_id(STOCK_TABLE, row['id'], { total: })
              result[:data] || row.merge('total' => total)
            else
              Database.create(STOCK_TABLE, { productId: product_id, variantId: variant_id, total:,
                                             reserved: 0, lowStockThreshold: 10 })[:data]
            end
          end

          def record_movement(product_id, variant_id, input, total)
            qty = case input['type']
                  when 'add' then input['quantity']
                  when 'remove' then -input['quantity']
                  else total
                  end
            Database.create(MOVEMENTS_TABLE, { productId: product_id, variantId: variant_id, type: 'adjustment',
                                               quantity: qty, reason: input['reason'], referenceId: nil })
          end
        end
      end
    end
  end
end
