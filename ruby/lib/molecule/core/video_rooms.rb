# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-video-rooms.
  module VideoRooms
    extend Core

    bond_type 'video-rooms',
              error: "Video rooms provider not configured. Bond one first using bond('video-rooms', provider)."

    def self.create_room(options = {})
      provider.create_room(options)
    end

    def self.delete_room(name)
      provider.delete_room(name)
    end

    def self.get_room(name)
      provider.get_room(name)
    end

    def self.create_meeting_token(room_name, options = nil)
      provider.create_meeting_token(room_name, options)
    end

    def self.list_recordings(room_name)
      provider.list_recordings(room_name)
    end
  end
end
