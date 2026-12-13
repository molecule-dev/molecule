# frozen_string_literal: true

require_relative '../support'
require_relative 'schema'

module Molecule
  module Resources
    module MessagingBooking
      module EventType
        # Owner-scoped catalog and availability rule persistence.
        module Service
          TABLE = 'event_types'
          RULES = 'availability_rules'
          DEFAULTS = {
            'description' => nil, 'duration_minutes' => 30, 'location_kind' => 'video', 'location_value' => nil,
            'buffer_before_minutes' => 0, 'buffer_after_minutes' => 0, 'min_notice_minutes' => 240,
            'max_per_day' => nil, 'requires_confirmation' => false, 'color' => nil, 'is_active' => true, 'position' => 0
          }.freeze

          module_function

          def list_event_types_for_owner(owner_id, include_inactive: false)
            where = Support.where(owner_id:)
            where.concat(Support.where(is_active: true)) unless include_inactive
            Database.find_many(TABLE, where:, orderBy: Support.order(position: :asc, created_at: :asc))
          end

          def get_event_type_by_slug(slug) = Database.find_one(TABLE, Support.where(slug:, is_active: true))
          def get_event_type_for_owner(id, owner_id) = Support.owned_row(TABLE, id, owner_id)

          def create_event_type_for_owner(owner_id, data)
            fields = Support.normalize_hash(data).slice(*DEFAULTS.keys, 'name', 'slug')
            Database.create(TABLE, DEFAULTS.merge(fields).merge('owner_id' => owner_id))[:data]
          end

          def update_event_type_for_owner(id, owner_id, patch)
            return unless get_event_type_for_owner(id, owner_id)

            Database.update_by_id(TABLE, id, patch) unless patch.empty?
            Database.find_by_id(TABLE, id)
          end

          def delete_event_type_for_owner?(id, owner_id)
            return false unless get_event_type_for_owner(id, owner_id)

            Database.delete_by_id(TABLE, id)
            true
          end

          class << self
            alias delete_event_type_for_owner delete_event_type_for_owner?
          end

          def list_availability_rules_for_user(user_id)
            Database.find_many(RULES, where: Support.where(user_id:),
                                      orderBy: Support.order(day_of_week: :asc, start_minute: :asc))
          end

          def set_availability_rules_for_user(user_id, rules)
            Support.transaction do
              Database.delete_many(RULES, Support.where(user_id:))
              rules.each { |rule| Database.create(RULES, rule.merge('user_id' => user_id)) }
              list_availability_rules_for_user(user_id)
            end
          end
        end

        # UTC availability slots with cadence derived from duration and buffers.
        module Slots
          module_function

          def generate_slots(date:, duration_minutes:, rules:, buffer_before_minutes: 0, buffer_after_minutes: 0)
            day = DateSupport.parse_js_time(date)
            cadence = duration_minutes + buffer_before_minutes + buffer_after_minutes
            return [] unless day && cadence.finite? && cadence.positive?

            rules.select { |rule| rule['day_of_week'] == day.wday }.flat_map do |rule|
              slots_for_rule(day, duration_minutes, cadence, rule)
            end
          end

          def slots_for_rule(day, duration, cadence, rule)
            rule.fetch('start_minute').step(rule.fetch('end_minute') - cadence, cadence).map do |minute|
              start = day + (minute * 60)
              { 'start' => DateSupport.iso_ms(start), 'end' => DateSupport.iso_ms(start + (duration * 60)),
                'available' => true }
            end
          end
        end
      end
    end
  end
end
