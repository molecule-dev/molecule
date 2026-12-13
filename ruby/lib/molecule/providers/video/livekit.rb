# frozen_string_literal: true

require 'time'
require_relative 'livekit_rpc'

module Molecule
  module Providers
    module Video
      # Maps LiveKit Twirp room and egress payloads onto @molecule/api-video-rooms shapes.
      module LiveKitMapper
        NOT_FOUND_RE = /not[_ ]found|does not exist|\b404\b/i
        STATUS_MAP = {
          0 => 'processing', 1 => 'processing', 2 => 'processing', 3 => 'ready',
          4 => 'failed', 5 => 'failed', 6 => 'failed',
          'EGRESS_STARTING' => 'processing', 'EGRESS_ACTIVE' => 'processing',
          'EGRESS_ENDING' => 'processing', 'EGRESS_COMPLETE' => 'ready',
          'EGRESS_FAILED' => 'failed', 'EGRESS_ABORTED' => 'failed',
          'EGRESS_LIMIT_REACHED' => 'failed'
        }.freeze

        module_function

        def normalise_host(host)
          trimmed = host.delete_suffix('/')
          return ["https://#{trimmed.delete_prefix('wss://')}", trimmed] if trimmed.start_with?('wss://')
          return ["http://#{trimmed.delete_prefix('ws://')}", trimmed] if trimmed.start_with?('ws://')
          return [trimmed, "wss://#{trimmed.delete_prefix('https://')}"] if trimmed.start_with?('https://')
          return [trimmed, "ws://#{trimmed.delete_prefix('http://')}"] if trimmed.start_with?('http://')

          ["https://#{trimmed}", "wss://#{trimmed}"]
        end

        def to_millis(value)
          num = parse_numeric(value)
          return nil if num.nil? || num.zero?

          num.abs > 1e14 ? num / 1e6 : num * 1000.0
        end

        def to_seconds(value)
          num = parse_numeric(value)
          return nil if num.nil? || num.zero?

          secs = num / 1e9
          (secs % 1).zero? ? secs.to_i : secs
        end

        def parse_numeric(value)
          return nil if value.nil?

          num = value.is_a?(Numeric) ? value.to_f : Float(value.to_s, exception: false)
          num&.finite? ? num : nil
        end

        def to_ttl_seconds(expires_at)
          return nil if expires_at.nil?

          time = expires_at.is_a?(Time) ? expires_at : Time.parse(expires_at.to_s)
          ms = (time.to_f * 1000.0) - (Time.now.to_f * 1000.0)
          return 1 if !ms.finite? || ms <= 0

          (ms / 1000.0).floor
        end

        def map_room(data, ws_url)
          room = { name: data[:name], url: ws_url }
          max_p = data[:maxParticipants] || data[:max_participants]
          room[:maxParticipants] = max_p if max_p.is_a?(Numeric) && max_p.positive?
          rec = data.key?(:activeRecording) ? data[:activeRecording] : data[:active_recording]
          room[:recording] = rec if [true, false].include?(rec)
          room
        end

        def map_recording(data)
          rec = { id: data[:egressId] || data[:egress_id],
                  roomName: data[:roomName] || data[:room_name],
                  status: STATUS_MAP.fetch(data[:status], 'processing') }
          attach_recording_meta(rec, data)
          rec
        end

        def attach_recording_meta(rec, data)
          started_ms = to_millis(data[:startedAt] || data[:started_at])
          rec[:startedAt] = Time.at(started_ms / 1000.0).utc if started_ms
          apply_file_result(rec, (data[:fileResults] || data[:file_results])&.first)
        end

        def apply_file_result(rec, file)
          return unless file.is_a?(Hash)

          rec[:downloadUrl] = file[:location] unless file[:location].to_s.empty?
          duration = to_seconds(file[:duration])
          rec[:duration] = duration unless duration.nil?
        end

        def not_found_error?(error)
          return false unless error.is_a?(StandardError)
          return true if NOT_FOUND_RE.match?(error.message)

          error.respond_to?(:code) && error.code.to_s.downcase == 'not_found'
        end

        def build_token_claims(api_key, room_name, ttl, options)
          identity = options[:userName].to_s.empty? ? SecureRandom.uuid : options[:userName]
          is_owner = options[:isOwner] == true
          now = Time.now.to_i
          claims = { iss: api_key, sub: identity, nbf: now, exp: now + ttl,
                     video: { room: room_name, roomJoin: true, roomAdmin: is_owner, canPublish: true,
                              canSubscribe: true, canPublishData: true, canUpdateOwnMetadata: is_owner } }
          claims[:name] = options[:userName] unless options[:userName].to_s.empty?
          claims
        end

        def validate_config!(raw_host, api_key, api_secret)
          if raw_host.to_s.empty?
            raise 'LiveKit host is required. Set config.host or the LIVEKIT_URL environment variable.'
          end

          if api_key.to_s.empty?
            raise 'LiveKit apiKey is required. Set config.apiKey or the LIVEKIT_API_KEY environment variable.'
          end

          return unless api_secret.to_s.empty?

          raise 'LiveKit apiSecret is required. Set config.apiSecret or the LIVEKIT_API_SECRET environment variable.'
        end
      end

      # LiveKit Twirp and HS256 JWT provider for @molecule/api-video-rooms-livekit.
      class LiveKit
        DEFAULT_TOKEN_TTL = 6 * 60 * 60

        def initialize(**config)
          raw_host = opt_or_env(config, :host, 'LIVEKIT_URL')
          @api_key = opt_or_env(config, :apiKey, 'LIVEKIT_API_KEY')
          @api_secret = opt_or_env(config, :apiSecret, 'LIVEKIT_API_SECRET')
          LiveKitMapper.validate_config!(raw_host, @api_key, @api_secret)
          @http_url, @ws_url = LiveKitMapper.normalise_host(raw_host)
          @default_ttl = config.fetch(:defaultTokenTtl, DEFAULT_TOKEN_TTL)
          @recording_egress = config[:recordingEgress]
          @rpc = LiveKitRpc.new(@http_url, @api_key, @api_secret)
        end

        def create_room(options = {})
          validate_create_privacy!(options[:privacy])
          name = options[:name] || "room-#{(Time.now.to_f * 1000).to_i}-#{rand(1_000_000)}"
          create_opts, recording_enabled = build_create_opts(name, options)
          raw = run_op('createRoom') { @rpc.create_room(create_opts) }
          finish_created_room(raw, name, options, recording_enabled)
        end

        def delete_room(name)
          @rpc.delete_room(name)
          nil
        rescue StandardError => e
          return nil if LiveKitMapper.not_found_error?(e)

          raise redact_error('deleteRoom', e)
        end

        def get_room(name)
          rooms = run_op('getRoom') { @rpc.list_rooms([name]) }
          match = rooms.find { |room| room[:name] == name }
          match ? LiveKitMapper.map_room(match, @ws_url) : nil
        end

        def create_meeting_token(room_name, options = nil)
          run_op('createMeetingToken') do
            opts = options || {}
            ttl = LiveKitMapper.to_ttl_seconds(opts[:expiresAt]) || @default_ttl
            @rpc.sign_token(LiveKitMapper.build_token_claims(@api_key, room_name, ttl, opts))
          end
        end

        def list_recordings(room_name)
          rows = run_op('listRecordings') { @rpc.list_egress(roomName: room_name) }
          rows.map { |row| LiveKitMapper.map_recording(row) }
        end

        private

        def opt_or_env(config, key, env_key)
          config[key].nil? ? ENV.fetch(env_key, nil) : config[key]
        end

        def validate_create_privacy!(privacy)
          return unless privacy == 'public'

          raise 'LiveKit does not support public (URL-joinable) rooms: every join requires a meeting ' \
                "token from createMeetingToken(). Use privacy: 'private' (the default enforced by " \
                'this bond) or omit it.'
        end

        def build_create_opts(name, options)
          opts = { name: }
          opts[:maxParticipants] = options[:maxParticipants] unless options[:maxParticipants].nil?
          ttl = LiveKitMapper.to_ttl_seconds(options[:expiresAt])
          opts[:emptyTimeout] = ttl unless ttl.nil?
          [opts, attach_egress?(opts, name, options[:recording])]
        end

        def attach_egress?(opts, name, recording)
          return false unless recording == true

          spec = @recording_egress.respond_to?(:call) ? @recording_egress.call(name) : @recording_egress
          raise_missing_egress! if spec.nil?
          opts[:egress] = spec
          true
        end

        def raise_missing_egress!
          raise 'LiveKit recording was requested (recording: true) but no egress output is configured. ' \
                'Set config.recordingEgress to a LiveKit RoomEgress with a storage destination ' \
                '(S3 / GCP / Azure / AliOSS file output, or a stream/segment output). LiveKit cannot ' \
                'record without a storage output.'
        end

        def finish_created_room(raw, name, options, recording_enabled)
          room = LiveKitMapper.map_room(raw, @ws_url)
          room[:privacy] = 'private'
          room[:expiresAt] = parse_expiry(options[:expiresAt]) unless options[:expiresAt].nil?
          room[:recording] = true if recording_enabled
          room[:token] = create_meeting_token(name, isOwner: true, expiresAt: options[:expiresAt])
          room
        end

        def parse_expiry(val) = val.is_a?(Time) ? val : Time.parse(val.to_s).utc

        def run_op(operation)
          yield
        rescue StandardError => e
          raise redact_error(operation, e)
        end

        def redact_error(operation, error)
          scrubbed = error.message.gsub(@api_secret, '[redacted]')
          RuntimeError.new("LiveKit #{operation} failed: #{scrubbed}")
        end
      end
    end
  end
end
