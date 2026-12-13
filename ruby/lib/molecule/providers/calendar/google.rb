# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Calendar
      # Translates Google Calendar v3 event and calendar payloads to and from normalized shapes.
      module GoogleMapper
        module_function

        def from_calendar(item)
          { id: item[:id], summary: item[:summary], description: item[:description],
            timeZone: item[:timeZone], primary: item[:primary], accessRole: item[:accessRole] }.compact
        end

        def from_event(raw)
          event_bounds(raw).merge(event_fields(raw)).compact
        end

        def event_bounds(raw)
          start_obj = raw[:start] || {}
          end_obj = raw[:end] || {}
          all_day = !start_obj[:date].to_s.empty? && start_obj[:dateTime].to_s.empty?
          { start: bound_value(start_obj), end: bound_value(end_obj),
            timeZone: start_obj[:timeZone] || end_obj[:timeZone], allDay: all_day }
        end

        def bound_value(obj) = obj[:dateTime] || obj[:date] || ''

        def event_fields(raw)
          { id: raw[:id], summary: raw[:summary] || '', description: raw[:description], location: raw[:location],
            attendees: map_attendees(raw[:attendees]), status: raw[:status],
            hangoutLink: raw[:hangoutLink], metadata: raw.dup }
        end

        def map_attendees(attendees)
          return nil unless attendees.is_a?(Array)

          attendees.filter_map { |attendee| map_attendee(attendee) }
        end

        def map_attendee(attendee)
          return nil if attendee[:email].to_s.empty?

          attendee.slice(:email, :displayName, :optional, :responseStatus).compact
        end

        def to_event(event)
          payload = event.slice(:summary, :description, :location, :status).compact
          attach_google_bounds(payload, event)
          payload[:attendees] = serialize_attendees(event[:attendees]) if event.key?(:attendees)
          payload.compact
        end

        def attach_google_bounds(payload, event)
          payload[:start] = google_time(event[:start], event[:allDay], event[:timeZone]) if event.key?(:start)
          payload[:end] = google_time(event[:end], event[:allDay], event[:timeZone]) if event.key?(:end)
        end

        def google_time(value, all_day, time_zone)
          return nil if value.nil?
          return { date: value } if all_day

          time_zone.to_s.empty? ? { dateTime: value } : { dateTime: value, timeZone: time_zone }
        end

        def serialize_attendees(attendees)
          return nil unless attendees.is_a?(Array)

          attendees.map { |attendee| attendee.slice(:email, :displayName, :optional, :responseStatus).compact }
        end

        def collect_busy(calendars_resp, calendar_ids)
          resp = calendars_resp || {}
          calendar_ids.flat_map do |id|
            entry = resp[id.to_sym] || resp[id]
            (entry&.dig(:busy) || []).map { |block| { start: block[:start], end: block[:end], calendarId: id } }
          end
        end
      end

      # Google Calendar v3 REST API provider for @molecule/api-calendar-google.
      class Google < Base
        LABEL = 'Google Calendar'
        DEFAULT_API_BASE_URL = 'https://www.googleapis.com/calendar/v3'
        DEFAULT_TOKEN_URL = 'https://oauth2.googleapis.com/token'
        DEFAULT_TIMEOUT_MS = 15_000
        JSON_HEADER = { 'content-type' => 'application/json' }.freeze

        def list_calendars(credentials)
          result = with_auth('listCalendars', credentials) do |token|
            Molecule::HTTP.get("#{@api_base_url}/users/me/calendarList", **authed_options(token))
          end
          items = (result[:data][:items] || []).map { |item| GoogleMapper.from_calendar(item) }
          { data: items, credentials: result[:credentials] }.compact
        end

        def list_events(credentials, calendar_id, list_options)
          params = event_list_params(list_options)
          url = events_url(calendar_id)
          result = with_auth('listEvents', credentials) do |token|
            Molecule::HTTP.get(url, **authed_options(token, params:))
          end
          events = (result[:data][:items] || []).map { |raw| GoogleMapper.from_event(raw) }
          { data: events, credentials: result[:credentials] }.compact
        end

        def create_event(credentials, calendar_id, event)
          url = events_url(calendar_id)
          body = GoogleMapper.to_event(event)
          result = with_auth('createEvent', credentials) do |token|
            Molecule::HTTP.post(url, body, **authed_options(token, headers: JSON_HEADER))
          end
          { data: GoogleMapper.from_event(result[:data]), credentials: result[:credentials] }.compact
        end

        def update_event(credentials, calendar_id, event_id, updates)
          url = "#{events_url(calendar_id)}/#{encode_segment(event_id)}"
          body = GoogleMapper.to_event(updates)
          result = with_auth('updateEvent', credentials) do |token|
            Molecule::HTTP.patch(url, body, **authed_options(token, headers: JSON_HEADER))
          end
          { data: GoogleMapper.from_event(result[:data]), credentials: result[:credentials] }.compact
        end

        def delete_event(credentials, calendar_id, event_id)
          url = "#{events_url(calendar_id)}/#{encode_segment(event_id)}"
          result = with_auth('deleteEvent', credentials) { |token| Molecule::HTTP.delete(url, **authed_options(token)) }
          { credentials: result[:credentials] }.compact
        end

        def find_free_slots(credentials, calendar_ids, free_busy_options)
          body = free_busy_body(calendar_ids, free_busy_options)
          result = with_auth('findFreeSlots', credentials) do |token|
            Molecule::HTTP.post("#{@api_base_url}/freeBusy", body, **authed_options(token, headers: JSON_HEADER))
          end
          busy = GoogleMapper.collect_busy(result[:data][:calendars], calendar_ids)
          slots = compute_slots(busy, free_busy_options)
          { data: { busy:, freeSlots: slots }, credentials: result[:credentials] }.compact
        end

        private

        def events_url(calendar_id) = "#{@api_base_url}/calendars/#{encode_segment(calendar_id)}/events"

        def compute_slots(busy, opts)
          FreeSlots.compute(busy, opts[:timeMin], opts[:timeMax], opts[:durationMinutes])
        end

        def event_list_params(opts)
          params = { timeMin: opts[:timeMin], timeMax: opts[:timeMax],
                     singleEvents: opts[:singleEvents] != false,
                     orderBy: opts[:orderBy] || 'startTime' }
          params[:maxResults] = opts[:maxResults] unless opts[:maxResults].nil?
          params
        end

        def free_busy_body(calendar_ids, opts)
          body = { timeMin: opts[:timeMin], timeMax: opts[:timeMax] }
          body[:timeZone] = opts[:timeZone] unless opts[:timeZone].to_s.empty?
          body[:items] = calendar_ids.map { |id| { id: } }
          body
        end

        def refresh_access_token(refresh_token)
          body = { client_id: require_credential(:clientId, 'OAUTH_GOOGLE_CLIENT_ID'),
                   client_secret: require_credential(:clientSecret, 'OAUTH_GOOGLE_CLIENT_SECRET'),
                   refresh_token:, grant_type: 'refresh_token' }
          opts = { headers: { 'accept' => 'application/json' }, timeout: @timeout_ms }
          data = Molecule::HTTP.post(@token_url, body, **opts).fetch(:data)
          build_refreshed_credentials(data, refresh_token)
        rescue StandardError => e
          raise if e.message.start_with?('Google Calendar token refresh', 'Google Calendar bond is missing ')

          raise sanitize_error('token refresh', e), cause: nil
        end

        def build_refreshed_credentials(data, refresh_token)
          token = data[:access_token] if data.is_a?(Hash)
          raise 'Google Calendar token refresh failed: empty access_token in response' if token.to_s.empty?

          expires_in = data[:expires_in]
          expires_at = expires_in.is_a?(Numeric) ? @now.call + (expires_in * 1000) : nil
          { accessToken: token, refreshToken: refresh_token, expiresAt: expires_at }.compact
        end
      end
    end
  end
end
