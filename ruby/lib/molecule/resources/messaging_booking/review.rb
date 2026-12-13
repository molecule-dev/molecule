# frozen_string_literal: true

require_relative 'router'
require_relative 'review/handlers'

module Molecule
  module Resources
    module MessagingBooking
      # Review and helpful-vote resource matching @molecule/api-resource-review.
      module Review
        ROUTES = [
          { method: 'post', path: '/:resourceType/:resourceId/reviews', handler: 'create',
            middlewares: ['authenticate'] },
          { method: 'get', path: '/:resourceType/:resourceId/reviews', handler: 'list' },
          { method: 'get', path: '/:resourceType/:resourceId/reviews/rating', handler: 'averageRating' },
          { method: 'get', path: '/reviews/:reviewId', handler: 'read' },
          { method: 'put', path: '/reviews/:reviewId', handler: 'update', middlewares: ['authenticate'] },
          { method: 'delete', path: '/reviews/:reviewId', handler: 'del', middlewares: ['authenticate'] },
          { method: 'post', path: '/reviews/:reviewId/helpful', handler: 'helpful', middlewares: ['authenticate'] }
        ].freeze

        module_function

        def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)
        def mount_routes(router = Router.new) = router.mount_declarative(ROUTES, request_handler_map)

        def request_handler_map
          %w[create list read update del helpful].to_h { |name| [name, Handlers.method(name)] }.merge(
            'authenticate' => Support.method(:authenticate), 'averageRating' => Handlers.method(:average_rating)
          )
        end
      end
    end
  end
end
