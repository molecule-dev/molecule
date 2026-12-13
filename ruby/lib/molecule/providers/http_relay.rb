# frozen_string_literal: true

require 'base64'
require 'json'
require 'uri'
require_relative '../http'

module Molecule
  module Providers
    # Typed error raised when the egress relay refuses, fails, or cannot relay a request.
    class RelayError < TypeError
      attr_reader :kind, :status, :code
      attr_accessor :request, :response, :is_aborted, :is_timeout

      def initialize(kind, message, status = nil)
        @kind = kind
        @status = status
        @code = "RELAY_#{kind.upcase}"
        super(message)
      end
    end

    # Portable URL, credential, and header helpers for @molecule/api-http-relay.
    module RelayHelpers
      RELAY_URL_ENV = 'MOLECULE_EGRESS_RELAY_URL'
      RELAY_CREDENTIAL_ENV = 'MOLECULE_EGRESS_CREDENTIAL'
      DEFAULT_MAX_REDIRECTS = 5
      REDIRECT_STATUSES = [301, 302, 303, 307, 308].freeze
      NULL_BODY_STATUSES = [101, 103, 204, 205, 304].freeze
      RELAY_RESPONSE_HEADERS = %w[
        x-relay-status x-relay-error access-control-allow-origin access-control-allow-methods
        access-control-allow-headers access-control-expose-headers access-control-max-age
      ].freeze
      BODY_HEADERS = %w[content-type content-length content-encoding content-language].freeze
      CROSS_ORIGIN_DROP = %w[authorization cookie proxy-authorization].freeze
      STATUS_TEXT = {
        200 => 'OK', 201 => 'Created', 202 => 'Accepted', 204 => 'No Content', 206 => 'Partial Content',
        301 => 'Moved Permanently', 302 => 'Found', 303 => 'See Other', 304 => 'Not Modified',
        307 => 'Temporary Redirect', 308 => 'Permanent Redirect', 400 => 'Bad Request', 401 => 'Unauthorized',
        402 => 'Payment Required', 403 => 'Forbidden', 404 => 'Not Found', 405 => 'Method Not Allowed',
        409 => 'Conflict', 410 => 'Gone', 413 => 'Content Too Large', 415 => 'Unsupported Media Type',
        422 => 'Unprocessable Content', 429 => 'Too Many Requests', 500 => 'Internal Server Error',
        501 => 'Not Implemented', 502 => 'Bad Gateway', 503 => 'Service Unavailable', 504 => 'Gateway Timeout'
      }.freeze

      module_function

      def status_text_for(status) = STATUS_TEXT.fetch(status, '')

      def authorization_for(credential)
        value = credential.strip.sub(/\ABasic\s+/i, '')
        encoded = value.include?(':') ? Base64.strict_encode64(value) : value
        "Basic #{encoded}"
      end

      def resolve_relay_config(options)
        url = read_opt_or_env(options, :relayUrl, RELAY_URL_ENV)
        cred = read_opt_or_env(options, :credential, RELAY_CREDENTIAL_ENV)
        raise_missing_config!(url, cred)
        { relay_url: parse_relay_url!(url), authorization: authorization_for(cred) }
      end

      def raise_missing_config!(url, cred)
        if url.nil?
          raise RelayError.new('config', "No egress relay URL is configured. Set #{RELAY_URL_ENV} or pass relayUrl.")
        end

        return unless cred.nil?

        raise RelayError.new('config',
                             "No egress credential is configured. Set #{RELAY_CREDENTIAL_ENV} or pass credential.")
      end

      def read_opt_or_env(options, key, env_key)
        val = options.key?(key) && !options[key].nil? ? options[key] : ENV.fetch(env_key, nil)
        val.to_s.empty? ? nil : val
      end

      def parse_relay_url!(raw)
        uri = URI.parse(raw)
        raise RelayError.new('config', "#{RELAY_URL_ENV} is not a valid URL.") unless uri.scheme && uri.host

        uri
      rescue URI::InvalidURIError
        raise RelayError.new('config', "#{RELAY_URL_ENV} is not a valid URL.")
      end

      def same_origin?(first, second)
        first.scheme == second.scheme && first.host == second.host && first.port == second.port
      end

      def relay_endpoint?(url, relay_url)
        same_origin?(url, relay_url) && url.path.sub(%r{/+\z}, '') == relay_url.path.sub(%r{/+\z}, '')
      end

      def upstream_headers(headers)
        headers.each_with_object({}) do |(key, val), out|
          down = key.to_s.downcase
          out[down] = val unless RELAY_RESPONSE_HEADERS.include?(down)
        end
      end

      def drop_headers!(headers, names)
        names.each { |name| headers.delete(name) }
      end

      def header_value(headers, target)
        return nil unless headers.is_a?(Hash)

        _, val = headers.find { |key, _| key.to_s.downcase == target }
        val
      end
    end

    # Validates relay envelope status and error headers per the egress-relay protocol.
    module RelayProtocol
      module_function

      def validate_response!(res)
        status = res.fetch(:status)
        if RelayHelpers.header_value(res[:headers], 'x-relay-error') == '1'
          raise RelayError.new('refused', refusal_message(res[:data], status), status)
        end

        return if status == 200

        raise RelayError.new(
          'unavailable',
          "The egress relay answered HTTP #{status} without a relay error; it may be down or the URL may be wrong.",
          status
        )
      end

      def parse_status!(res)
        raw = RelayHelpers.header_value(res[:headers], 'x-relay-status').to_s
        code = Integer(raw, 10, exception: false)
        return code if code&.between?(200, 599)

        msg = 'The egress relay answered without a valid X-Relay-Status header; ' \
              'check that the relay URL points at the relay.'
        raise RelayError.new('protocol', msg, res.fetch(:status))
      end

      def refusal_message(text, status)
        parsed = JSON.parse(text.to_s, symbolize_names: true)
        return parsed[:error] if parsed.is_a?(Hash) && parsed[:error].is_a?(String) && !parsed[:error].empty?

        fallback_refusal(text, status)
      rescue JSON::ParserError
        fallback_refusal(text, status)
      end

      def fallback_refusal(text, status)
        trimmed = text.to_s.strip
        trimmed.empty? ? "The egress relay refused the request (HTTP #{status})." : trimmed
      end
    end

    # Client-side redirect transition logic for relayed hops.
    module RelayRedirects
      module_function

      def redirectable?(status, location, redirect)
        return false unless RelayHelpers::REDIRECT_STATUSES.include?(status) && !location.nil?
        return false if redirect == 'manual'
        return true unless redirect == 'error'

        raise RelayError.new('redirect',
                             "The server answered with a redirect (HTTP #{status}) and redirect is set to \"error\".")
      end

      def next_hop(hop, status, location, limit_state)
        followed, max_redirects = limit_state
        if followed >= max_redirects
          raise RelayError.new('redirect', "Too many redirects (more than #{max_redirects}).")
        end

        target = resolve_redirect_uri!(hop[:url], location)
        headers = hop[:headers].dup
        method, body = adjusted_body(hop, status, headers)
        drop_cross_origin!(hop[:url], target, headers)
        { url: target, method:, headers:, body: }
      end

      def resolve_redirect_uri!(base, location)
        target = URI.join(base.to_s, location)
        return target if %w[http https].include?(target.scheme)

        raise RelayError.new('redirect', "A redirect to a #{target.scheme}: URL cannot be followed.")
      rescue URI::Error
        raise RelayError.new('redirect', 'The redirect location is not a valid URL.')
      end

      def adjusted_body(hop, status, headers)
        return [hop[:method], hop[:body]] unless [301, 302, 303].include?(status) && hop[:method] != 'HEAD'

        RelayHelpers.drop_headers!(headers, RelayHelpers::BODY_HEADERS)
        ['GET', nil]
      end

      def drop_cross_origin!(origin_uri, target_uri, headers)
        return if RelayHelpers.same_origin?(origin_uri, target_uri)

        RelayHelpers.drop_headers!(headers, RelayHelpers::CROSS_ORIGIN_DROP)
      end

      def build_answer(answer, hop, redirected)
        null_body = hop[:method] == 'HEAD' || RelayHelpers::NULL_BODY_STATUSES.include?(answer[:status])
        { status: answer[:status], statusText: RelayHelpers.status_text_for(answer[:status]),
          headers: answer[:headers], body: null_body ? nil : answer[:body],
          url: hop[:url].to_s, redirected: }
      end
    end

    # Executes individual relay hops and client-side redirect following.
    class RelayTransport
      def initialize(options)
        @options = options
        @transport = options[:transport] || default_transport
        @max_redirects = options.fetch(:maxRedirects, RelayHelpers::DEFAULT_MAX_REDIRECTS)
      end

      def relay_fetch(url, **init)
        uri = parse_http_uri(url)
        return passthrough(url, init) unless uri

        config = RelayHelpers.resolve_relay_config(@options)
        return passthrough(url, init) if bypass?(uri, config[:relay_url])

        hop = prepare_hop(uri, init)
        follow_redirects(config, hop, init[:signal], init.fetch(:redirect, 'follow'))
      end

      private

      def default_transport
        current = Molecule::HTTP.client
        current.is_a?(HttpRelay) ? Molecule::HTTP::DEFAULT : current
      end

      def parse_http_uri(raw)
        uri = URI.parse(raw.to_s)
        %w[http https].include?(uri.scheme) ? uri : nil
      rescue URI::InvalidURIError
        nil
      end

      def bypass?(uri, relay_url)
        RelayHelpers.relay_endpoint?(uri, relay_url) || @options[:bypass]&.call(uri)
      end

      def passthrough(url, init)
        res = @transport.request(url.to_s, **init, responseType: 'text')
        passthrough_result(url, res)
      rescue Molecule::HTTP::Error => e
        raise unless e.response

        passthrough_result(url, e.response)
      end

      def passthrough_result(url, res)
        { status: res[:status], statusText: res[:statusText].to_s,
          headers: normalize_headers(res[:headers] || {}), body: res[:data], url: url.to_s, redirected: false }
      end

      def prepare_hop(uri, init)
        raise Molecule::HTTP::AbortError if init[:signal]&.aborted?

        method = init.fetch(:method, 'GET').to_s.upcase
        headers = normalize_headers(init[:headers] || {})
        body = extract_body!(init[:body], method)
        { url: uri, method:, headers:, body: }
      end

      def extract_body!(body, method)
        return nil if body.nil?

        if body.respond_to?(:read)
          msg = 'A streaming (ReadableStream) request body cannot be sent through the egress relay. ' \
                'Buffer it first (a string, ArrayBuffer, Uint8Array, Blob, FormData or URLSearchParams).'
          raise RelayError.new('unsupported', msg)
        end

        raise TypeError, 'Request with GET/HEAD method cannot have body.' if %w[GET HEAD].include?(method)

        body.to_s.b
      end

      def follow_redirects(config, hop, signal, redirect)
        followed = 0
        loop do
          answer = perform_hop(config, hop, signal)
          loc = answer[:headers]['location']
          return RelayRedirects.build_answer(answer, hop, followed.positive?) unless can_follow?(answer, loc, redirect)

          hop = RelayRedirects.next_hop(hop, answer[:status], loc, [followed, @max_redirects])
          followed += 1
        end
      end

      def can_follow?(answer, loc, redirect)
        RelayRedirects.redirectable?(answer[:status], loc, redirect)
      end

      def perform_hop(config, hop, signal)
        raise Molecule::HTTP::AbortError if signal&.aborted?

        send_hop(config, hop, signal)
      end

      def send_hop(config, hop, signal)
        res = dispatch_relay(config, hop_payload(hop), signal)
        RelayProtocol.validate_response!(res)
        upstream_status = RelayProtocol.parse_status!(res)
        { status: upstream_status, headers: RelayHelpers.upstream_headers(res[:headers] || {}), body: res[:data] }
      end

      def hop_payload(hop)
        payload = { url: hop[:url].to_s, method: hop[:method], headers: hop[:headers] }
        payload[:bodyBase64] = Base64.strict_encode64(hop[:body]) unless hop[:body].nil?
        JSON.generate(payload)
      end

      def dispatch_relay(config, payload, signal)
        headers = { 'content-type' => 'application/json', 'authorization' => config[:authorization] }
        @transport.request(config[:relay_url].to_s, method: 'POST', headers:, body: payload,
                                                    signal:, redirect: 'manual', responseType: 'text')
      rescue StandardError => e
        handle_transport_error(e, signal)
      end

      def handle_transport_error(error, signal)
        return error.response if error.is_a?(Molecule::HTTP::Error) && error.response
        raise error if signal&.aborted?

        raise RelayError.new('unavailable', 'The egress relay could not be reached.')
      end

      def normalize_headers(headers)
        headers.transform_keys { |key| key.to_s.downcase }
      end
    end

    # @molecule/api-http client sending requests through the molecule.dev egress relay.
    class HttpRelay
      def self.relay_error?(error) = error.is_a?(RelayError)

      def initialize(**relay_options)
        @relay = RelayTransport.new(relay_options)
      end

      def relay_fetch(url, **init) = @relay.relay_fetch(url, **init)

      def request(url, **options)
        full_url = with_params(options[:baseURL] ? "#{options[:baseURL]}#{url}" : url, options[:params])
        request_info = options.merge(url: full_url)
        answer = send_relayed(full_url, options)
        build_http_response(answer, options.fetch(:responseType, 'json'), request_info)
      rescue RelayError => e
        e.request = request_info
        raise
      rescue Molecule::HTTP::AbortError
        raise Molecule::HTTP::Error.new('Request aborted', request: request_info)
      end

      %i[get delete].each do |verb|
        define_method(verb) { |url, **options| request(url, **options, method: verb.to_s.upcase) }
      end

      %i[post put patch].each do |verb|
        define_method(verb) { |url, body = nil, **options| request(url, **options, method: verb.to_s.upcase, body:) }
      end

      private

      def send_relayed(full_url, options)
        payload, outgoing = prepare_request_body(options[:body], options.fetch(:headers, {}))
        @relay.relay_fetch(full_url, method: options.fetch(:method, 'GET'), headers: outgoing,
                                     body: payload, signal: options[:signal],
                                     redirect: resolve_redirect(options[:redirect]))
      end

      def resolve_redirect(value)
        %w[manual error].include?(value) ? value : 'follow'
      end

      def with_params(url, params)
        return url unless params.is_a?(Hash)

        pairs = params.compact.map { |key, val| [key.to_s, val.to_s] }
        return url if pairs.empty?

        "#{url}#{url.include?('?') ? '&' : '?'}#{URI.encode_www_form(pairs)}"
      end

      def prepare_request_body(body, headers)
        outgoing = {}
        payload = serialize_body(body, outgoing)
        headers.each { |key, val| outgoing[key.to_s.downcase] = val }
        [payload, outgoing]
      end

      def serialize_body(body, outgoing)
        return nil if body.nil?
        return body if body.respond_to?(:read) || (body.is_a?(String) && body.encoding == Encoding::ASCII_8BIT)

        outgoing['content-type'] = 'application/json'
        body.is_a?(String) ? body : JSON.generate(body)
      end

      def build_http_response(answer, response_type, request_info)
        data = parse_response_body(answer[:body], response_type)
        http_res = { status: answer[:status], statusText: answer[:statusText],
                     headers: answer[:headers], data:, request: request_info }
        return http_res if answer[:status].between?(200, 299)

        raise Molecule::HTTP::Error.new("HTTP #{answer[:status]}: #{answer[:statusText]}",
                                        request: request_info, response: http_res)
      end

      def parse_response_body(raw, response_type)
        case response_type
        when 'text' then raw.to_s.dup.force_encoding('UTF-8')
        when 'blob', 'arraybuffer', 'arrayBuffer' then raw.to_s.b
        else parse_json_or_nil(raw)
        end
      end

      def parse_json_or_nil(raw)
        text = raw.to_s
        return nil if text.empty?

        JSON.parse(text, symbolize_names: true)
      rescue JSON::ParserError
        nil
      end
    end
  end
end
