# frozen_string_literal: true

require_relative 'http'

module Molecule
  module Providers
    # Synchronous ingestion keeps delivery errors visible to the analytics caller.
    class Mixpanel
      def initialize(http: HTTP.new, token: ENV.fetch('MIXPANEL_TOKEN', nil), host: 'api.mixpanel.com',
                     group_type: ENV.fetch('MIXPANEL_GROUP_TYPE', 'company'))
        @http = http
        @host = host
        @token = token
        @group_type = group_type
        warn '[analytics] MIXPANEL_TOKEN is not set — analytics is disabled.' if token.to_s.empty?
      end

      def identify(user)
        fields = { '$email': user[:email], '$name': user[:name] }.compact.merge(user[:traits] || {})
        send_event('engage', '$token': @token, '$distinct_id': user[:user_id], '$set': fields)
      end

      def track(name:, user_id: nil, anonymous_id: nil, timestamp: nil, properties: {})
        props = { distinct_id: user_id || anonymous_id, time: timestamp&.to_i }.compact.merge(properties || {})
        send_event('track', event: name, properties: props.merge(token: @token))
      end

      def page(view)
        fields = { page_name: view[:name], page_category: view[:category], page_url: view[:url],
                   page_path: view[:path], page_referrer: view[:referrer] }.compact
        track(name: 'Page View', user_id: view[:user_id], anonymous_id: view[:anonymous_id],
              properties: fields.merge(view[:properties] || {}))
      end

      def group(id, traits = nil)
        send_event('groups', '$token': @token, '$group_key': @group_type, '$group_id': id, '$set': traits || {})
      end

      def flush = nil

      private

      def send_event(endpoint, payload)
        return if @token.to_s.empty?

        response = @http.call(:post, "https://#{@host}/#{endpoint}", json: [payload])
        raise HTTP::ResponseError, 'Mixpanel rejected event' if response.body.to_s.strip == '0'

        nil
      end
    end
  end
end
