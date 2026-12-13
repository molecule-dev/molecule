# frozen_string_literal: true

require_relative '../support'
require_relative 'schema'

module Molecule
  module Resources
    module MessagingBooking
      module Meeting
        # Owner-scoped meeting persistence and derived duration.
        module Service
          TABLE = 'meetings'
          DEFAULTS = { 'description' => nil, 'scheduled_at' => nil, 'started_at' => nil, 'ended_at' => nil,
                       'duration_seconds' => 0, 'recording_url' => nil, 'transcript' => nil, 'summary' => nil,
                       'attendees' => [].freeze }.freeze

          module_function

          def list_meetings_for_owner(owner_id, status: nil, page: nil, limit: nil)
            where = Support.where(owner_id:)
            where.concat(Support.where(status:)) unless status.to_s.empty?
            limit = positive_integer(limit, 50).clamp(1, 200)
            offset = (positive_integer(page, 1) - 1) * limit
            data = Database.find_many(TABLE, where:, limit:, offset:, orderBy: Support.order(scheduled_at: :desc))
            { 'data' => data, 'total' => Database.count(TABLE, where) }
          end

          def positive_integer(value, fallback)
            parsed = Float(value, exception: false)
            parsed&.finite? && parsed >= 1 ? parsed.floor : fallback
          end

          def get_meeting_for_owner(id, owner) = Support.owned_row(TABLE, id, owner)

          def create_meeting_for_owner(owner, input)
            data = Support.normalize_hash(input)
            status = data['scheduled_at'].to_s.empty? ? 'completed' : 'scheduled'
            fields = data.slice('title', 'description', 'scheduled_at', 'attendees')
            Database.create(TABLE, DEFAULTS.merge(fields).merge('owner_id' => owner, 'status' => status))[:data]
          end

          def update_meeting_for_owner(id, owner, patch)
            existing = get_meeting_for_owner(id, owner)
            return unless existing

            updates = Support.normalize_hash(patch)
            duration = duration_seconds(existing, updates)
            updates['duration_seconds'] = duration if duration
            Database.update_by_id(TABLE, id, updates) unless updates.empty?
            Database.find_by_id(TABLE, id)
          end

          def duration_seconds(existing, patch)
            start = DateSupport.parse_js_time(patch['started_at'] || existing['started_at'])
            finish = DateSupport.parse_js_time(patch['ended_at'] || existing['ended_at'])
            (finish - start).round if start && finish && finish > start
          end

          def delete_meeting_for_owner?(id, owner)
            return false unless get_meeting_for_owner(id, owner)

            Database.delete_by_id(TABLE, id)
            true
          end

          class << self
            alias delete_meeting_for_owner delete_meeting_for_owner?
          end
        end

        # Action items scoped by meeting and meeting owner.
        module ActionItems
          TABLE = 'meeting_action_items'
          DEFAULTS = { 'assignee' => nil, 'due_date' => nil, 'source_excerpt' => nil, 'is_completed' => false }.freeze

          module_function

          def list_action_items(meeting_id, owner)
            return unless Service.get_meeting_for_owner(meeting_id, owner)

            Database.find_many(TABLE, where: Support.where(meeting_id:),
                                      orderBy: Support.order(created_at: :asc)).map { |row| normalize(row) }
          end

          def create_action_item(meeting_id, owner, data)
            return unless Service.get_meeting_for_owner(meeting_id, owner)

            fields = Support.normalize_hash(data).slice('description', 'assignee', 'due_date', 'source_excerpt')
            normalize(Database.create(TABLE, DEFAULTS.merge(fields).merge('meeting_id' => meeting_id))[:data])
          end

          def update_action_item(id, meeting_id, owner, patch)
            return unless owned_item(id, meeting_id, owner)

            Database.update_by_id(TABLE, id, patch) unless patch.empty?
            normalize(Database.find_by_id(TABLE, id))
          end

          def delete_action_item?(id, meeting_id, owner)
            return false unless owned_item(id, meeting_id, owner)

            Database.delete_by_id(TABLE, id)
            true
          end

          class << self
            alias delete_action_item delete_action_item?
          end

          def owned_item(id, meeting_id, owner)
            return unless Service.get_meeting_for_owner(meeting_id, owner)

            Support.owned_row(TABLE, id, meeting_id, 'meeting_id')
          end

          def normalize(row)
            due_date = row&.[]('due_date')
            due_date.respond_to?(:strftime) ? row.merge('due_date' => due_date.strftime('%Y-%m-%d')) : row
          end
        end
      end
    end
  end
end
