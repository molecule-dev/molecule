# frozen_string_literal: true

require 'faye/websocket'

module Molecule
  # Connections are scoped to this process. Production deployments can install a shared presence provider.
  class Presence
    def initialize
      @rooms = {}
      @lock = Mutex.new
    end

    def call(env)
      request = Rack::Request.new(env)
      return [403, {}, []] unless allowed?(request)

      socket = Faye::WebSocket.new(env, nil, ping: 20, max_length: 4096)
      socket.on(:message) { |event| receive(socket, event.data) }
      socket.on(:close) { leave(socket) }
      socket.rack_response
    end

    private

    def allowed?(request)
      origin = request.get_header('HTTP_ORIGIN')
      return false unless origin && [request.base_url, ENV.fetch('APP_ORIGIN', nil)].include?(origin)

      cookie = Rails.env.production? ? '__Host-token' : 'token'
      claims = Bond.require(:jwt).verify(request.cookies[cookie].to_s)
      claims && Bond.require(:database).devices.exists?(id: claims['deviceId'], user_id: claims['userId'])
    end

    def receive(socket, raw)
      frame = JSON.parse(raw)
      return unless frame.is_a?(Hash) && frame['event'] == 'molecule:join'

      room = frame.dig('data', 'room')
      return socket.close(1008) unless room.is_a?(String) && room.match?(/\A[\w-]{1,128}\z/)

      join(socket, room)
    rescue JSON::ParserError, TypeError
      socket.close(1007)
    end

    def join(socket, room)
      @lock.synchronize do
        members = @rooms[room] ||= {}
        members[socket] ||= SecureRandom.uuid
        socket.send(JSON.generate(event: 'molecule:joined', data: { room: }))
        broadcast(room, members)
      end
    end

    def leave(socket)
      @lock.synchronize do
        @rooms.delete_if do |room, members|
          broadcast(room, members) if members.delete(socket)
          members.empty?
        end
      end
    end

    def broadcast(room, members)
      frame = JSON.generate(event: 'molecule:presence', data: { room:, presence: members.values })
      members.each_key { |socket| socket.send(frame) }
    end
  end
end
