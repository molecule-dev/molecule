# frozen_string_literal: true

require_relative 'thread'
require_relative 'message'
require_relative 'review'
require_relative 'event_type'
require_relative 'meeting'
require_relative 'booking'
require_relative 'property'

module Molecule
  module Resources
    module MessagingBooking
      # Central registry for all seven messaging and booking resources.
      module Registry
        RESOURCES = [Thread, Message, Review, EventType, Meeting, Booking, Property].freeze
        DECLARATIVE = [Thread, Message, Review, Booking, Property].freeze

        module_function

        def prepare_all(db = nil) = RESOURCES.each { |resource| resource.prepare(db) }

        def build_declarative_router(resource, handler_map = resource.request_handler_map)
          Router.new.mount_declarative(resource::ROUTES, handler_map)
        end

        def mount_all(router = Router.new, event_type_prefix: '/event-types', meeting_prefix: '/meetings')
          DECLARATIVE.each { |resource| router.mount_declarative(resource::ROUTES, resource.request_handler_map) }
          EventType.mount_event_type_routes(router, prefix: event_type_prefix)
          Meeting.mount_meeting_routes(router, prefix: meeting_prefix)
          router
        end

        def mount_rails_routes(mapper)
          DECLARATIVE.each do |resource|
            app = build_declarative_router(resource)
            resource::ROUTES.each { |route| mapper.match route[:path], via: [route[:method].to_sym], to: app }
          end
          mapper.mount EventType.create_event_type_router => '/event-types'
          mapper.mount Meeting.create_meeting_router => '/meetings'
        end
      end
    end
  end
end
