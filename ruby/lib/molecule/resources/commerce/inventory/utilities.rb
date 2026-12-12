# frozen_string_literal: true

module Molecule
  module Resources
    module Commerce
      module Inventory
        # Row-to-DTO serializers matching inventory/src/utilities.ts.
        module Utilities
          module_function

          def to_stock_info(row)
            available = row['total'] - row['reserved']
            info = {
              'productId' => row['productId'], 'available' => available, 'reserved' => row['reserved'],
              'total' => row['total'], 'lowStockThreshold' => row['lowStockThreshold'],
              'isLowStock' => available <= row['lowStockThreshold']
            }
            info['variantId'] = row['variantId'] if row['variantId'] && !row['variantId'].empty?
            info
          end

          def to_reservation(row)
            row.slice('id', 'productId', 'quantity', 'orderId',
                      'createdAt').merge(optional_text(row, 'variantId', 'userId'))
          end

          def to_stock_movement(row)
            row.slice('id', 'productId', 'type', 'quantity', 'createdAt')
               .merge(optional_text(row, 'variantId', 'reason', 'referenceId'))
          end

          def optional_text(row, *fields)
            row.slice(*fields).reject { |_key, value| value.to_s.empty? }
          end

          def to_low_stock_alert(row)
            alert = {
              'productId' => row['productId'], 'available' => row['total'] - row['reserved'],
              'threshold' => row['lowStockThreshold']
            }
            alert['variantId'] = row['variantId'] if row['variantId'] && !row['variantId'].empty?
            alert
          end
        end
      end
    end
  end
end
