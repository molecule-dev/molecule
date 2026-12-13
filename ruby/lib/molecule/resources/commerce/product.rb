# frozen_string_literal: true

require_relative 'product/variant_handlers'

module Molecule
  module Resources
    module Commerce
      # Ruby port of @molecule/api-resource-product (1.0.11).
      module Product
        ROUTES = [
          { method: 'post', path: '/products', handler: 'create', middlewares: ['requireAdmin'] },
          { method: 'get', path: '/products', handler: 'list' },
          { method: 'get', path: '/products/:id', handler: 'read' },
          { method: 'patch', path: '/products/:id', handler: 'update', middlewares: ['requireAdmin'] },
          { method: 'delete', path: '/products/:id', handler: 'del', middlewares: ['requireAdmin'] },
          { method: 'get', path: '/products/:id/variants', handler: 'listVariants' },
          { method: 'post', path: '/products/:id/variants', handler: 'createVariant', middlewares: ['requireAdmin'] }
        ].freeze

        class << self
          def prepare(db = nil)
            Support.register_locales('@molecule/api-locales-product')
            Support.apply_schema(SCHEMA_SQL, db)
          end

          def request_handler_map
            {
              'create' => Handlers.method(:create), 'createVariant' => VariantHandlers.method(:create_variant),
              'list' => Handlers.method(:list), 'listVariants' => VariantHandlers.method(:list_variants),
              'read' => Handlers.method(:read), 'update' => Handlers.method(:update),
              'del' => Handlers.method(:del), 'requireAdmin' => Authorizers.require_admin
            }
          end
        end
      end
    end
  end
end
