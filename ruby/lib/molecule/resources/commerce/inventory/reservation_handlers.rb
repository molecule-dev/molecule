# frozen_string_literal: true

require_relative 'handlers'

module Molecule
  module Resources
    module Commerce
      module Inventory
        # HTTP handlers for stock reservation lifecycle (reserve, release, confirm).
        module ReservationHandlers
          module_function

          def reserve(req, res)
            uid = Support.session_user_id(res)
            return Support.send_unauthorized(res) unless uid

            input = Support.normalize_hash(req.body)
            return unless valid_reserve_input?(input, res)

            result = perform_reserve(req.param('productId'), req.query['variantId'], input, uid)
            respond_reserve(res, result)
          rescue StandardError
            Support.send_error(res, 500, 'inventory.error.reserveFailed', 'Failed to reserve stock')
          end

          def respond_reserve(res, result)
            unless result[:status] == 201
              return Support.send_error(res, result[:status], result[:key],
                                        result[:message])
            end

            res.status(201).json(Utilities.to_reservation(result[:data]))
          end

          def release(req, res) = settle(req.param('reservationId'), res, confirm: false)
          def confirm(req, res) = settle(req.param('reservationId'), res, confirm: true)

          def settle(reservation_id, res, confirm:)
            actor = Support.session_user_id(res)
            return Authorizers.assert_reservation_actor?(res, nil) unless actor

            result = perform_settle(reservation_id, actor, Authorizers.inventory_admin?(res), confirm)
            respond_settle(res, result)
          rescue StandardError
            key = confirm ? 'inventory.error.confirmFailed' : 'inventory.error.releaseFailed'
            op = confirm ? 'confirm' : 'release'
            Support.send_error(res, 500, key, "Failed to #{op} reservation")
          end

          def valid_reserve_input?(input, res)
            qty = input['quantity']
            unless StockAdjustment.stock_integer?(qty) && qty.positive?
              Support.send_error(res, 400, 'inventory.error.invalidQuantity', 'Quantity must be at least 1')
              return false
            end
            return true if input['orderId'].is_a?(String) && !input['orderId'].empty?

            Support.send_error(res, 400, 'inventory.error.orderIdRequired', 'Order ID is required')
            false
          end

          def perform_reserve(product_id, variant_id, input, uid)
            Transactions.write_inventory do |locked|
              row = locked.stock(product_id, variant_id)
              next { status: 404, key: 'inventory.error.stockNotFound', message: 'Stock record not found' } unless row
              if input['quantity'] > row['total'] - row['reserved']
                next { status: 409, key: 'inventory.error.insufficientAvailable',
                       message: 'Insufficient stock available' }
              end

              { status: 201, data: create_reservation_records(row, product_id, variant_id, input, uid) }
            end
          end

          def create_reservation_records(row, product_id, variant_id, input, uid)
            quantity, order_id = input.values_at('quantity', 'orderId')
            item = { productId: product_id, variantId: variant_id }
            reservation = Database.create(RESERVATIONS_TABLE,
                                          item.merge(quantity:, orderId: order_id, userId: uid))[:data]
            Database.update_by_id(STOCK_TABLE, row['id'], { reserved: row['reserved'] + quantity })
            Database.create(MOVEMENTS_TABLE, item.merge(type: 'reservation', quantity: -quantity, reason: nil,
                                                        referenceId: order_id))
            reservation
          end

          def perform_settle(reservation_id, actor, admin, confirm)
            Transactions.write_inventory do |locked|
              resv = locked.reservation(reservation_id)
              next { status: 404 } unless resv
              next { status: 403, owner: resv['userId'] } if resv['userId'] != actor && !admin

              apply_settlement(locked, resv, reservation_id, confirm)
              { status: 204 }
            end
          end

          def apply_settlement(locked, resv, reservation_id, confirm)
            stock = locked.stock(resv['productId'], resv['variantId'])
            update_settled_stock(stock, resv['quantity'], confirm) if stock
            Database.create(MOVEMENTS_TABLE, {
                              productId: resv['productId'], variantId: resv['variantId'],
                              type: confirm ? 'confirmation' : 'release',
                              quantity: confirm ? -resv['quantity'] : resv['quantity'],
                              reason: nil, referenceId: reservation_id
                            })
            Database.delete_by_id(RESERVATIONS_TABLE, reservation_id)
          end

          def update_settled_stock(stock, qty, confirm)
            reserved = [0, stock['reserved'] - qty].max
            patch = confirm ? { reserved:, total: [reserved, stock['total'] - qty].max } : { reserved: }
            Database.update_by_id(STOCK_TABLE, stock['id'], patch)
          end

          def respond_settle(res, result)
            if result[:status] == 404
              return Support.send_error(res, 404, 'inventory.error.reservationNotFound',
                                        'Reservation not found')
            end
            return Authorizers.assert_reservation_actor?(res, result[:owner]) if result[:status] == 403

            res.status(204).finish
          end
        end
      end
    end
  end
end
