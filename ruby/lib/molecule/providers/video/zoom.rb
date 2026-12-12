# frozen_string_literal: true

require 'base64'
require 'json'
require 'time'
require 'uri'
require_relative '../../http'

module Molecule
  module Providers
    module Video
      # Maps between @molecule/api-video-meetings shapes and Zoom REST v2 payloads.
      module ZoomMapper
        TYPES = { 'instant' => 1, 'scheduled' => 2, 'recurring' => 8 }.freeze
        FROM_TYPES = { 1 => 'instant', 2 => 'scheduled', 3 => 'recurring', 8 => 'recurring' }.freeze
        SETTINGS_TO_ZOOM = {
          hostVideo: :host_video, participantVideo: :participant_video,
          joinBeforeHost: :join_before_host, muteUponEntry: :mute_upon_entry,
          waitingRoom: :waiting_room, autoRecording: :auto_recording
        }.freeze
        SETTINGS_FROM_ZOOM = SETTINGS_TO_ZOOM.invert.freeze
        LIST_TYPES = { 'scheduled' => 'scheduled', 'live' => 'live', 'upcoming' => 'upcoming',
                       'instant' => 'live', 'recurring' => 'scheduled' }.freeze

        module_function

        def to_zoom_type(type, has_start_time) = TYPES.fetch(type) { has_start_time ? 2 : 1 }
        def to_zoom_list_type(value) = LIST_TYPES.fetch(value, 'scheduled')

        def to_zoom_settings(settings)
          return nil unless settings.is_a?(Hash)

          out = {}
          SETTINGS_TO_ZOOM.each { |mol_key, zoom_key| out[zoom_key] = settings[mol_key] unless settings[mol_key].nil? }
          settings[:extra]&.each { |key, val| out[key] = val }
          out.empty? ? nil : out
        end

        def from_zoom_settings(settings)
          return nil unless settings.is_a?(Hash)

          out = {}
          extra = {}
          settings.each do |key, val|
            mol_key = SETTINGS_FROM_ZOOM[key.to_sym]
            mol_key ? out[mol_key] = val : extra[key] = val
          end
          out[:extra] = extra unless extra.empty?
          out.empty? ? nil : out
        end

        def build_meeting_body(options, is_create:)
          body = extract_core_fields(options)
          body[:type] = to_zoom_type(options[:type], !options[:startTime].nil?) if is_create
          settings = to_zoom_settings(options[:settings])
          body[:settings] = settings if settings
          body
        end

        def extract_core_fields(options)
          body = {}
          { topic: :topic, agenda: :agenda, password: :password, durationMinutes: :duration }.each do |src, dst|
            body[dst] = options[src] unless options[src].nil?
          end
          body[:start_time] = format_iso(options[:startTime]) unless options[:startTime].nil?
          body[:timezone] = options[:timezone] unless options[:timezone].nil?
          body
        end

        def format_iso(value)
          time = value.is_a?(Time) ? value : Time.parse(value.to_s)
          time.utc.iso8601(3)
        end

        def map_meeting(data)
          meeting = { id: (data[:id] || '').to_s, topic: data[:topic] || '', joinUrl: data[:join_url] || '' }
          meeting[:startUrl] = data[:start_url] unless data[:start_url].nil?
          meeting[:meetingCode] = data[:id].to_s unless data[:id].nil?
          add_meeting_details(meeting, data)
          meeting
        end

        DETAIL_FIELDS = { password: :password, duration: :durationMinutes, agenda: :agenda,
                          timezone: :timezone }.freeze

        def add_meeting_details(meeting, data)
          DETAIL_FIELDS.each { |src, dst| meeting[dst] = data[src] unless data[src].nil? }
          meeting[:startTime] = Time.parse(data[:start_time]).utc unless data[:start_time].nil?
          add_type_and_settings(meeting, data)
        end

        def add_type_and_settings(meeting, data)
          type = FROM_TYPES[data[:type]]
          meeting[:type] = type if type
          settings = from_zoom_settings(data[:settings])
          meeting[:settings] = settings if settings
        end
      end

      # Handles Zoom Server-to-Server OAuth token caching and authenticated JSON requests.
      class ZoomTransport
        DEFAULT_BASE_URL = 'https://api.zoom.us/v2'
        DEFAULT_OAUTH_URL = 'https://zoom.us/oauth/token'

        def initialize(config)
          @base_url = config.fetch(:baseUrl, DEFAULT_BASE_URL).delete_suffix('/')
          @oauth_url = config.fetch(:oauthUrl, DEFAULT_OAUTH_URL)
          @now = config[:now] || -> { (Time.now.to_f * 1000).to_i }
          @access_token = config[:accessToken]
          load_credentials!(config)
          @cached_token = nil
          @cached_expires_at = 0
        end

        def request(path, method: 'GET', body: nil)
          headers = { 'Authorization' => "Bearer #{resolve_token}" }
          headers['Content-Type'] = 'application/json' unless body.nil?
          res = Molecule::HTTP.request("#{@base_url}#{path}", method:, headers:, body:, responseType: 'text')
          res[:status] == 204 ? nil : parse_body(res[:data])
        rescue Molecule::HTTP::Error => e
          raise_api_error(e)
        end

        private

        def load_credentials!(config)
          @account_id = opt_or_env(config, :accountId, 'ZOOM_ACCOUNT_ID')
          @client_id = opt_or_env(config, :clientId, 'ZOOM_CLIENT_ID')
          @client_secret = opt_or_env(config, :clientSecret, 'ZOOM_CLIENT_SECRET')
          return if @access_token || [@account_id, @client_id, @client_secret].none? { |val| val.to_s.empty? }

          raise 'Zoom credentials are required. Provide config.accessToken, or set ' \
                'config.accountId/clientId/clientSecret (or ZOOM_ACCOUNT_ID, ZOOM_CLIENT_ID, ZOOM_CLIENT_SECRET).'
        end

        def opt_or_env(config, key, env_key)
          config[key].nil? ? ENV.fetch(env_key, nil) : config[key]
        end

        def resolve_token
          return @access_token.call if @access_token
          return @cached_token if @cached_token && @now.call < @cached_expires_at

          fetch_account_token
        end

        def fetch_account_token
          url = "#{@oauth_url}?grant_type=account_credentials&account_id=#{URI.encode_uri_component(@account_id)}"
          basic = Base64.strict_encode64("#{@client_id}:#{@client_secret}")
          headers = { 'Authorization' => "Basic #{basic}", 'Content-Type' => 'application/x-www-form-urlencoded' }
          res = Molecule::HTTP.post(url, nil, headers:, responseType: 'text')
          cache_token(parse_body(res[:data]))
        rescue Molecule::HTTP::Error => e
          raise_oauth_error(e)
        end

        def cache_token(body)
          valid = body.is_a?(Hash) && body[:access_token].is_a?(String)
          raise 'Zoom OAuth token response did not include an access_token.' unless valid

          @cached_token = body[:access_token]
          expires = body[:expires_in].is_a?(Numeric) ? body[:expires_in] : 3300
          @cached_expires_at = @now.call + ([0, expires - 60].max * 1000)
          @cached_token
        end

        def raise_oauth_error(error)
          raise error unless error.response

          status = error.response.fetch(:status)
          text = error.response[:statusText].to_s
          raise "Zoom OAuth token request failed (#{status}): #{text.empty? ? 'unknown error' : text}"
        end

        def raise_api_error(error)
          raise error unless error.response

          status = error.response.fetch(:status)
          msg = extract_error_message(parse_body(error.response[:data]), error.response[:statusText])
          raise "Zoom request failed (#{status}): #{msg}"
        end

        def extract_error_message(body, status_text)
          if body.is_a?(Hash)
            return body[:message] if body[:message].is_a?(String)
            return body[:error] if body[:error].is_a?(String)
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

      # Zoom REST v2 provider for @molecule/api-video-meetings-zoom.
      class Zoom
        def initialize(**config)
          @transport = ZoomTransport.new(config)
        end

        def create_meeting(options, user_id = 'me')
          uid = user_id.nil? ? 'me' : user_id
          body = ZoomMapper.build_meeting_body(options, is_create: true)
          data = @transport.request("/users/#{encode(uid)}/meetings", method: 'POST', body: JSON.generate(body))
          ZoomMapper.map_meeting(data)
        end

        def get_meeting(meeting_id)
          ZoomMapper.map_meeting(@transport.request("/meetings/#{encode(meeting_id)}"))
        rescue StandardError => e
          return nil if e.message.include?('(404)')

          raise
        end

        def update_meeting(meeting_id, patch)
          body = ZoomMapper.build_meeting_body(patch, is_create: false)
          path = "/meetings/#{encode(meeting_id)}"
          @transport.request(path, method: 'PATCH', body: JSON.generate(body))
          ZoomMapper.map_meeting(@transport.request(path))
        end

        def delete_meeting(meeting_id)
          @transport.request("/meetings/#{encode(meeting_id)}", method: 'DELETE')
          nil
        rescue StandardError => e
          return nil if e.message.include?('(404)')

          raise
        end

        def list_meetings(user_id, options = nil)
          qs = list_query(options || {})
          base = "/users/#{encode(user_id)}/meetings"
          path = qs.empty? ? base : "#{base}?#{qs}"
          data = @transport.request(path)
          page = { meetings: (data[:meetings] || []).map { |row| ZoomMapper.map_meeting(row) } }
          page[:nextPageToken] = data[:next_page_token] unless data[:next_page_token].to_s.empty?
          page
        end

        private

        def encode(segment) = URI.encode_uri_component(segment.to_s)

        def list_query(options)
          params = { type: ZoomMapper.to_zoom_list_type(options[:type]) }
          params[:page_size] = options[:pageSize].to_s unless options[:pageSize].nil?
          params[:next_page_token] = options[:pageToken] unless options[:pageToken].nil?
          URI.encode_www_form(params)
        end
      end
    end
  end
end
