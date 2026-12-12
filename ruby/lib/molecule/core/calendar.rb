# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-calendar.
  module Calendar
    extend Core

    bond_type 'calendar', error: 'Calendar provider not configured. Call setProvider() first.', required: false
    optional_provider

    def self.list_calendars(credentials)
      provider.list_calendars(credentials)
    end

    def self.list_events(credentials, calendar_id, options)
      provider.list_events(credentials, calendar_id, options)
    end

    def self.create_event(credentials, calendar_id, event)
      provider.create_event(credentials, calendar_id, event)
    end

    def self.update_event(credentials, calendar_id, event_id, updates)
      provider.update_event(credentials, calendar_id, event_id, updates)
    end

    def self.delete_event(credentials, calendar_id, event_id)
      provider.delete_event(credentials, calendar_id, event_id)
    end

    def self.find_free_slots(credentials, calendar_ids, options)
      provider.find_free_slots(credentials, calendar_ids, options)
    end
  end
end
