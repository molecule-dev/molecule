# frozen_string_literal: true

require_relative 'yjs_awareness'
require_relative 'yjs_crdt'

module Molecule
  module Providers
    module Realtime
      # Yjs CRDT realtime provider (@molecule/api-realtime-yjs).
      module Yjs
        YJS_UPDATE_EVENT = 'yjs:update'
        YJS_AWARENESS_EVENT = 'yjs:awareness'

        # Stable FNV-1a 32-bit unsigned hash matching JS clientIdToAwarenessId().
        def self.client_id_to_awareness_id(client_id)
          hash = 2_166_136_261
          client_id.to_s.encode(Encoding::UTF_16LE).unpack('v*').each do |code|
            hash = ((hash ^ code) * 16_777_619) & 0xFFFF_FFFF
          end
          hash
        end

        # Inbound/outbound Yjs sync, awareness tracking, and transport delivery helpers.
        module SyncHelpers
          private

          def default_room_id_gen
            counter = 0
            lambda do
              counter += 1
              "room_#{counter}"
            end
          end

          def fetch_room!(room_id)
            @rooms[room_id] || raise("Room \"#{room_id}\" does not exist")
          end

          def check_capacity!(room_id, state)
            max = state[:options][:maxClients] || state[:options][:max_clients]
            return unless max && state[:room][:clients].length >= max

            raise "Room \"#{room_id}\" is full (max #{max})"
          end

          def register_connected_client(client_id)
            return if @clients.key?(client_id)

            @clients[client_id] = {}
            @connection_handlers.each { |h| h.call(client_id) }
          end

          def send_initial_snapshots(room_id, client_id, state)
            deliver(roomId: room_id, clientId: client_id, event: YJS_UPDATE_EVENT,
                    data: state[:doc].encode_state_as_update)
            peers = state[:awareness].states.keys.reject { |id| id == state[:awareness].client_id }
            return if peers.empty?

            deliver(roomId: room_id, clientId: client_id, event: YJS_AWARENESS_EVENT,
                    data: state[:awareness].encode_update(peers))
          end

          def remove_departing_awareness(room_id, client_id, state)
            live = live_awareness_ids(state, client_id)
            state[:introduced_awareness_ids].delete(client_id)
            return if live.empty?

            state[:awareness].remove_states(live, client_id)
            broadcast_except(room_id, client_id, YJS_AWARENESS_EVENT, state[:awareness].encode_update(live))
          end

          def live_awareness_ids(state, client_id)
            ids = Set.new(state[:introduced_awareness_ids][client_id] || [])
            ids.add(Yjs.client_id_to_awareness_id(client_id))
            ids.select { |id| state[:awareness].states.key?(id) }
          end

          def prune_empty_room(room_id, state)
            return unless state[:room][:clients].empty? && !state[:options][:persistent]

            state[:awareness].destroy
            state[:doc].destroy
            @rooms.delete(room_id)
          end

          def apply_broadcast_crdt(state, event, data)
            if event == YJS_UPDATE_EVENT
              state[:doc].apply_update(ensure_binary!(data, YJS_UPDATE_EVENT), 'broadcast')
            elsif event == YJS_AWARENESS_EVENT
              state[:awareness].apply_update(ensure_binary!(data, YJS_AWARENESS_EVENT), 'broadcast')
            end
          end

          def route_inbound_event(state, msg)
            case msg[:event]
            when YJS_UPDATE_EVENT then apply_inbound_doc(state, msg)
            when YJS_AWARENESS_EVENT then apply_inbound_awareness(state, msg)
            else @message_handlers.each { |h| h.call(msg[:roomId], msg[:clientId], msg[:event], msg[:data]) }
            end
            nil
          end

          def apply_inbound_doc(state, msg)
            update = ensure_binary!(msg[:data], YJS_UPDATE_EVENT)
            state[:doc].apply_update(update, msg[:clientId])
            broadcast_except(msg[:roomId], msg[:clientId], YJS_UPDATE_EVENT, update)
          end

          def apply_inbound_awareness(state, msg)
            update = ensure_binary!(msg[:data], YJS_AWARENESS_EVENT)
            apply_tracked_awareness(state, msg[:clientId], update)
            broadcast_except(msg[:roomId], msg[:clientId], YJS_AWARENESS_EVENT, update)
          end

          def apply_tracked_awareness(state, client_id, update)
            touched = Set.new
            capture = ->(changes, _origin) { (changes[:added] + changes[:updated]).each { |id| touched.add(id) } }
            state[:awareness].once('update', &capture)
            state[:awareness].apply_update(update, client_id)
          ensure
            state[:awareness].off('update', capture)
            record_touched_ids(state, client_id, touched)
          end

          def record_touched_ids(state, client_id, touched)
            return if touched.empty?

            (state[:introduced_awareness_ids][client_id] ||= Set.new).merge(touched)
          end

          def resolve_awareness_state(state, client_id)
            introduced = state[:introduced_awareness_ids][client_id]
            introduced&.each do |id|
              found = state[:awareness].states[id]
              return found if found
            end
            state[:awareness].states[Yjs.client_id_to_awareness_id(client_id)]
          end

          def ensure_binary!(data, event)
            return data if data.is_a?(String) && data.encoding == Encoding::ASCII_8BIT

            raise ArgumentError, "Event \"#{event}\" requires Uint8Array data"
          end
        end

        # Outbound message delivery and room teardown helpers for Yjs::Provider.
        module DeliveryHelpers
          private

          def deliver(message)
            return @outbound_queue << message unless @transport

            if @transport.is_a?(Hash)
              (@transport[:send] || @transport['send']).call(message)
            elsif @transport.respond_to?(:call)
              @transport.call(message)
            else
              @transport.send_message(message)
            end
          end

          def broadcast_except(room_id, exclude_id, event, data)
            state = @rooms[room_id]
            return unless state

            state[:room][:clients].each do |cid|
              next if cid == exclude_id

              deliver(roomId: room_id, clientId: cid, event:, data:)
            end
          end

          def first_room_for(client_id)
            found = @rooms.find { |_, state| state[:room][:clients].include?(client_id) }
            found ? found.first : ''
          end

          def destroy_all_rooms
            @rooms.each_value do |state|
              state[:awareness].destroy
              state[:doc].destroy
            end
            @rooms.clear
          end
        end

        # Yjs RealtimeProvider + extras (apply_inbound, get_doc, get_awareness, pending).
        class Provider
          include SyncHelpers
          include DeliveryHelpers

          def initialize(config = {})
            cfg = config.transform_keys(&:to_sym)
            @transport = cfg[:transport]
            @room_id_gen = cfg[:generateRoomId] || cfg[:generate_room_id] || default_room_id_gen
            @rooms = {}
            @clients = {}
            @message_handlers = []
            @connection_handlers = []
            @disconnection_handlers = []
            @outbound_queue = []
          end

          def create_room(name, options = {})
            id = @room_id_gen.call
            opts = (options || {}).transform_keys(&:to_sym)
            doc = YDoc.new
            room = { id:, name:, clients: [] }
            room[:metadata] = opts[:metadata] unless opts[:metadata].nil?
            @rooms[id] = { room:, options: opts, doc:, awareness: YAwareness.new(doc),
                           presence: {}, introduced_awareness_ids: {} }
            room.dup
          end

          def join_room(room_id, client_id)
            state = fetch_room!(room_id)
            check_capacity!(room_id, state)
            return nil if state[:room][:clients].include?(client_id)

            register_connected_client(client_id)
            state[:room][:clients] << client_id
            state[:presence][client_id] = { clientId: client_id, joinedAt: Time.now.utc }
            send_initial_snapshots(room_id, client_id, state)
            nil
          end

          def leave_room(room_id, client_id)
            state = fetch_room!(room_id)
            return nil unless state[:room][:clients].delete(client_id)

            state[:presence].delete(client_id)
            remove_departing_awareness(room_id, client_id, state)
            prune_empty_room(room_id, state)
            nil
          end

          def broadcast(room_id, event, data)
            state = fetch_room!(room_id)
            apply_broadcast_crdt(state, event, data)
            state[:room][:clients].each { |cid| deliver(roomId: room_id, clientId: cid, event:, data:) }
            nil
          end

          def send_to(client_id, event, data)
            raise "Client \"#{client_id}\" is not connected" unless @clients.key?(client_id)

            deliver(roomId: first_room_for(client_id), clientId: client_id, event:, data:)
            nil
          end

          def on_message(handler = nil, &block) = @message_handlers << (handler || block)
          def on_connection(handler = nil, &block) = @connection_handlers << (handler || block)
          def on_disconnection(handler = nil, &block) = @disconnection_handlers << (handler || block)

          def get_presence(room_id)
            state = fetch_room!(room_id)
            state[:presence].map do |cid, info|
              aw = resolve_awareness_state(state, cid)
              meta = aw ? (info[:metadata] || {}).merge(awareness: aw) : info[:metadata]
              { clientId: info[:clientId], joinedAt: info[:joinedAt], metadata: meta }
            end
          end

          def rooms = @rooms.values.map { |s| s[:room].merge(clients: s[:room][:clients].dup) }
          alias get_rooms rooms

          def close
            destroy_all_rooms
            remaining = @clients.keys
            @clients.clear
            @message_handlers.clear
            remaining.each { |cid| @disconnection_handlers.each { |h| h.call(cid, 'close') } }
            [@connection_handlers, @disconnection_handlers, @outbound_queue].each(&:clear)
            nil
          end

          def apply_inbound(message)
            msg = message.transform_keys(&:to_sym)
            state = @rooms[msg[:roomId]]
            return nil unless state

            register_connected_client(msg[:clientId])
            route_inbound_event(state, msg)
          end

          def get_doc(room_id) = @rooms[room_id]&.fetch(:doc, nil)
          def get_awareness(room_id) = @rooms[room_id]&.fetch(:awareness, nil)
          def pending = @outbound_queue.shift(@outbound_queue.length)
        end

        def self.create_provider(config = {}) = Provider.new(config)
      end
    end
  end
end
