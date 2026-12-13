# frozen_string_literal: true

require_relative 'authorizers'
require_relative 'stock_adjustment'

module Molecule
  module Resources
    module Commerce
      module Inventory
        DEFAULT_LIMIT = 20
        MAX_LIMIT = 100

        # HTTP handlers for stock queries, adjustments, alerts, movements, and bulk updates.
        module Handlers
          module_function

          def get_stock(req, res)
            return Support.send_unauthorized(res) unless Support.session_user_id(res)

            variant_id = req.query['variantId']
            row = Database.find_one(STOCK_TABLE, Transactions.stock_where(req.param('productId'), variant_id))
            return Support.send_error(res, 404, 'inventory.error.stockNotFound', 'Stock record not found') unless row

            res.json(Utilities.to_stock_info(row))
          rescue StandardError
            Support.send_error(res, 500, 'inventory.error.getStockFailed', 'Failed to get stock information')
          end

          def update_stock(req, res)
            return unless Authorizers.assert_inventory_admin?(res)

            input = Support.normalize_hash(req.body)
            return unless valid_update_input?(input, res)

            res.json(StockAdjustment.adjust_stock(req.param('productId'), input))
          rescue StockAdjustmentError => e
            Support.send_error(res, e.status, e.key, e.message)
          rescue StandardError
            Support.send_error(res, 500, 'inventory.error.updateFailed', 'Failed to update stock')
          end

          def get_alerts(req, res)
            return Support.send_unauthorized(res) unless Support.session_user_id(res)

            threshold = req.query['threshold']
            custom = Support.js_number(threshold) unless threshold.to_s.empty?
            rows = Database.find_many(STOCK_TABLE).select { |row| low_stock?(row, custom) }
            res.json(rows.map { |row| Utilities.to_low_stock_alert(row) })
          rescue StandardError
            Support.send_error(res, 500, 'inventory.error.alertsFailed', 'Failed to get low stock alerts')
          end

          def get_movements(req, res)
            return Support.send_unauthorized(res) unless Support.session_user_id(res)

            page, limit = movement_pagination(req.query)
            where = [{ field: 'productId', operator: '=', value: req.param('productId') }]
            rows = Database.find_many(MOVEMENTS_TABLE, where:, orderBy: [{ field: 'createdAt', direction: 'desc' }],
                                                       limit:, offset: (page - 1) * limit)
            res.json({ 'data' => rows.map { |row| Utilities.to_stock_movement(row) },
                       'total' => Database.count(MOVEMENTS_TABLE, where), 'page' => page, 'limit' => limit })
          rescue StandardError
            Support.send_error(res, 500, 'inventory.error.movementsFailed', 'Failed to get stock movements')
          end

          def valid_update_input?(input, res)
            unless StockAdjustment.valid_adjustment?(input)
              Support.send_error(res, 400, 'inventory.error.invalidAdjustment',
                                 'Invalid adjustment: quantity and valid type (add, remove, set) are required')
              return false
            end
            return true if input['quantity'] >= 0

            Support.send_error(res, 400, 'inventory.error.negativeQuantity', 'Quantity must be non-negative')
            false
          end

          def low_stock?(row, custom)
            available = row['total'] - row['reserved']
            threshold = custom.nil? ? row['lowStockThreshold'] : custom
            available <= threshold
          end

          def movement_pagination(query)
            p_raw = Support.js_number(query['page'])
            l_raw = Support.js_number(query['limit'])
            page = [1, p_raw.finite? && !p_raw.zero? ? p_raw.to_i : 1].max
            limit = (l_raw.finite? && !l_raw.zero? ? l_raw.to_i : DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
            [page, limit]
          end
        end

        # Batch inventory adjustment and per-item results.
        module BulkHandlers
          module_function

          def bulk_update(req, res)
            return unless Authorizers.assert_inventory_admin?(res)

            adjustments = Support.normalize_hash(req.body)['adjustments']
            return adjustments_required(res) unless adjustments.is_a?(Array) && !adjustments.empty?

            results = adjustments.map { |adj| process_bulk_item(adj) }
            res.json(bulk_result(results))
          rescue StandardError
            Support.send_error(res, 500, 'inventory.error.bulkUpdateFailed', 'Failed to process bulk stock update')
          end

          def adjustments_required(res)
            Support.send_error(res, 400, 'inventory.error.adjustmentsRequired', 'At least one adjustment is required')
          end

          def bulk_result(results)
            succeeded = results.count { |result| result['success'] }
            { 'total' => results.length, 'succeeded' => succeeded, 'failed' => results.length - succeeded,
              'results' => results }
          end

          def process_bulk_item(raw)
            adj = raw.is_a?(Hash) ? raw.transform_keys(&:to_s) : nil
            identity = bulk_identity(adj)
            return bulk_failure(identity, 'Invalid adjustment parameters') unless bulk_valid?(adj)

            stock = StockAdjustment.adjust_stock(adj['productId'], adj)
            identity.merge('success' => true, 'stock' => stock)
          rescue StockAdjustmentError => e
            bulk_failure(identity, bulk_error_message(e.key))
          rescue StandardError => e
            Logger.error('Inventory bulk adjustment failed', { error: e })
            bulk_failure(identity, 'Internal error processing adjustment')
          end

          def bulk_failure(identity, message) = identity.merge('success' => false, 'error' => message)

          def bulk_identity(adj)
            id = { 'productId' => adj&.[]('productId') || 'unknown' }
            id['variantId'] = adj['variantId'] if adj && !adj['variantId'].nil?
            id
          end

          def bulk_valid?(adj)
            StockAdjustment.valid_adjustment?(adj) && adj['productId'].is_a?(String) &&
              !adj['productId'].empty? && adj['quantity'] >= 0
          end

          def bulk_error_message(key)
            case key
            when 'inventory.error.insufficientStock' then 'Would drop below reserved quantity'
            when 'inventory.error.insufficientStockSet' then 'Value is below reserved quantity'
            else 'Invalid adjustment parameters'
            end
          end
        end
      end
    end
  end
end
