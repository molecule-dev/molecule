# frozen_string_literal: true

require_relative 'base'

module Molecule
  module Providers
    module Calendar
      # Translates Microsoft Graph v1.0 calendar and event payloads to and from normalized shapes.
      module MicrosoftMapper
        OFFSET_SUFFIX = /[+-]\d{2}:?\d{2}\z/

        module_function

        def from_calendar(item)
          { id: item[:id], summary: item[:name] || '', description: item[:description],
            primary: item[:isDefaultCalendar], accessRole: item[:canEdit] ? 'writer' : 'reader' }.compact
        end

        def from_date_time(value)
          dt = value[:dateTime] if value.is_a?(Hash)
          return '' unless dt.is_a?(String) && !dt.empty?
          return dt if dt.end_with?('Z') || OFFSET_SUFFIX.match?(dt)

          value[:timeZone] == 'UTC' ? "#{dt}Z" : dt
        end

        def from_attendee(raw)
          email = raw.dig(:emailAddress, :address)
          return nil unless email.is_a?(String) && !email.empty?

          { email:, displayName: raw.dig(:emailAddress, :name),
            optional: raw[:type] == 'optional' ? true : nil,
            responseStatus: raw.dig(:status, :response) }.compact
        end

        def from_event(raw)
          event_bounds(raw).merge(event_fields(raw)).compact
        end

        def event_bounds(raw)
          all_day = raw[:isAllDay] == true
          { start: event_bound(raw[:start], all_day), end: event_bound(raw[:end], all_day),
            timeZone: raw.dig(:start, :timeZone) || raw.dig(:end, :timeZone), allDay: all_day }
        end

        def event_fields(raw)
          { id: raw[:id], summary: raw[:subject] || '', description: pick_description(raw),
            location: raw.dig(:location, :displayName), attendees: map_attendees(raw[:attendees]),
            status: map_show_as(raw[:showAs]), hangoutLink: pick_meeting_link(raw), metadata: raw.dup }
        end

        def map_attendees(raw_list)
          return nil unless raw_list.is_a?(Array)

          list = raw_list.filter_map { |item| from_attendee(item) }
          list.empty? ? nil : list
        end

        def event_bound(bound, all_day)
          all_day ? bound&.dig(:dateTime).to_s.slice(0, 10) : from_date_time(bound)
        end

        def pick_description(raw)
          content = raw.dig(:body, :content)
          content.nil? ? raw[:bodyPreview] : content
        end

        def pick_meeting_link(raw)
          join_url = raw.dig(:onlineMeeting, :joinUrl)
          join_url.nil? ? raw[:onlineMeetingUrl] : join_url
        end

        def map_show_as(show_as)
          case show_as
          when 'free', 'workingElsewhere', 'tentative' then 'tentative'
          when 'busy', 'oof' then 'confirmed'
          end
        end

        def to_event(event)
          payload = base_graph_fields(event)
          attach_graph_schedule(payload, event)
          payload[:attendees] = serialize_attendees(event[:attendees]) if event.key?(:attendees)
          payload.compact
        end

        def attach_graph_schedule(payload, event)
          %i[start end].each do |bound|
            payload[bound] = graph_time(event[bound], event[:allDay], event[:timeZone]) if event.key?(bound)
          end
          payload[:isAllDay] = event[:allDay] unless event[:allDay].nil?
        end

        def base_graph_fields(event)
          payload = {}
          payload[:subject] = event[:summary] unless event[:summary].nil?
          payload[:body] = { contentType: 'text', content: event[:description] } unless event[:description].nil?
          payload[:location] = { displayName: event[:location] } unless event[:location].nil?
          payload
        end

        def graph_time(value, all_day, time_zone)
          return nil if value.nil?

          { dateTime: value, timeZone: all_day ? 'UTC' : (time_zone || 'UTC') }
        end

        def serialize_attendees(attendees)
          return nil unless attendees.is_a?(Array)

          attendees.map do |attendee|
            email_address = { address: attendee[:email] }
            email_address[:name] = attendee[:displayName] unless attendee[:displayName].to_s.empty?
            { type: attendee[:optional] ? 'optional' : 'required', emailAddress: email_address }
          end
        end
      end

      # Extracts busy intervals from Microsoft Graph getSchedule responses.
      module MicrosoftScheduleMapper
        module_function

        def collect_busy(entries, calendar_ids)
          list = entries || []
          calendar_ids.each_with_index.flat_map do |calendar_id, index|
            entry = list.find { |item| item[:scheduleId] == calendar_id } || list[index]
            extract_busy_items(entry&.dig(:scheduleItems) || [], calendar_id)
          end
        end

        def extract_busy_items(items, calendar_id)
          items.filter_map do |item|
            next if item[:status] == 'free'

            start_val = MicrosoftMapper.from_date_time(item[:start])
            end_val = MicrosoftMapper.from_date_time(item[:end])
            next if start_val.empty? || end_val.empty?

            { start: start_val, end: end_val, calendarId: calendar_id }
          end
        end
      end

      # Microsoft Graph v1.0 Calendar REST API provider for @molecule/api-calendar-microsoft.
      class Microsoft < Base
        LABEL = 'Microsoft Calendar'
        DEFAULT_API_BASE_URL = 'https://graph.microsoft.com/v1.0'
        DEFAULT_TOKEN_URL = 'https://login.microsoftonline.com/common/oauth2/v2.0/token'
        DEFAULT_SCOPE = 'https://graph.microsoft.com/.default offline_access'
        DEFAULT_TIMEOUT_MS = 15_000
        JSON_HEADER = { 'content-type' => 'application/json' }.freeze
        TOKEN_HEADERS = { 'accept' => 'application/json', 'content-type' => 'application/x-www-form-urlencoded' }.freeze

        def initialize(env: ENV, now: -> { (Time.now.to_f * 1000).to_i }, **options)
          super
          @scope = options[:scope] || DEFAULT_SCOPE
        end

        def list_calendars(credentials)
          result = with_auth('listCalendars', credentials) do |token|
            Molecule::HTTP.get("#{@api_base_url}/me/calendars", **authed_options(token))
          end
          items = (result[:data][:value] || []).map { |item| MicrosoftMapper.from_calendar(item) }
          { data: items, credentials: result[:credentials] }.compact
        end

        def list_events(credentials, calendar_id, list_options)
          url = "#{@api_base_url}/me/calendars/#{encode_segment(calendar_id)}/calendarView"
          params = event_list_params(list_options)
          result = with_auth('listEvents', credentials) do |token|
            Molecule::HTTP.get(url, **authed_options(token, params:))
          end
          events = (result[:data][:value] || []).map { |raw| MicrosoftMapper.from_event(raw) }
          { data: events, credentials: result[:credentials] }.compact
        end

        def create_event(credentials, calendar_id, event)
          url = events_url(calendar_id)
          body = MicrosoftMapper.to_event(event)
          result = with_auth('createEvent', credentials) do |token|
            Molecule::HTTP.post(url, body, **authed_options(token, headers: JSON_HEADER))
          end
          { data: MicrosoftMapper.from_event(result[:data]), credentials: result[:credentials] }.compact
        end

        def update_event(credentials, calendar_id, event_id, updates)
          url = "#{events_url(calendar_id)}/#{encode_segment(event_id)}"
          body = MicrosoftMapper.to_event(updates)
          result = with_auth('updateEvent', credentials) do |token|
            Molecule::HTTP.patch(url, body, **authed_options(token, headers: JSON_HEADER))
          end
          { data: MicrosoftMapper.from_event(result[:data]), credentials: result[:credentials] }.compact
        end

        def delete_event(credentials, calendar_id, event_id)
          url = "#{events_url(calendar_id)}/#{encode_segment(event_id)}"
          result = with_auth('deleteEvent', credentials) { |token| Molecule::HTTP.delete(url, **authed_options(token)) }
          { credentials: result[:credentials] }.compact
        end

        def find_free_slots(credentials, calendar_ids, free_busy_options)
          body = schedule_body(calendar_ids, free_busy_options)
          result = with_auth('findFreeSlots', credentials) do |token|
            Molecule::HTTP.post("#{@api_base_url}/me/calendar/getSchedule", body,
                                **authed_options(token, headers: JSON_HEADER))
          end
          busy = MicrosoftScheduleMapper.collect_busy(result[:data][:value], calendar_ids)
          slots = compute_slots(busy, free_busy_options)
          { data: { busy:, freeSlots: slots }, credentials: result[:credentials] }.compact
        end

        private

        def events_url(calendar_id) = "#{@api_base_url}/me/calendars/#{encode_segment(calendar_id)}/events"

        def compute_slots(busy, opts)
          FreeSlots.compute(busy, opts[:timeMin], opts[:timeMax], opts[:durationMinutes])
        end

        def event_list_params(opts)
          params = { startDateTime: opts[:timeMin], endDateTime: opts[:timeMax] }
          params[:$top] = opts[:maxResults] unless opts[:maxResults].nil?
          params[:$orderby] = opts[:orderBy] == 'updated' ? 'lastModifiedDateTime' : 'start/dateTime'
          params
        end

        def schedule_body(calendar_ids, opts)
          tz = opts[:timeZone] || 'UTC'
          { schedules: calendar_ids, startTime: { dateTime: opts[:timeMin], timeZone: tz },
            endTime: { dateTime: opts[:timeMax], timeZone: tz }, availabilityViewInterval: 30 }
        end

        def refresh_access_token(refresh_token)
          body = { client_id: require_credential(:clientId, 'OAUTH_MICROSOFT_CLIENT_ID'),
                   client_secret: require_credential(:clientSecret, 'OAUTH_MICROSOFT_CLIENT_SECRET'),
                   refresh_token:, grant_type: 'refresh_token', scope: @scope }
          data = Molecule::HTTP.post(@token_url, body, headers: TOKEN_HEADERS, timeout: @timeout_ms).fetch(:data)
          build_refreshed_credentials(data, refresh_token)
        rescue StandardError => e
          raise if e.message.start_with?('Microsoft Calendar token refresh', 'Microsoft Calendar bond is missing ')

          raise sanitize_error('token refresh', e), cause: nil
        end

        def build_refreshed_credentials(data, refresh_token)
          token = data[:access_token] if data.is_a?(Hash)
          raise 'Microsoft Calendar token refresh failed: empty access_token in response' if token.to_s.empty?

          expires_in = data[:expires_in]
          expires_at = expires_in.is_a?(Numeric) ? @now.call + (expires_in * 1000) : nil
          { accessToken: token, refreshToken: data[:refresh_token] || refresh_token, expiresAt: expires_at }.compact
        end
      end
    end
  end
end
