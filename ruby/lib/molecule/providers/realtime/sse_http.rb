# frozen_string_literal: true

require 'json'
require 'openssl'
require 'securerandom'
require 'uri'
require_relative '../../bond'
require_relative 'protocol_base'

module Molecule
  module Providers
    module Realtime
      module Sse
        MAX_BODY_BYTES = 1_048_576
        MAX_STREAM_BUFFER_BYTES = 1_048_576
        EVENT_NEWLINE_RE = /[\r\n]/

        # Handles SSE GET subscriptions, OPTIONS preflights, and query/header auth parsing.
        module GetHandler
          def handle_request(req, res)
            url = parse_request_url(req)
            return handle_unmatched_path(res) unless url.path == @path

            case req.method.to_s.upcase
            when 'OPTIONS' then handle_options(res)
            when 'GET' then handle_get(req, res, url)
            when 'POST' then handle_post(req, res, url)
            else respond_method_not_allowed(res)
            end
          end

          private

          def parse_request_url(req)
            host = req.headers['host'] || 'localhost'
            URI.parse("http://#{host}#{req.url || '/'}")
          end

          def handle_unmatched_path(res)
            return unless @own_server

            res.write_head(404, cors_headers)
            res.end
          end

          def handle_options(res)
            res.write_head(204, cors_headers.merge(
                                  'Access-Control-Allow-Methods' => 'GET, POST, OPTIONS',
                                  'Access-Control-Allow-Headers' => 'Content-Type, Authorization'
                                ))
            res.end
          end

          def respond_method_not_allowed(res)
            res.write_head(405, cors_headers)
            res.end
          end

          def handle_get(req, res, url)
            client = register_sse_client(req, res, url)
            write_sse(res, 'connected', { clientId: client[:client_id] })
            @connection_handlers.each { |h| h.call(client[:client_id], { remoteAddress: req.remote_address }) }
            parse_requested_rooms(url).each { |room| handle_protocol_join(client, room) }
            req.on_close { remove_client(client[:client_id], 'connection closed') } if req.respond_to?(:on_close)
          end

          def register_sse_client(req, res, url)
            client_id = SecureRandom.uuid
            write_sse_headers(res)
            client = { client_id:, response: res, auth: extract_subscribe_auth(req, url),
                       headers: req.headers.transform_keys(&:downcase), protocol_rooms: Set.new }
            @clients[client_id] = client
            client
          end

          def write_sse_headers(res)
            res.write_head(200, { 'Content-Type' => 'text/event-stream', 'Cache-Control' => 'no-cache',
                                  'Connection' => 'keep-alive', 'X-Accel-Buffering' => 'no' }
                                  .merge(cors_headers).merge(@custom_headers))
          end

          def extract_subscribe_auth(req, url)
            auth = {}
            URI.decode_www_form(url.query.to_s).each do |key, value|
              auth[key] = value unless %w[room rooms].include?(key)
            end
            auth_hdr = req.headers['authorization'] || req.headers['Authorization']
            auth['authorization'] = auth_hdr if auth_hdr.is_a?(String)
            auth
          end

          def parse_requested_rooms(url)
            requested = []
            URI.decode_www_form(url.query.to_s).each do |key, value|
              next unless %w[room rooms].include?(key)

              value.split(',').each do |part|
                room = part.strip
                requested << room unless room.empty? || requested.include?(room)
              end
            end
            requested
          end
        end

        # Handles SSE POST messages and protocol room-join/leave/room-send frames.
        module PostHandler
          private

          def handle_post(req, res, url)
            body = read_post_body(req)
            return respond_json(res, 413, { error: 'Message is too large' }) if body.nil?

            parsed = parse_json_body(body)
            return respond_json(res, 400, { error: 'Invalid JSON' }) if parsed == :invalid

            dispatch_post_payload(parsed, req, res, url)
          end

          def read_post_body(req)
            body = req.body.to_s
            body.bytesize > MAX_BODY_BYTES ? nil : body
          end

          def parse_json_body(body)
            JSON.parse(body)
          rescue JSON::ParserError
            :invalid
          end

          def dispatch_post_payload(parsed, req, res, url)
            unless parsed.is_a?(Hash) && parsed['clientId'].is_a?(String) && !parsed['clientId'].empty?
              return respond_json(res, 400, { error: 'Missing clientId' })
            end

            client = @clients[parsed['clientId']]
            unless client && same_handshake?(client, req, url)
              return respond_json(res, 404, { error: 'Unknown clientId' })
            end

            route_post_event(client, parsed, res)
          end

          def route_post_event(client, parsed, res)
            event = parsed.key?('event') ? parsed['event'] : 'message'
            unless event.is_a?(String) && !event.empty? && !EVENT_NEWLINE_RE.match?(event)
              return respond_json(res, 400, { error: 'Invalid event' })
            end
            return handle_protocol_post(client, event, parsed['data'], res) if event.start_with?('molecule:')

            dispatch_app_post(client, event, parsed['data'], parsed['room'])
            respond_json(res, 200, { ok: true })
          end

          def handle_protocol_post(client, event, data, res)
            case event
            when 'molecule:join' then handle_post_join(client, data, res)
            when 'molecule:leave' then handle_post_leave(client, data, res)
            when 'molecule:room-send' then handle_post_room_send(client, data, res)
            else respond_json(res, 400, { error: "Unknown reserved event \"#{event}\"" })
            end
          end

          def handle_post_join(client, data, res)
            room = ProtocolBase.extract_room(data)
            return respond_json(res, 400, { error: 'Invalid join payload' }) unless room

            respond_json(res, 202, { ok: true })
            handle_protocol_join(client, room)
          end

          def handle_post_leave(client, data, res)
            room = ProtocolBase.extract_room(data)
            return respond_json(res, 400, { error: 'Invalid leave payload' }) unless room

            changed = untrack_protocol_member(client, room)
            write_sse(client[:response], 'molecule:left', { room: })
            send_protocol_presence(room) if changed
            respond_json(res, 202, { ok: true })
          end

          def handle_post_room_send(client, data, res)
            unless ProtocolBase.valid_room_send?(data)
              return respond_json(res, 400, { error: 'Invalid room-send payload' })
            end

            room, inner_event, inner_data = ProtocolBase.unpack_room_send(data)
            unless client[:protocol_rooms].include?(room)
              return respond_json(res, 403, { error: "Not joined to room \"#{room}\"" })
            end

            @message_handlers.each { |h| h.call(room, client[:client_id], inner_event, inner_data) }
            respond_json(res, 200, { ok: true })
          end

          def dispatch_app_post(client, event, data, target_room)
            dispatch_managed_post(client[:client_id], event, data, target_room)
            dispatch_protocol_post(client, event, data, target_room)
          end

          def dispatch_managed_post(client_id, event, data, target_room)
            @rooms.managed.each do |room_id, state|
              next if target_room && target_room != room_id
              next unless state[:room][:clients].include?(client_id)

              @message_handlers.each { |h| h.call(room_id, client_id, event, data) }
            end
          end

          def dispatch_protocol_post(client, event, data, target_room)
            client[:protocol_rooms].each do |room|
              next if target_room && target_room != room

              @message_handlers.each { |h| h.call(room, client[:client_id], event, data) }
            end
          end
        end

        # SSE framing, handshake binding, presence broadcasts, and HTTP server attachment.
        module StreamLifecycle
          private

          def cors_headers
            hdrs = { 'Access-Control-Allow-Origin' => @cors_origin }
            hdrs['Access-Control-Allow-Credentials'] = 'true' unless @cors_origin == '*'
            hdrs
          end

          def write_sse(res, event, data)
            raise 'Invalid SSE event name' if event.to_s.empty? || EVENT_NEWLINE_RE.match?(event.to_s)

            write_frame(res, "event: #{event}\ndata: #{JSON.generate(data)}\n\n")
          end

          def write_frame(res, frame)
            return if res.writable_ended?

            buffered = res.respond_to?(:writable_length) ? res.writable_length : 0
            return res.end if buffered + frame.bytesize > MAX_STREAM_BUFFER_BYTES

            res.write(frame)
          end

          def respond_json(res, status, body)
            return if res.writable_ended?

            res.write_head(status, { 'Content-Type' => 'application/json' }.merge(cors_headers))
            res.end(JSON.generate(body))
          end

          def same_credential?(expected, actual)
            a = expected.to_s.b
            b = actual.to_s.b
            a.bytesize == b.bytesize && OpenSSL.fixed_length_secure_compare(a, b)
          end

          def same_handshake?(client, req, url)
            req_hdrs = req.headers.transform_keys(&:downcase)
            %w[authorization cookie].each do |key|
              expected = client[:headers][key]
              return false if expected.is_a?(String) && !same_credential?(expected, req_hdrs[key].to_s)
            end
            check_token_match?(client, req_hdrs, url)
          end

          def check_token_match?(client, req_hdrs, url)
            expected = client[:auth]['token']
            return true unless expected.is_a?(String)

            q_token = URI.decode_www_form(url.query.to_s).assoc('token')&.last
            actual = q_token && !q_token.empty? ? q_token : req_hdrs['authorization'].to_s.sub(/\ABearer /, '')
            same_credential?(expected, actual)
          end

          def handle_protocol_join(client, room)
            verdict = ProtocolBase.evaluate_join_guards(@join_guards, build_join_req(client, room))
            return if client[:response].writable_ended?
            unless verdict[:allowed]
              return write_sse(client[:response], 'molecule:join-denied', { room:, reason: verdict[:reason] })
            end

            complete_sse_join(client, room)
          end

          def complete_sse_join(client, room)
            added = @rooms.join_protocol(room, client[:client_id])
            client[:protocol_rooms].add(room) if added
            write_sse(client[:response], 'molecule:joined', { room: })
            send_protocol_presence(room) if added
          end

          def build_join_req(client, room)
            { clientId: client[:client_id], room:, auth: client[:auth], headers: client[:headers] }
          end

          def send_protocol_presence(room)
            members = @rooms.protocol[room]
            return unless members

            payload = @rooms.protocol_presence_payload(room)
            members.each_key do |cid|
              client = @clients[cid]
              write_sse(client[:response], 'molecule:presence', payload) if client && !client[:response].writable_ended?
            end
          end

          def untrack_protocol_member(client, room)
            removed = @rooms.leave_protocol(room, client[:client_id])
            client[:protocol_rooms].delete(room)
            removed
          end

          def remove_client(client_id, reason)
            @rooms.remove_from_all_managed(client_id, prune_empty: true)
            untrack_disconnected_client(client_id)
            @clients.delete(client_id)
            @disconnection_handlers.each { |h| h.call(client_id, reason) }
          end

          def untrack_disconnected_client(client_id)
            client = @clients[client_id]
            return unless client

            client[:protocol_rooms].to_a.each do |room|
              untrack_protocol_member(client, room)
              send_protocol_presence(room)
            end
          end
        end
      end
    end
  end
end
