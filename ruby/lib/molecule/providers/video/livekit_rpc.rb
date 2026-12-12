# frozen_string_literal: true

require 'json'
require 'jwt'
require 'securerandom'
require_relative '../../http'

module Molecule
  module Providers
    module Video
      # Twirp error returned by LiveKit Server API endpoints.
      class LiveKitTwirpError < StandardError
        attr_reader :status, :code, :meta

        def initialize(message, status:, code: nil, meta: nil)
          @status = status
          @code = code
          @meta = meta
          super(message)
        end
      end

      # Minimal LiveKit Twirp JSON RPC client and HS256 JWT token signer.
      class LiveKitRpc
        SERVICE_TTL_SECONDS = 600

        def initialize(http_url, api_key, api_secret)
          @http_url = http_url
          @api_key = api_key
          @api_secret = api_secret
        end

        def sign_token(claims)
          JWT.encode(claims, @api_secret, 'HS256')
        end

        def create_room(options)
          call('RoomService', 'CreateRoom', options, { roomCreate: true })
        end

        def list_rooms(names = [])
          payload = names.empty? ? {} : { names: }
          res = call('RoomService', 'ListRooms', payload, { roomList: true })
          res[:rooms] || []
        end

        def delete_room(room)
          call('RoomService', 'DeleteRoom', { room: }, { roomCreate: true })
          nil
        end

        def list_egress(options = {})
          res = call('Egress', 'ListEgress', options, { roomRecord: true })
          res[:items] || []
        end

        private

        def call(service, method, data, grant)
          url = "#{@http_url}/twirp/livekit.#{service}/#{method}"
          headers = { 'Content-Type' => 'application/json;charset=UTF-8',
                      'Authorization' => "Bearer #{service_jwt(grant)}" }
          res = Molecule::HTTP.post(url, JSON.generate(data), headers:, responseType: 'text')
          JSON.parse(res.fetch(:data), symbolize_names: true)
        rescue Molecule::HTTP::Error => e
          raise_twirp_error(e)
        end

        def service_jwt(grant)
          now = Time.now.to_i
          sign_token(iss: @api_key, nbf: now, exp: now + SERVICE_TTL_SECONDS, video: grant)
        end

        def raise_twirp_error(error)
          raise error unless error.response

          status = error.response.fetch(:status)
          parsed = parse_twirp_body(error.response)
          raise LiveKitTwirpError.new(parsed[:msg], status:, code: parsed[:code], meta: parsed[:meta])
        end

        def parse_twirp_body(response)
          ct = header_value(response[:headers], 'content-type')
          raw = response[:data].to_s
          return { msg: raw } unless ct == 'application/json'

          body = JSON.parse(raw, symbolize_names: true)
          { msg: body[:msg] || 'Unknown internal error', code: body[:code], meta: body[:meta] }
        rescue JSON::ParserError
          { msg: 'Unknown internal error' }
        end

        def header_value(headers, target)
          return nil unless headers.is_a?(Hash)

          _, val = headers.find { |key, _| key.to_s.downcase == target }
          val
        end
      end
    end
  end
end
