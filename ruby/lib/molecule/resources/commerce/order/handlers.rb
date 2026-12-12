# frozen_string_literal: true

require_relative 'create_handler'

module Molecule
  module Resources
    module Commerce
      module Order
        DEFAULT_LIMIT = 20
        MAX_LIMIT = 100

        # HTTP handlers for reading, listing, and viewing history of orders.
        module ReadHandlers
          module_function

          def list(req, res)
            uid = Support.session_user_id(res)
            return Support.send_error(res, 401, 'order.error.unauthorized', 'Unauthorized') unless uid

            res.json(order_page(uid, req.query))
          rescue StandardError
            Support.send_error(res, 500, 'order.error.listFailed', 'Failed to list orders')
          end

          def order_page(uid, query)
            page, limit = list_pagination(query)
            where = list_where(uid, query['status'])
            rows = Database.find_many(ORDERS_TABLE, where:, orderBy: [{ field: 'createdAt', direction: 'desc' }],
                                                    limit:, offset: (page - 1) * limit)
            orders = rows.map { |r| Utilities.assemble_order(r, fetch_items(r['id'])) }
            { 'data' => orders, 'total' => Database.count(ORDERS_TABLE, where), 'page' => page, 'limit' => limit }
          end

          def read(req, res)
            row = fetch_owned_order(req, res)
            res.json(Utilities.assemble_order(row, fetch_items(row['id']))) if row
          rescue StandardError
            Support.send_error(res, 500, 'order.error.readFailed', 'Failed to read order')
          end

          def get_history(req, res)
            row = fetch_owned_order(req, res)
            return unless row

            where = [{ field: 'orderId', operator: '=', value: row['id'] }]
            events = Database.find_many(ORDER_EVENTS_TABLE, where:,
                                                            orderBy: [{ field: 'createdAt', direction: 'asc' }])
            res.json(events.map { |e| Utilities.to_order_event(e) })
          rescue StandardError
            Support.send_error(res, 500, 'order.error.historyFailed', 'Failed to get order history')
          end

          def fetch_owned_order(req, res)
            uid = LifecycleHandlers.require_order_user(res)
            return unless uid

            row = LifecycleHandlers.find_order(req, res)
            return unless row
            return row if row['userId'] == uid

            Support.send_error(res, 403, 'order.error.forbidden', 'You do not have access to this order')
            nil
          end

          def fetch_items(order_id)
            Database.find_many(ORDER_ITEMS_TABLE, where: [{ field: 'orderId', operator: '=', value: order_id }],
                                                  orderBy: ORDER_ITEMS_IN_ORDER)
          end

          def list_pagination(query)
            p_raw = Support.js_number(query['page'])
            l_raw = Support.js_number(query['limit'])
            page = [1, p_raw.finite? && !p_raw.zero? ? p_raw.to_i : 1].max
            limit = (l_raw.finite? && !l_raw.zero? ? l_raw.to_i : DEFAULT_LIMIT).clamp(1, MAX_LIMIT)
            [page, limit]
          end

          def list_where(uid, status)
            where = [{ field: 'userId', operator: '=', value: uid }]
            where << { field: 'status', operator: '=', value: status } if status.is_a?(String) && !status.empty?
            where
          end
        end

        # HTTP handlers for order status transitions, cancellation, and refunds.
        module LifecycleHandlers
          module_function

          def update_status(req, res)
            uid = require_order_user(res)
            return unless uid

            input = Support.normalize_hash(req.body)
            unless ORDER_STATUSES.include?(input['status'])
              return Support.send_error(res, 400, 'order.error.invalidStatus',
                                        'Invalid order status')
            end

            apply_status_transition(req, res, uid, input)
          rescue StandardError
            Support.send_error(res, 500, 'order.error.updateStatusFailed', 'Failed to update order status')
          end

          def cancel(req, res)
            uid = require_order_user(res)
            return unless uid

            order = find_order(req, res)
            return unless order && authorize_transition?(order, 'cancelled', uid, req, res)

            execute_cancel(order, Support.normalize_hash(req.body), res)
          rescue StandardError
            Support.send_error(res, 500, 'order.error.cancelFailed', 'Failed to cancel order')
          end

          def refund(req, res)
            uid = require_order_user(res)
            return unless uid

            order = find_order(req, res)
            return unless order && authorize_merchant?(order, uid, req, res)

            Refunds.execute(order, Support.normalize_hash(req.body), res)
          rescue StandardError
            Support.send_error(res, 500, 'order.error.refundFailed', 'Failed to refund order')
          end

          def require_order_user(res)
            uid = Support.session_user_id(res)
            return uid if uid

            Support.send_error(res, 401, 'order.error.unauthorized', 'Unauthorized')
            nil
          end

          def find_order(req, res)
            row = Database.find_by_id(ORDERS_TABLE, req.param('id'))
            return row if row

            Support.send_error(res, 404, 'order.error.notFound', 'Order not found')
            nil
          end

          def authorize_transition?(order, target, uid, req, res)
            if BUYER_ALLOWED_TRANSITIONS.fetch(order['status'], []).include?(target)
              return true if order['userId'] == uid

              Support.send_error(res, 403, 'order.error.forbidden', 'You do not have access to this order')
              return false
            end
            authorize_merchant?(order, uid, req, res)
          end

          def authorize_merchant?(order, uid, req, res)
            return true if Authorizers.can_drive_order_lifecycle?(order, uid, req)

            Support.send_error(res, 403, 'order.error.merchantForbidden',
                               'Merchant authorization is required to manage this order')
            false
          end

          def apply_status_transition(req, res, uid, input)
            order = find_order(req, res)
            status, metadata = input.values_at('status', 'metadata')
            return unless order && authorize_transition?(order, status, uid, req, res)

            persist_transition(res, order, status, metadata)
          end

          def persist_transition(res, order, status, metadata)
            previous = order['status']
            return invalid_transition(res, previous, status) unless transition_allowed?(previous, status)

            updated = Persistence.persist_order_status(order, status, metadata)
            updated ? respond_with_order(res, updated) : invalid_transition(res, previous, status)
          end

          def respond_with_order(res, row)
            res.json(Utilities.assemble_order(row, ReadHandlers.fetch_items(row['id'])))
          end

          def transition_allowed?(previous, status) = STATUS_TRANSITIONS.fetch(previous, []).include?(status)

          def reason_metadata(input)
            reason = input['reason']
            { 'reason' => reason } unless reason.to_s.empty?
          end

          def invalid_transition(res, from, to)
            Support.send_error(res, 409, 'order.error.invalidTransition',
                               "Cannot transition from '{{from}}' to '{{to}}'", { from:, to: })
          end

          def execute_cancel(order, input, res)
            previous = order['status']
            return cannot_cancel(res, previous) unless transition_allowed?(previous, 'cancelled')

            updated = Persistence.persist_order_status(order, 'cancelled', reason_metadata(input))
            updated ? respond_with_order(res, updated) : cannot_cancel(res, previous)
          end

          def cannot_cancel(res, status)
            Support.send_error(res, 409, 'order.error.cannotCancel',
                               "Order cannot be cancelled from '{{status}}' status", { status: })
          end
        end

        # Refund amount validation and persistence.
        module Refunds
          module_function

          def execute(order, input, res)
            previous = order['status']
            return cannot_refund(res, previous) unless LifecycleHandlers.transition_allowed?(previous, 'refunded')

            amount = resolve_refund_amount(order, input, res)
            return unless amount

            meta = { 'amount' => amount }.merge(LifecycleHandlers.reason_metadata(input) || {})
            updated = Persistence.persist_order_status(order, 'refunded', meta)
            return cannot_refund(res, previous) unless updated

            res.json({ 'orderId' => order['id'], 'amount' => amount, 'status' => 'refunded',
                       'refundedAt' => updated['updatedAt'] })
          end

          def resolve_refund_amount(order, input, res)
            total = Support.js_num(order['total'])
            raw = input['amount'].nil? ? total : input['amount']
            cents = Amounts.order_cents(raw)
            return Support.js_num(cents / 100.0) if cents&.positive? && cents / 100.0 <= total

            Support.send_error(res, 400, 'order.error.invalidRefundAmount',
                               'Refund amount must be between 0 and the order total')
            nil
          end

          def cannot_refund(res, status)
            Support.send_error(res, 409, 'order.error.cannotRefund',
                               "Order cannot be refunded from '{{status}}' status", { status: })
          end
        end
      end
    end
  end
end
