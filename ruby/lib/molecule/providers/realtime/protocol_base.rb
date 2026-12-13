# frozen_string_literal: true

require_relative '../../bond'

module Molecule
  module Providers
    module Realtime
      # Shared room-management, join-guard, and port-resolution helpers for realtime providers.
      module ProtocolBase
        module_function

        def extract_room(payload)
          return nil unless payload.is_a?(Hash)

          room = payload[:room] || payload['room']
          room.is_a?(String) && !room.empty? ? room : nil
        end

        def resolve_port(config_port, env_key)
          return config_port unless config_port.nil?

          env_val = parse_port(ENV.fetch(env_key, nil))
          return env_val if env_val

          api_val = parse_port(ENV.fetch('PORT', nil))
          api_val ? api_val + 1000 : 3000
        end

        def parse_port(raw)
          return nil if raw.to_s.empty?

          num = Integer(raw, 10, exception: false)
          num if num&.positive?
        end

        def evaluate_join_guards(guards, request)
          guards.each do |guard|
            verdict = run_single_guard(guard, request)
            return verdict unless verdict[:allowed]
          end
          { allowed: true }
        end

        def run_single_guard(guard, request)
          guard.call(request) ? { allowed: true } : { allowed: false, reason: 'denied' }
        rescue StandardError => e
          Bond.logger.warn(
            "Realtime join guard threw for room \"#{request[:room]}\" " \
            "(client \"#{request[:clientId]}\") — denying join",
            { error: e }
          )
          { allowed: false, reason: 'guard error' }
        end

        def valid_room_send?(payload)
          return false unless payload.is_a?(Hash)

          room = payload[:room] || payload['room']
          event = payload[:event] || payload['event']
          room.is_a?(String) && !room.empty? && event.is_a?(String) && !event.empty?
        end

        def unpack_room_send(payload)
          p = payload.transform_keys(&:to_sym)
          [p[:room], p[:event], p[:data]]
        end
      end

      # Tracks managed rooms (`room_N`) and protocol rooms (client-joined by name).
      class RoomRegistry
        attr_reader :managed, :protocol

        def initialize
          @managed = {}
          @protocol = {}
          @counter = 0
        end

        def create_room(name, options = {})
          @counter += 1
          id = "room_#{@counter}"
          opts = (options || {}).transform_keys(&:to_sym)
          room = { id:, name:, clients: [] }
          room[:metadata] = opts[:metadata] unless opts[:metadata].nil?
          @managed[id] = { room:, options: opts, presence: {} }
          room.dup
        end

        def join_managed(room_id, client_id, check_member_first: false)
          state = fetch_managed!(room_id)
          return if check_member_first && state[:room][:clients].include?(client_id)

          check_capacity!(room_id, state)
          return if state[:room][:clients].include?(client_id)

          state[:room][:clients] << client_id
          state[:presence][client_id] = { clientId: client_id, joinedAt: Time.now.utc }
        end

        def leave_managed?(room_id, client_id)
          state = fetch_managed!(room_id)
          return false unless state[:room][:clients].delete(client_id)

          state[:presence].delete(client_id)
          @managed.delete(room_id) if state[:room][:clients].empty? && !state[:options][:persistent]
          true
        end
        alias leave_managed leave_managed?

        def remove_from_all_managed(client_id, prune_empty: false)
          pruned = []
          @managed.each do |room_id, state|
            next unless state[:room][:clients].delete(client_id)

            state[:presence].delete(client_id)
            pruned << room_id if prune_empty && state[:room][:clients].empty? && !state[:options][:persistent]
          end
          pruned.each { |room_id| @managed.delete(room_id) }
        end

        def join_protocol?(room, client_id)
          members = (@protocol[room] ||= {})
          return false if members.key?(client_id)

          members[client_id] = { clientId: client_id, joinedAt: Time.now.utc }
          true
        end
        alias join_protocol join_protocol?

        def leave_protocol?(room, client_id)
          members = @protocol[room]
          return false unless members

          removed = !members.delete(client_id).nil?
          @protocol.delete(room) if members.empty?
          removed
        end
        alias leave_protocol leave_protocol?

        def protocol_presence_payload(room)
          members = @protocol[room]
          list = members ? members.values.map { |p| { clientId: p[:clientId] } } : []
          { room:, presence: list }
        end

        def presence_for(room_id)
          return @managed[room_id][:presence].values if @managed.key?(room_id)
          return @protocol[room_id].values if @protocol.key?(room_id)

          raise "Room \"#{room_id}\" does not exist"
        end

        def all_rooms
          managed_list = @managed.values.map { |s| s[:room].merge(clients: s[:room][:clients].dup) }
          protocol_list = @protocol.map { |name, members| { id: name, name:, clients: members.keys } }
          managed_list + protocol_list
        end

        def clear
          @managed.clear
          @protocol.clear
        end

        private

        def fetch_managed!(room_id)
          @managed[room_id] || raise("Room \"#{room_id}\" does not exist")
        end

        def check_capacity!(room_id, state)
          max = state[:options][:maxClients] || state[:options][:max_clients]
          return unless max && state[:room][:clients].length >= max

          raise "Room \"#{room_id}\" is full (max #{max})"
        end
      end
    end
  end
end
