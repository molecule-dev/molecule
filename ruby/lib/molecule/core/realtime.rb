# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Handlers declared before the transport is registered are attached once, in registration order by type.
  module Realtime
    extend Core

    bond_type 'realtime', error: "Realtime provider not configured. Bond one first using bond('realtime', provider)."
    @lock = Mutex.new
    @pending = { on_connection: [], on_disconnection: [], on_message: [], on_join_request: [] }

    def self.provider=(transport)
      pending = @lock.synchronize do
        super
        @pending.transform_values { |queue| queue.shift(queue.length) }
      end
      pending.each { |method, handlers| handlers.each { |handler| attach(transport, method, handler) } }
    end

    def self.attach(transport, method, handler)
      if method == :on_join_request && !transport.respond_to?(method)
        Bond.logger.warn('Realtime provider does not implement onJoinRequest — a registered join guard cannot be ' \
                         'enforced. If the transport supports client-initiated room joins they will be ' \
                         'default-allowed.')
      else
        transport.public_send(method, handler)
      end
      nil
    end

    def self.register(method, handler)
      transport = @lock.synchronize do
        current = Bond.get(:realtime)
        @pending.fetch(method) << handler unless current
        current
      end
      attach(transport, method, handler) if transport
    end

    class << self
      def on_connection(handler = nil, &block) = register(:on_connection, handler || block)
      def on_disconnection(handler = nil, &block) = register(:on_disconnection, handler || block)
      def on_message(handler = nil, &block) = register(:on_message, handler || block)
      def on_join_request(handler = nil, &block) = register(:on_join_request, handler || block)
      alias register_connection on_connection
      alias register_disconnection on_disconnection
      alias register_message on_message
      alias register_join_guard on_join_request

      def create_room(name, options = nil) = provider.create_room(name, options)
      def join_room(room, client) = provider.join_room(room, client)
      def leave_room(room, client) = provider.leave_room(room, client)
      def broadcast(room, event, data) = provider.broadcast(room, event, data)
      def send_to(client, event, data) = provider.send_to(client, event, data)
      def get_presence(room) = provider.get_presence(room)
      def rooms = provider.get_rooms
      def close = provider.close
    end
  end
end
