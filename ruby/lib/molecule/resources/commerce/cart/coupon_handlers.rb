# frozen_string_literal: true

require_relative 'handlers'

module Molecule
  module Resources
    module Commerce
      module Cart
        # HTTP handlers for cart coupon and summary endpoints.
        module CouponHandlers
          module_function

          def apply_coupon(req, res)
            uid = Handlers.require_cart_user(res)
            return unless uid

            code = Support.normalize_hash(req.body)['code']
            return missing_code(res) unless code.is_a?(String) && !code.empty?

            cart = lookup_and_apply_coupon(uid, code)
            return Support.send_error(res, 404, 'cart.error.couponNotFound', 'Coupon not found or inactive') unless cart

            res.json(cart)
          rescue StandardError
            Support.send_error(res, 500, 'cart.error.applyCouponFailed', 'Failed to apply coupon')
          end

          def missing_code(res)
            Support.send_error(res, 400, 'cart.error.couponCodeRequired', 'Coupon code is required')
          end

          def remove_coupon(_req, res)
            uid = Handlers.require_cart_user(res)
            return unless uid

            cart = Store.with_cart_owner(uid) do
              existing = Store.find_cart(uid)
              existing ? Store.update_cart(existing, { coupon: nil }) : nil
            end
            return Support.send_error(res, 404, 'cart.error.notFound', 'Cart not found') unless cart

            res.json(cart)
          rescue StandardError
            Support.send_error(res, 500, 'cart.error.removeCouponFailed', 'Failed to remove coupon')
          end

          def get_cart_summary(_req, res)
            uid = Handlers.require_cart_user(res)
            return unless uid

            cart = Store.with_cart_owner(uid) do
              existing = Store.find_cart(uid)
              existing ? Store.read_cart(existing) : nil
            end
            res.json(build_summary(cart))
          rescue StandardError
            Support.send_error(res, 500, 'cart.error.summaryFailed', 'Failed to get cart summary')
          end

          def lookup_and_apply_coupon(uid, code)
            Store.with_cart_owner(uid) do
              coupon = Database.find_one(COUPONS, [{ field: 'code', operator: '=', value: code },
                                                   { field: 'active', operator: '=', value: true }])
              next nil unless coupon

              payload = JSON.generate({ code: coupon['code'], type: coupon['type'],
                                        value: Support.js_num(coupon['value']) })
              Store.update_cart(Store.require_cart(uid), { coupon: payload })
            end
          end

          def build_summary(cart)
            return { 'itemCount' => 0, 'uniqueItems' => 0, 'subtotal' => 0, 'total' => 0 } unless cart

            {
              'itemCount' => cart['items'].sum { |item| item['quantity'] },
              'uniqueItems' => cart['items'].length,
              'subtotal' => cart['subtotal'],
              'total' => cart['total']
            }
          end
        end
      end
    end
  end
end
