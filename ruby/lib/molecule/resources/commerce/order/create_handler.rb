# frozen_string_literal: true

require_relative 'utilities'
require_relative '../../../logger'

module Molecule
  module Resources
    module Commerce
      module Order
        # Raised when a configured product catalog does not contain a requested item.
        class UnknownCatalogProduct < StandardError; end

        # Server-side catalog re-pricing and order creation handler matching order/src/handlers/create.ts.
        module CreateHandler
          module_function

          def create(req, res)
            uid = Support.session_user_id(res)
            return Support.send_error(res, 401, 'order.error.unauthorized', 'Unauthorized') unless uid

            input = Support.normalize_hash(req.body)
            amounts = validate_create_payload(input, res)
            return unless amounts

            execute_create(uid, input, amounts, res)
          rescue UnknownCatalogProduct => e
            unknown_product(res, e)
          rescue StandardError
            Support.send_error(res, 500, 'order.error.createFailed', 'Failed to create order')
          end

          def unknown_product(res, error)
            Logger.warn('Order rejected because a catalog product was unavailable', { error: })
            Support.send_error(res, 400, 'order.error.unknownProduct',
                               'One or more items reference a product that is not available in the catalog')
          end

          def validate_create_payload(input, res)
            items = input['items']
            unless items.is_a?(Array) && !items.empty?
              return fail_order(res, 'order.error.itemsRequired',
                                'At least one item is required')
            end
            return fail_order(res, 'order.error.invalidItem', invalid_item_msg) unless items.all? { |i| valid_item?(i) }

            extract_amounts(input, res)
          end

          def invalid_item_msg
            'Each item must have productId, name, a non-negative price, and an integer quantity >= 1'
          end

          def valid_item?(raw)
            return false unless raw.is_a?(Hash)

            item = raw.transform_keys(&:to_s)
            item.values_at('productId', 'name').none? { |value| value.to_s.empty? } &&
              !Amounts.order_cents(item['price']).nil? && valid_quantity?(item['quantity'])
          end

          def valid_quantity?(qty) = qty.is_a?(Numeric) && qty.finite? && qty == qty.to_i && qty.between?(1, MAX_INT32)

          def extract_amounts(input, res)
            discount = Amounts.order_cents(input.fetch('discount', 0))
            tax = Amounts.order_cents(input.fetch('tax', 0))
            shipping = Amounts.order_cents(input.fetch('shipping', 0))
            return { discount:, tax:, shipping: } if discount && tax && shipping

            fail_order(res, 'order.error.invalidAmounts', 'discount, tax, and shipping must be non-negative')
          end

          def fail_order(res, key, msg)
            Support.send_error(res, 400, key, msg)
            nil
          end

          def execute_create(uid, input, amounts, res)
            items = input['items'].map { |i| i.transform_keys(&:to_s) }
            priced = build_priced_items(items, Catalog.resolve_server_unit_prices(items))
            totals = order_totals(priced, amounts)
            return invalid_total(res) unless totals

            order_row, item_rows = persist_new_order(uid, input, priced, totals)
            res.status(201).json(Utilities.assemble_order(order_row, item_rows))
          end

          def order_totals(priced, amounts)
            subtotal = Utilities.compute_subtotal(priced)
            total = subtotal - amounts[:discount] + amounts[:tax] + amounts[:shipping]
            amounts.merge(subtotal:, total:) unless out_of_range?(subtotal, total)
          end

          def invalid_total(res)
            res.status(400).json({ 'error' => 'The order amounts exceed the supported range',
                                   'errorKey' => 'order.error.invalidAmounts' })
          end

          def out_of_range?(subtotal, total) = subtotal > MAX_ORDER_CENTS || total.abs > MAX_ORDER_CENTS

          def build_priced_items(items, server_prices)
            items.each_with_index.map do |item, idx|
              unit = server_prices ? server_prices[idx] : item['price']
              item.merge('price' => Amounts.order_cents(unit))
            end
          end

          def persist_new_order(uid, input, priced, totals)
            Persistence.with_order_transaction do
              order_row = Database.create(ORDERS_TABLE, order_attrs(uid, input, totals))[:data]
              item_rows = persist_order_items(order_row['id'], priced)
              Database.create(ORDER_EVENTS_TABLE, { orderId: order_row['id'], status: 'pending',
                                                    metadata: nil, createdAt: order_row['createdAt'] })
              [order_row, item_rows]
            end
          end

          def order_attrs(uid, input, totals)
            amounts = totals.transform_values { |cents| Support.js_num(cents / 100.0) }
            amounts.merge(userId: uid, status: 'pending', paymentId: input['paymentId'], notes: input['notes'],
                          shippingAddress: serialize_address(input['shippingAddress']),
                          billingAddress: serialize_address(input['billingAddress']))
          end

          def serialize_address(value)
            JSON.generate(value) if value
          end

          def persist_order_items(order_id, priced)
            priced.each_with_index.map do |item, pos|
              Database.create(ORDER_ITEMS_TABLE, {
                                orderId: order_id, productId: item['productId'], variantId: item['variantId'],
                                name: item['name'], price: Support.js_num(item['price'] / 100.0),
                                quantity: item['quantity'], image: item['image'], position: pos
                              })[:data]
            end
          end
        end

        # Catalog-backed prices for order items.
        module Catalog
          module_function

          def resolve_server_unit_prices(items)
            caches = { products: {}, variants: {} }
            resolved = []
            missing = []
            items.each do |item|
              outcome = resolve_item_price(item, caches)
              return nil if outcome == :no_catalog

              outcome.nil? ? missing << item['productId'] : resolved << outcome
            end
            raise UnknownCatalogProduct, "Missing catalog product(s): #{missing.uniq.join(', ')}" unless missing.empty?

            resolved
          end

          def resolve_item_price(item, caches)
            product = lookup_product(item['productId'], caches[:products])
            return :no_catalog if product == :no_catalog
            return nil if product.nil? || product['deletedAt']

            unit_price = lookup_variant_price(item, caches[:variants])
            catalog_price(unit_price.nil? ? product['price'] : unit_price)
          end

          def lookup_product(product_id, cache)
            return cache[product_id] if cache.key?(product_id)

            cache[product_id] = Database.find_one('products', [{ field: 'id', operator: '=', value: product_id }])
          rescue StandardError => e
            return :no_catalog if missing_catalog_table?(e)
            return cache[product_id] = nil if invalid_uuid_err?(e)

            raise
          end

          def lookup_variant_price(item, cache)
            return nil unless item['variantId']

            key = JSON.generate([item['productId'], item['variantId']])
            variant = fetch_variant(item, key, cache)
            variant&.[]('price')
          end

          def fetch_variant(item, key, cache)
            return cache[key] if cache.key?(key)

            where = [{ field: 'id', operator: '=', value: item['variantId'] },
                     { field: 'productId', operator: '=', value: item['productId'] }]
            cache[key] = Database.find_one('product_variants', where)
          rescue StandardError => e
            return cache[key] = nil if missing_catalog_table?(e) || invalid_uuid_err?(e)

            raise
          end

          def catalog_price(value)
            amount = value.is_a?(String) && /\A\d+(?:\.\d+)?\z/.match?(value) ? Float(value) : value
            cents = Amounts.order_cents(amount)
            cents ? cents / 100.0 : nil
          end

          def missing_catalog_table?(err)
            err.message.to_s.match?(/no such table|relation "(?:products|product_variants)" does not exist/i)
          end

          def invalid_uuid_err?(err)
            err.respond_to?(:result) && err.result&.result_error_field(PG::PG_DIAG_SQLSTATE) == '22P02'
          end
        end
      end
    end
  end
end
