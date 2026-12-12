# frozen_string_literal: true

require_relative '../../../utilities/slug'
require_relative 'authorizers'
require_relative 'schema'

module Molecule
  module Resources
    module Commerce
      module Product
        TABLE = 'products'
        VARIANTS_TABLE = 'product_variants'

        # HTTP handlers for product catalog CRUD endpoints.
        module Handlers
          module_function

          def create(req, res)
            return unless Authorizers.assert_admin?(res)

            input = Support.normalize_hash(req.body)
            return unless Validation.valid_input?(input, res, create: true)

            slug = resolve_unique_slug(input['name'], res)
            return unless slug

            row = Database.create(TABLE, build_create_attrs(input, slug))[:data]
            res.status(201).json(Authorizers.normalize_price(row))
          rescue StandardError
            Support.send_error(res, 500, 'product.error.createFailed', 'Failed to create product')
          end

          def list(req, res)
            res.json(product_page(req.query))
          rescue StandardError
            Support.send_error(res, 500, 'product.error.listFailed', 'Failed to list products')
          end

          def product_page(query)
            page = [1, Support.js_parse_int(query['page'], 1)].max
            per_page = Support.js_parse_int(query['perPage'], 20).clamp(1, 100)
            where = list_where(query['status'])
            rows = Database.find_many(TABLE, where:, orderBy: [{ field: 'createdAt', direction: 'desc' }],
                                             limit: per_page, offset: (page - 1) * per_page)
            { 'data' => rows.map { |row| Authorizers.normalize_price(row) }, 'page' => page, 'perPage' => per_page }
          end

          def list_where(status)
            where = [{ field: 'deletedAt', operator: 'is_null' }]
            where << { field: 'status', operator: '=', value: status } unless status.to_s.empty?
            where
          end

          def read(req, res)
            product = find_active_product(req.param('id'), res)
            res.json(Authorizers.normalize_price(product)) if product
          rescue StandardError
            Support.send_error(res, 500, 'product.error.readFailed', 'Failed to read product')
          end

          def update(req, res)
            return unless Authorizers.assert_admin?(res)

            input = Support.normalize_hash(req.body)
            return unless Validation.valid_input?(input, res)

            id = req.param('id')
            return unless find_active_product(id, res)

            row = Database.update_by_id(TABLE, id, build_update_attrs(input))[:data]
            res.json(Authorizers.normalize_price(row))
          rescue StandardError
            Support.send_error(res, 500, 'product.error.updateFailed', 'Failed to update product')
          end

          def del(req, res)
            return unless Authorizers.assert_admin?(res)

            id = req.param('id')
            return unless find_active_product(id, res)

            now = Support.iso_now
            Database.update_by_id(TABLE, id, { deletedAt: now, updatedAt: now })
            res.status(204).finish
          rescue StandardError
            Support.send_error(res, 500, 'product.error.deleteFailed', 'Failed to delete product')
          end

          def find_active_product(id, res)
            product = Database.find_by_id(TABLE, id)
            return product if product && !product['deletedAt']

            Support.send_error(res, 404, 'product.error.notFound', 'Product not found')
            nil
          end

          def resolve_unique_slug(name, res)
            if Slug.slugify(name, max_length: 255).empty?
              Support.send_error(res, 400, 'product.error.invalidName', 'Product name is invalid')
              return nil
            end
            Slug.unique_slug(name, max_length: 255) do |cand|
              !Database.find_one(TABLE, [{ field: 'slug', operator: '=', value: cand }]).nil?
            end
          end

          def build_create_attrs(input, slug)
            {
              name: input['name'].strip, slug:, description: input['description'], price: input['price'],
              currency: input['currency'] || 'USD', status: input['status'] || 'draft',
              imageUrl: input['imageUrl'], sku: input['sku'], inventory: input['inventory']
            }
          end

          def build_update_attrs(input)
            data = { 'updatedAt' => Support.iso_now }
            %w[name description price currency status imageUrl sku inventory].each do |k|
              data[k] = input[k] if input.key?(k)
            end
            data
          end
        end

        # Product name, price and inventory validation.
        module Validation
          module_function

          def valid_input?(input, res, create: false)
            if invalid_name?(input, create)
              return reject?(res, 'product.error.nameRequired', 'Product name is required')
            end
            if invalid_price?(input, create)
              return reject?(res, 'product.error.invalidPrice', 'A valid price is required')
            end
            return reject?(res, 'resource.error.badRequest', 'Bad request.') if invalid_inventory?(input)

            true
          end

          def invalid_name?(input, create) = (create || input.key?('name')) && !non_blank?(input['name'])

          def invalid_price?(input, create)
            (create || input.key?('price')) && !Authorizers.valid_price?(input['price'])
          end

          def invalid_inventory?(input)
            input.key?('inventory') && !Authorizers.valid_inventory?(input['inventory'])
          end

          def non_blank?(val) = val.is_a?(String) && !val.strip.empty?

          def reject?(res, key, msg)
            Support.send_error(res, 400, key, msg)
            false
          end
        end
      end
    end
  end
end
