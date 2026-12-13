# frozen_string_literal: true

require_relative 'router'
require_relative 'cart/coupon_handlers'

module Molecule
  module Resources
    module Commerce
      # Ruby port of @molecule/api-resource-cart (1.0.7).
      module Cart
        ROUTES = [
          { method: 'get', path: '/cart', handler: 'getCart', middlewares: ['authenticate'] },
          { method: 'post', path: '/cart/items', handler: 'addItem', middlewares: ['authenticate'] },
          { method: 'put', path: '/cart/items/:itemId', handler: 'updateQuantity', middlewares: ['authenticate'] },
          { method: 'delete', path: '/cart/items/:itemId', handler: 'removeItem', middlewares: ['authenticate'] },
          { method: 'delete', path: '/cart', handler: 'clearCart', middlewares: ['authenticate'] },
          { method: 'post', path: '/cart/coupon', handler: 'applyCoupon',
            middlewares: %w[authenticate rateLimitCoupon] },
          { method: 'delete', path: '/cart/coupon', handler: 'removeCoupon', middlewares: ['authenticate'] },
          { method: 'get', path: '/cart/summary', handler: 'getCartSummary', middlewares: ['authenticate'] }
        ].freeze

        class << self
          def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)

          def authenticate_middleware
            lambda do |_req, res, nxt|
              return Support.send_unauthorized(res) unless Support.session_user_id(res)

              nxt.call
            end
          end

          def request_handler_map
            {
              'authenticate' => authenticate_middleware,
              'rateLimitCoupon' => RateLimiter.middleware('cart:coupon', Support.method(:session_user_id)),
              'getCart' => Handlers.method(:get_cart), 'addItem' => Handlers.method(:add_item),
              'updateQuantity' => Handlers.method(:update_quantity), 'removeItem' => Handlers.method(:remove_item),
              'clearCart' => Handlers.method(:clear_cart), 'applyCoupon' => CouponHandlers.method(:apply_coupon),
              'removeCoupon' => CouponHandlers.method(:remove_coupon),
              'getCartSummary' => CouponHandlers.method(:get_cart_summary)
            }
          end
        end
      end
    end
  end
end
