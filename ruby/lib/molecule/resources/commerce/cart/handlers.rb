# frozen_string_literal: true

require_relative 'store'

module Molecule
  module Resources
    module Commerce
      module Cart
        MAX_PRICE = 99_999_999.99
        MAX_INT32 = 2_147_483_647

        # HTTP handlers for cart read, item CRUD, and clear endpoints.
        module Handlers
          module_function

          def get_cart(_req, res)
            uid = require_cart_user(res)
            return unless uid

            cart = Store.with_cart_owner(uid) { Store.read_cart(Store.require_cart(uid)) }
            res.json(cart)
          rescue StandardError
            Support.send_error(res, 500, 'cart.error.getFailed', 'Failed to get cart')
          end

          def add_item(req, res)
            uid = require_cart_user(res)
            return unless uid

            input = Support.normalize_hash(req.body)
            return unless validate_add_item?(input, res)

            cart = ItemWrites.persist_added_item(uid, input)
            cart ? res.status(201).json(cart) : invalid_quantity(res)
          rescue StandardError
            Support.send_error(res, 500, 'cart.error.addItemFailed', 'Failed to add item to cart')
          end

          def update_quantity(req, res)
            uid = require_cart_user(res)
            return unless uid

            input = Support.normalize_hash(req.body)
            return invalid_quantity(res) unless valid_qty?(input['quantity'])

            cart = Store.change_item(uid, req.param('itemId')) do |id|
              Database.update_by_id(CART_ITEMS, id, { quantity: input['quantity'] })
            end
            respond_item_mutation(res, cart)
          rescue StandardError
            Support.send_error(res, 500, 'cart.error.updateFailed', 'Failed to update cart item')
          end

          def remove_item(req, res)
            uid = require_cart_user(res)
            return unless uid

            cart = Store.change_item(uid, req.param('itemId')) { |id| Database.delete_by_id(CART_ITEMS, id) }
            respond_item_mutation(res, cart)
          rescue StandardError
            Support.send_error(res, 500, 'cart.error.removeItemFailed', 'Failed to remove item from cart')
          end

          def clear_cart(_req, res)
            uid = require_cart_user(res)
            return unless uid

            ItemWrites.clear_user_cart(uid)
            res.status(204).finish
          rescue StandardError
            Support.send_error(res, 500, 'cart.error.clearFailed', 'Failed to clear cart')
          end

          def require_cart_user(res)
            uid = Support.session_user_id(res)
            return uid if uid

            Support.send_error(res, 401, 'cart.error.unauthorized', 'Unauthorized')
            nil
          end

          def validate_add_item?(input, res)
            return invalid_item?(res) unless item_shape_ok?(input)
            return invalid_price?(res) unless valid_price?(input['price'])

            unless valid_qty?(input['quantity'])
              invalid_quantity(res)
              return false
            end

            true
          end

          def item_shape_ok?(input)
            ids_present = %w[productId name].all? { |key| non_empty_str?(input[key]) }
            ids_present && input.values_at('price', 'quantity').none?(&:nil?) && optional_fields_ok?(input)
          end

          def optional_fields_ok?(input)
            optional_str?(input['variantId']) && optional_str?(input['image']) &&
              (input['metadata'].nil? || input['metadata'].is_a?(Hash))
          end

          def non_empty_str?(val) = val.is_a?(String) && !val.empty?
          def optional_str?(val) = val.nil? || val.is_a?(String)
          def valid_price?(val) = val.is_a?(Numeric) && val.finite? && val >= 0 && val <= MAX_PRICE
          def valid_qty?(val) = val.is_a?(Numeric) && val.finite? && val == val.to_i && val >= 1 && val <= MAX_INT32

          def invalid_item?(res)
            Support.send_error(res, 400, 'cart.error.itemRequired', 'productId, name, price, and quantity are required')
            false
          end

          def invalid_price?(res)
            Support.send_error(res, 400, 'cart.error.invalidPrice', 'Price must be a non-negative number')
            false
          end

          def invalid_quantity(res)
            Support.send_error(res, 400, 'cart.error.invalidQuantity', 'Quantity must be an integer of at least 1')
          end

          def respond_item_mutation(res, cart)
            return Support.send_error(res, 404, 'cart.error.notFound', 'Cart not found') if cart == :cart_missing
            if cart == :item_missing
              return Support.send_error(res, 404, 'cart.error.itemNotFound',
                                        'Cart item not found')
            end

            res.json(cart)
          end
        end

        # Cart item persistence under the owning cart lock.
        module ItemWrites
          module_function

          def persist_added_item(uid, input)
            Store.with_cart_owner(uid) do
              cart = Store.require_cart(uid)
              variant = input['variantId'].is_a?(String) && !input['variantId'].empty? ? input['variantId'] : nil
              existing = find_cart_item(cart['id'], input['productId'], variant)
              next nil unless upsert_item?(cart['id'], existing, input, variant)

              Store.update_cart(cart)
            end
          end

          def find_cart_item(cart_id, product_id, variant)
            where = [{ field: 'cartId', operator: '=', value: cart_id },
                     { field: 'productId', operator: '=', value: product_id },
                     { field: 'variantId', operator: variant.nil? ? 'is_null' : '=', value: variant }]
            Database.find_one(CART_ITEMS, where)
          end

          def upsert_item?(cart_id, existing, input, variant)
            if existing
              qty = existing['quantity'] + input['quantity']
              return false if qty > MAX_INT32

              Database.update_by_id(CART_ITEMS, existing['id'], { quantity: qty })
            else
              create_cart_item(cart_id, input, variant)
            end
            true
          end

          def create_cart_item(cart_id, input, variant)
            price = Support.js_num(BigDecimal(input['price'].to_s).round(2, BigDecimal::ROUND_HALF_UP))
            Database.create(CART_ITEMS, {
                              cartId: cart_id, productId: input['productId'], variantId: variant, name: input['name'],
                              price:, quantity: input['quantity'], image: input['image'],
                              metadata: input['metadata'] ? JSON.generate(input['metadata']) : nil
                            })
          end

          def clear_user_cart(uid)
            Store.with_cart_owner(uid) do
              cart = Store.find_cart(uid)
              next unless cart

              items = Database.find_many(CART_ITEMS, where: [{ field: 'cartId', operator: '=', value: cart['id'] }])
              items.each { |item| Database.delete_by_id(CART_ITEMS, item['id']) }
              Database.update_by_id(CARTS, cart['id'], { coupon: nil, updatedAt: Support.iso_now })
            end
          end
        end
      end
    end
  end
end
