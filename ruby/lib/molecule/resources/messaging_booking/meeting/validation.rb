# frozen_string_literal: true

require_relative '../validator'

module Molecule
  module Resources
    module MessagingBooking
      module Meeting
        # Meeting and action-item request schemas.
        module Validation
          STATUSES = %w[scheduled in_progress completed cancelled].freeze

          module_function

          def parse_meeting(raw, update: false)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('title', required: !update, min: 1, max: 255)
            parser.str('description', nullable: true, max: 2000)
            parse_recording_fields(parser) if update
            parser.str('scheduled_at', nullable: true, date_string: true)
            parser.array('attendees', &method(:parse_attendee))
            parser.result
          end

          def parse_recording_fields(parser)
            parser.enum('status', STATUSES)
            %w[started_at ended_at].each { |field| parser.str(field, nullable: true, date_string: true) }
            parser.str('recording_url', nullable: true, url: true)
            %w[transcript summary].each { |field| parser.str(field, nullable: true) }
          end

          def parse_attendee(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('name', required: true, min: 1)
            parser.str('email', email: true)
            parser.result
          end

          def parse_action_item(raw, update: false)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.str('description', required: !update, min: 1, max: 2000)
            parser.str('assignee', nullable: true)
            parser.str('due_date', nullable: true, date_string: true)
            parser.str('source_excerpt', nullable: true)
            parser.bool('is_completed') if update
            parser.result
          end
        end
      end
    end
  end
end
