# frozen_string_literal: true

require_relative '../support'
require_relative 'schema'

module Molecule
  module Resources
    module Commerce
      module Inventory
        STOCK_TABLE = 'inventory_stock'
        RESERVATIONS_TABLE = 'inventory_reservations'
        MOVEMENTS_TABLE = 'inventory_movements'

        # Locked inventory reads and write serialization matching inventory/src/transactions.ts.
        module Transactions
          @mutex = Mutex.new

          # Store-backed lookup used on SQLite and non-pool stores.
          class StoreLocked
            def stock(product_id, variant_id, create: false)
              _ = create
              Database.find_one(STOCK_TABLE, Transactions.stock_where(product_id, variant_id))
            end

            def reservation(reservation_id) = Database.find_by_id(RESERVATIONS_TABLE, reservation_id)
          end

          # Row-locking lookup used on PostgreSQL.
          class PostgresLocked
            def stock(product_id, variant_id, create: false)
              if create
                key = "inventory:stock:#{JSON.generate([product_id, variant_id])}"
                Database.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key])
              end
              sql = 'SELECT * FROM "inventory_stock" WHERE "productId" = $1 ' \
                    'AND "variantId" IS NOT DISTINCT FROM $2 FOR UPDATE'
              Database.query(sql, [product_id, variant_id])[:rows].first
            end

            def reservation(reservation_id)
              Database.query('SELECT * FROM "inventory_reservations" WHERE "id" = $1 FOR UPDATE',
                             [reservation_id])[:rows].first
            end
          end

          module_function

          def stock_where(product_id, variant_id)
            [
              { field: 'productId', operator: '=', value: product_id },
              { field: 'variantId', operator: variant_id.nil? ? 'is_null' : '=', value: variant_id }
            ]
          end

          def write_inventory(&block)
            if Support.transactions_supported?
              pg = Support.postgres_pool?
              return Database.with_transaction { run_tx(pg, &block) }
            end
            @mutex.synchronize { yield StoreLocked.new }
          end

          def run_tx(postgres)
            return yield PostgresLocked.new if postgres

            Database.query('UPDATE "inventory_stock" SET "id" = "id" WHERE 1 = 0')
            yield StoreLocked.new
          end
        end
      end
    end
  end
end
