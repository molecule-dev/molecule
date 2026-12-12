# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-video-meetings.
  module VideoMeetings
    extend Core

    bond_type 'video-meetings',
              error: "Video meetings provider not configured. Bond one first using bond('video-meetings', provider)."

    def self.create_meeting(options, user_id = nil)
      provider.create_meeting(options, user_id)
    end

    def self.get_meeting(meeting_id)
      provider.get_meeting(meeting_id)
    end

    def self.update_meeting(meeting_id, patch)
      provider.update_meeting(meeting_id, patch)
    end

    def self.delete_meeting(meeting_id)
      provider.delete_meeting(meeting_id)
    end

    def self.list_meetings(user_id, options = nil)
      provider.list_meetings(user_id, options)
    end
  end
end
