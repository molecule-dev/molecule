# frozen_string_literal: true

require_relative 'router'
require_relative 'booking/handlers'
require_relative 'booking/lifecycle'

module Molecule
  module Resources
    module MessagingBooking
      # Booking resource matching @molecule/api-resource-booking.
      module Booking
        ROUTES = [
          ['get', '/bookings/availability/:resourceType/:resourceId', 'checkAvailability'],
          ['post', '/bookings', 'book'], ['get', '/bookings', 'getBookings'], ['get', '/bookings/:id', 'getById'],
          ['post', '/bookings/:id/cancel', 'cancel'], ['put', '/bookings/:id/reschedule', 'reschedule'],
          ['post', '/bookings/:id/confirm', 'confirm'], ['post', '/bookings/:id/complete', 'complete']
        ].map do |method, path, handler|
          { method:, path:, handler:, middlewares: ['authenticate'] }
        end.freeze

        module_function

        def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)
        def mount_routes(router = Router.new) = router.mount_declarative(ROUTES, request_handler_map)

        def request_handler_map
          { 'authenticate' => Access.method(:authenticate), 'book' => Handlers.method(:book),
            'getById' => Handlers.method(:get_by_id), 'getBookings' => Handlers.method(:get_bookings),
            'checkAvailability' => Handlers.method(:check_availability), 'cancel' => Lifecycle.method(:cancel),
            'reschedule' => Lifecycle.method(:reschedule), 'confirm' => Lifecycle.method(:confirm),
            'complete' => Lifecycle.method(:complete) }
        end
      end
    end
  end
end
