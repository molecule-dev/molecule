# frozen_string_literal: true

require_relative 'meeting/mount'

module Molecule
  module Resources
    module MessagingBooking
      # Meeting and action item resource matching @molecule/api-resource-meeting.
      module Meeting
        module_function

        def prepare(db = nil) = Support.apply_schema(SCHEMA_SQL, db)
        def mount_meeting_routes(router, prefix: '') = Mount.routes(router, prefix:)
        def create_meeting_router = mount_meeting_routes(Router.new)
      end
    end
  end
end
