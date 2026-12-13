# frozen_string_literal: true

require_relative 'handlers'

module Molecule
  module Resources
    module Commerce
      module Product
        # HTTP handlers for product variant sub-resources.
        module VariantHandlers
          module_function

          def list_variants(req, res)
            product_id = req.param('id')
            return unless Handlers.find_active_product(product_id, res)

            rows = Database.find_many(VARIANTS_TABLE, where: [{ field: 'productId', operator: '=', value: product_id }],
                                                      orderBy: [{ field: 'createdAt', direction: 'asc' }])
            res.json(rows.map { |r| Authorizers.normalize_price(r) })
          rescue StandardError
            Support.send_error(res, 500, 'product.error.listVariantsFailed', 'Failed to list product variants')
          end

          def create_variant(req, res)
            return unless Authorizers.assert_admin?(res)

            product_id = req.param('id')
            input = Support.normalize_hash(req.body)
            return unless Handlers.find_active_product(product_id, res)
            return missing_name(res) unless Validation.non_blank?(input['name'])

            row = Database.create(VARIANTS_TABLE, variant_attrs(product_id, input))[:data]
            res.status(201).json(Authorizers.normalize_price(row))
          rescue StandardError
            Support.send_error(res, 500, 'product.error.createVariantFailed', 'Failed to create product variant')
          end

          def missing_name(res)
            Support.send_error(res, 400, 'product.error.variantNameRequired', 'Variant name is required')
          end

          def variant_attrs(product_id, input)
            { productId: product_id, name: input['name'].strip, sku: input['sku'],
              price: input['price'], inventory: input['inventory'] }
          end
        end
      end
    end
  end
end
