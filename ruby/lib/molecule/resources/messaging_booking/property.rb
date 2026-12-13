# frozen_string_literal: true

require_relative 'router'
require_relative 'property/handlers'
require_relative 'property/related_handlers'

module Molecule
  module Resources
    module MessagingBooking
      # Property catalog and related resources matching @molecule/api-resource-property.
      module Property
        ROUTES = [
          { method: 'post', path: '/properties', handler: 'create', middlewares: ['authenticate'] },
          { method: 'get', path: '/properties', handler: 'list' },
          { method: 'get', path: '/properties/:id', handler: 'read' },
          { method: 'patch', path: '/properties/:id', handler: 'update', middlewares: ['authenticate'] },
          { method: 'delete', path: '/properties/:id', handler: 'del', middlewares: ['authenticate'] },
          { method: 'get', path: '/properties/:id/units', handler: 'listUnits' },
          { method: 'post', path: '/properties/:id/units', handler: 'createUnit', middlewares: ['authenticate'] },
          { method: 'get', path: '/properties/:id/photos', handler: 'listPhotos' },
          { method: 'post', path: '/properties/:id/photos', handler: 'createPhoto', middlewares: ['authenticate'] },
          { method: 'get', path: '/properties/:id/amenities', handler: 'listAmenities' },
          { method: 'post', path: '/properties/:id/amenities', handler: 'createAmenity', middlewares: ['authenticate'] }
        ].freeze

        module_function

        def prepare(db = nil)
          Support.register_locales('@molecule/api-locales-property')
          Support.apply_schema(SCHEMA_SQL, db)
          prepare_owner_column(db)
          Support.apply_schema(RELATED_SCHEMA_SQL, db)
        end

        def prepare_owner_column(db)
          Support.apply_schema(OWNER_MIGRATION, db)
        rescue StandardError => e
          raise unless e.message.match?(/duplicate column|already exists/i)

          # A new or previously migrated SQLite table already has this column.
        end

        def mount_routes(router = Router.new) = router.mount_declarative(ROUTES, request_handler_map)

        def request_handler_map
          %w[create list read update del].to_h { |name| [name, Handlers.method(name)] }.merge(related_handler_map)
        end

        def related_handler_map
          { 'listUnits' => RelatedHandlers.method(:list_units), 'createUnit' => RelatedHandlers.method(:create_unit),
            'listPhotos' => RelatedHandlers.method(:list_photos),
            'createPhoto' => RelatedHandlers.method(:create_photo),
            'listAmenities' => RelatedHandlers.method(:list_amenities),
            'createAmenity' => RelatedHandlers.method(:create_amenity) }
        end
      end
    end
  end
end
