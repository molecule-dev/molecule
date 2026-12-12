# frozen_string_literal: true

require_relative 'schema'
require_relative 'utilities'

module Molecule
  module Resources
    module Commerce
      module Cart
        CARTS = 'carts'
        CART_ITEMS = 'cart_items'
        COUPONS = 'coupons'

        # Owner-locked persistence helpers matching cart/src/cart-store.ts.
        module Store
          module_function

          def with_cart_owner(owner, &block)
            return yield unless Support.transactions_supported?

            pg = Support.postgres_pool?
            Database.with_transaction do
              lock_owner(owner, pg)
              block.call
            end
          end

          def lock_owner(owner, postgres)
            if postgres
              Database.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', ["cart:owner:#{owner}"])
            else
              Database.query('UPDATE "carts" SET "updatedAt" = "updatedAt" WHERE 1 = 0')
            end
          end

          def find_cart(owner)
            where = [{ field: 'userId', operator: '=', value: owner }]
            return Database.find_one(CARTS, where) unless Database.pool?

            order = [{ field: 'createdAt', direction: 'asc' }, { field: 'id', direction: 'asc' }]
            Database.find_many(CARTS, where:, orderBy: order, limit: 1).first
          end

          def require_cart(owner)
            find_cart(owner) || Database.create(CARTS, { userId: owner })[:data]
          end

          def read_cart(cart)
            items = Database.find_many(CART_ITEMS, where: [{ field: 'cartId', operator: '=', value: cart['id'] }],
                                                   orderBy: [{ field: 'createdAt', direction: 'asc' },
                                                             { field: 'id', direction: 'asc' }])
            Utilities.assemble_cart(cart, items)
          end

          def update_cart(cart, fields = {})
            Database.update_by_id(CARTS, cart['id'], fields.merge('updatedAt' => Support.iso_now))
            current = Database.find_one(CARTS, [{ field: 'id', operator: '=', value: cart['id'] }])
            read_cart(current)
          end

          def change_item(owner, item_id)
            with_cart_owner(owner) do
              cart = find_cart(owner)
              next :cart_missing unless cart

              id = resolve_item_id(item_id)
              next :item_missing unless id

              item = Database.find_by_id(CART_ITEMS, id)
              next :item_missing unless item && item['cartId'] == cart['id']

              yield id
              update_cart(cart)
            end
          end

          def resolve_item_id(item_id)
            Database.pool? ? Support.normalize_uuid(item_id) : item_id
          end
        end
      end
    end
  end
end
