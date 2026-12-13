# frozen_string_literal: true

require 'json'
require 'time'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module Video
      # Maps Daily.co REST responses onto normalized @molecule/api-video-rooms shapes.
      module DailyCoMapper
        RECORDING_STATUSES = {
          'finished' => 'ready', 'ready' => 'ready',
          'in-progress' => 'processing', 'processing' => 'processing',
          'failed' => 'failed', 'canceled' => 'failed', 'deleted' => 'deleted'
        }.freeze

        module_function

        def to_unix_seconds(value)
          return nil if value.nil?

          time = value.is_a?(Time) ? value : Time.parse(value.to_s)
          time.to_f.floor
        end

        def map_room(data)
          room = { name: data[:name], url: data[:url] }
          room[:privacy] = data[:privacy] unless data[:privacy].to_s.empty?
          apply_room_config(room, data[:config])
          room
        end

        def apply_room_config(room, cfg)
          return unless cfg.is_a?(Hash)

          room[:expiresAt] = Time.at(cfg[:exp]).utc unless cfg[:exp].nil?
          room[:maxParticipants] = cfg[:max_participants] unless cfg[:max_participants].nil?
          apply_recording_flag(room, cfg)
        end

        def apply_recording_flag(room, cfg)
          return unless cfg.key?(:enable_recording)

          rec = cfg[:enable_recording]
          room[:recording] = !rec.nil? && rec != 'off'
        end

        def map_recording(data)
          rec = { id: data[:id], roomName: data[:room_name] }
          rec[:startedAt] = Time.at(data[:start_ts]).utc unless data[:start_ts].nil?
          add_recording_fields(rec, data)
          rec
        end

        def add_recording_fields(rec, data)
          rec[:duration] = data[:duration] unless data[:duration].nil?
          rec[:status] = RECORDING_STATUSES.fetch(data[:status], 'processing') unless data[:status].nil?
          rec[:downloadUrl] = data[:download_link] unless data[:download_link].nil?
        end

        def build_room_body(options)
          props = build_room_properties(options)
          body = {}
          body[:name] = options[:name] unless options[:name].nil?
          body[:privacy] = options[:privacy] unless options[:privacy].nil?
          body[:properties] = props unless props.empty?
          body
        end

        def build_room_properties(options)
          props = {}
          exp = to_unix_seconds(options[:expiresAt])
          props[:exp] = exp unless exp.nil?
          props[:max_participants] = options[:maxParticipants] unless options[:maxParticipants].nil?
          props[:enable_recording] = options[:recording] ? 'cloud' : nil unless options[:recording].nil?
          props
        end

        def build_token_properties(room_name, options)
          props = { room_name: }
          props[:is_owner] = options[:isOwner] unless options[:isOwner].nil?
          props[:user_name] = options[:userName] unless options[:userName].nil?
          exp = to_unix_seconds(options[:expiresAt])
          props[:exp] = exp unless exp.nil?
          props
        end
      end

      # Daily.co REST API provider for @molecule/api-video-rooms-daily-co.
      class DailyCo
        DEFAULT_BASE_URL = 'https://api.daily.co/v1'

        def initialize(**config)
          @api_key = config[:apiKey].nil? ? ENV.fetch('DAILY_CO_API_KEY', nil) : config[:apiKey]
          @base_url = config.fetch(:baseUrl, DEFAULT_BASE_URL).delete_suffix('/')
          return unless @api_key.to_s.empty?

          raise 'Daily.co apiKey is required. Set config.apiKey or the DAILY_CO_API_KEY environment variable.'
        end

        def create_room(options = {})
          body = DailyCoMapper.build_room_body(options || {})
          data = request('/rooms', method: 'POST', body: JSON.generate(body))
          room = DailyCoMapper.map_room(data)
          room[:recording] = false if options[:recording] == false && !room.key?(:recording)
          room
        end

        def delete_room(name)
          request("/rooms/#{encode(name)}", method: 'DELETE')
          nil
        rescue StandardError => e
          return nil if e.message.include?('(404)')

          raise
        end

        def get_room(name)
          DailyCoMapper.map_room(request("/rooms/#{encode(name)}"))
        rescue StandardError => e
          return nil if e.message.include?('(404)')

          raise
        end

        def create_meeting_token(room_name, options = nil)
          props = DailyCoMapper.build_token_properties(room_name, options || {})
          data = request('/meeting-tokens', method: 'POST', body: JSON.generate(properties: props))
          data[:token]
        end

        def list_recordings(room_name)
          data = request("/recordings?room_name=#{encode(room_name)}")
          (data[:data] || []).map { |row| DailyCoMapper.map_recording(row) }
        end

        private

        def encode(segment) = URI.encode_uri_component(segment.to_s)

        def request(path, method: 'GET', body: nil)
          headers = { 'Authorization' => "Bearer #{@api_key}" }
          headers['Content-Type'] = 'application/json' unless body.nil?
          res = Molecule::HTTP.request("#{@base_url}#{path}", method:, headers:, body:, responseType: 'text')
          res[:status] == 204 ? nil : parse_body(res[:data])
        rescue Molecule::HTTP::Error => e
          raise_api_error(e)
        end

        def raise_api_error(error)
          raise error unless error.response

          status = error.response.fetch(:status)
          body = parse_body(error.response[:data])
          msg = extract_error_message(body, error.response[:statusText])
          raise "Daily.co request failed (#{status}): #{msg}"
        end

        def extract_error_message(body, status_text)
          if body.is_a?(Hash)
            return body[:error] if body[:error].is_a?(String)
            return body[:info] if body[:info].is_a?(String)
          end

          status_text.nil? ? 'unknown error' : status_text
        end

        def parse_body(raw)
          text = raw.to_s
          return nil if text.empty?

          JSON.parse(text, symbolize_names: true)
        rescue JSON::ParserError
          text
        end
      end
    end
  end
end
