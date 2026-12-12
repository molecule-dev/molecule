# frozen_string_literal: true

require 'time'
require_relative '../database'
require_relative '../core/realtime'

module Molecule
  # Persist membership separately from the transient transport connection.
  module RealtimeRooms
    ROOMS = 'realtime_rooms'
    MEMBERS = 'realtime_room_members'

    class RoomError < StandardError; end
    class RoomNotFoundError < RoomError; end
    class InvalidJoinCodeError < RoomError; end
    class RoomCapacityExceededError < RoomError; end
    class UnauthorizedRoomActionError < RoomError; end

    class << self
      def create_room(kind:, owner_id:, capacity: nil, join_code: nil, **options)
        id = options[:id]
        raise ArgumentError, "Room capacity must be >= 1, got #{capacity}" if capacity && capacity < 1

        now = Time.now.utc.iso8601(3)
        attrs = { kind:, owner_id:, capacity:, join_code:,
                  is_public: join_code.to_s.empty? && options.fetch(:is_public, true),
                  created_at: now }
        attrs[:id] = id if id
        row = insert_room(attrs)
        add_member(row['id'], owner_id, 'host', now)
        room(row)
      end

      def close_room(id)
        Database.delete_many(MEMBERS, where(room_id: id))
        Database.delete_many(ROOMS, where(id:))
        nil
      end

      def join_room(id, user, code = nil)
        row = Database.find_one(ROOMS, where(id:))
        raise RoomNotFoundError, "Room not found: #{id}" unless row

        verify_code(row, code)
        existing = membership(id, user)
        return member(existing) if existing

        check_space(id, row['capacity'])
        add_member(id, user, 'guest', Time.now.utc.iso8601(3))
      end

      def leave_room(id, user)
        Database.delete_many(MEMBERS, where(room_id: id, user_id: user))
        nil
      end

      def list_members(id)
        order = [{ field: 'joined_at', direction: 'asc' }]
        Database.find_many(MEMBERS, where: where(room_id: id), orderBy: order).map { |row| member(row) }
      end

      def assert_can_act(id, user, role = nil)
        row = membership(id, user)
        return member(row) if row && (role != 'host' || row['role'] == 'host')

        reason = role ? "not authorised as #{role} on" : 'not a member of'
        raise UnauthorizedRoomActionError, "User #{user} is #{reason} room #{id}"
      end

      private

      def where(**pairs)
        pairs.map { |key, value| { field: key.to_s, operator: '=', value: } }
      end

      def insert_room(attrs)
        row = Database.create(ROOMS, attrs)[:data]
        return row if row

        id = attrs[:id]
        raise 'createRoom: DataStore did not return inserted row and no `id` was supplied' unless id

        Database.find_one(ROOMS, where(id:)) || raise("createRoom: insert succeeded but row #{id} not found")
      end

      def verify_code(row, code)
        expected = row['join_code']
        return if expected.to_s.empty? || expected == code

        raise InvalidJoinCodeError, "Invalid join code for room #{row['id']}"
      end

      def check_space(id, capacity)
        return unless capacity && Database.count(MEMBERS, where(room_id: id)) >= capacity

        raise RoomCapacityExceededError, "Room #{id} is at capacity (#{capacity})"
      end

      def membership(id, user)
        Database.find_one(MEMBERS, where(room_id: id, user_id: user))
      end

      def add_member(id, user, role, time)
        attrs = { room_id: id, user_id: user, role:, joined_at: time }
        Database.create(MEMBERS, attrs)
        member(attrs.transform_keys(&:to_s))
      end

      def room(row)
        { id: row['id'], kind: row['kind'], ownerId: row['owner_id'], capacity: row['capacity'],
          joinCode: row['join_code'], isPublic: ![0, false, nil].include?(row['is_public']),
          createdAt: Time.parse(row['created_at'].to_s) }.compact
      end

      def member(row)
        { roomId: row['room_id'], userId: row['user_id'], role: row['role'],
          joinedAt: Time.parse(row['joined_at'].to_s) }
      end
    end
  end

  # Subscription state is process-local, while the transport fans out between processes.
  module RoomEvents
    @lock = Mutex.new
    @listeners = {}

    def self.channel_for(id) = "realtime-rooms:#{id}"

    def self.broadcast(id, kind:, payload:, sent_at: Time.now.utc)
      Realtime.broadcast(channel_for(id), kind, { roomId: id, payload:, sentAt: sent_at.getutc.iso8601(3) })
      { roomId: id, kind:, payload:, sentAt: sent_at }
    end

    def self.subscribe(id, &handler)
      channel = channel_for(id)
      @lock.synchronize { (@listeners[channel] ||= Set.new).add(handler) }
      active = true
      lambda do
        @lock.synchronize do
          next unless active

          active = false
          @listeners.delete(channel) if @listeners[channel]&.delete(handler)&.empty?
        end
      end
    end

    def self.dispatch(channel, _client, kind, data)
      handlers = @lock.synchronize { @listeners[channel]&.to_a }
      return if handlers.nil?

      event = normalize(channel, kind, data)
      handlers.each { |handler| handler.call(event) }
    end

    def self.normalize(channel, kind, data)
      fields = data.is_a?(Hash) ? data.transform_keys(&:to_sym) : {}
      sent = fields[:sentAt] || Time.now.utc
      { roomId: channel.delete_prefix('realtime-rooms:'), kind:, payload: fields.fetch(:payload, data),
        sentAt: sent.is_a?(String) ? Time.parse(sent) : sent }
    end

    Realtime.on_message(&method(:dispatch))
  end

  # Facade over the process-local subscription registry.
  module RealtimeRooms
    def self.channel_for(id) = RoomEvents.channel_for(id)
    def self.broadcast(id, **) = RoomEvents.broadcast(id, **)
    def self.subscribe(id, &) = RoomEvents.subscribe(id, &)
  end
end
