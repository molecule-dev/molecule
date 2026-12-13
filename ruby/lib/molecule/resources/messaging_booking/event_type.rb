# frozen_string_literal: true

require_relative 'event_type/mount'

module Molecule
  module Resources
    module MessagingBooking
      # Scheduling catalog matching @molecule/api-resource-event-type.
      module EventType
        module_function

        def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)
        def mount_event_type_routes(router, prefix: '') = Mount.routes(router, prefix:)
        def create_event_type_router = mount_event_type_routes(Router.new)
      end
    end
  end
end
