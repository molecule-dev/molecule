# frozen_string_literal: true

require 'net/http'
require 'timeout'
require 'time'
require_relative '../uptime'

module Molecule
  module Providers
    # Keep one deadline across all hops. Verify each destination and retain its hostname for TLS.
    class UptimeFetch
      DEFAULT_AGENT = 'molecule-uptime-probe/1.0 (@molecule/api-uptime-fetch)'

      def initialize(allow_private_targets: false, user_agent: DEFAULT_AGENT, resolve: nil)
        @agent = user_agent
        @resolve = resolve || Uptime.method(:resolve_public_address) unless allow_private_targets
      end

      def probe(raw)
        checked = Uptime.validate(raw)
        raise ArgumentError, checked[:message] unless checked[:ok]

        Probe.new(checked[:spec], @agent, @resolve).run
      end

      # A probe owns its redirect and timing state.
      class Probe
        class Failure < StandardError; end
        REDIRECT = [301, 302, 303, 307, 308].freeze
        HEADERS = %w[content-type server content-length location].freeze

        def initialize(spec, agent, resolve)
          @spec = spec
          @agent = agent
          @resolve = resolve
          @url = URI.parse(spec[:url])
          @method = spec[:method]
          @redirects = 0
        end

        def run
          @started = now
          Timeout.timeout(@spec[:timeoutMs].fdiv(1000)) { follow }
        rescue Timeout::Error
          failure("Timed out after #{@spec[:timeoutMs]}ms.")
        rescue SystemCallError => e
          failure(e.class.name.split('::').last)
        rescue Failure, IOError, SocketError, OpenSSL::SSL::SSLError => e
          failure(e.message)
        end

        private

        def now = Process.clock_gettime(Process::CLOCK_MONOTONIC, :millisecond)

        def follow
          loop do
            response = request
            return response unless response[:location]

            redirect(response[:location], response[:code])
          end
        end

        def request
          client = Net::HTTP.new(@url.hostname, @url.port, nil)
          client.ipaddr = destination if @resolve
          client.use_ssl = @url.scheme == 'https'
          client.max_retries = 0
          client.start do |http|
            http.request(build_request) { |response| return inspect_response(response, http) }
          end
        end

        def destination
          address = @resolve.call(@url.hostname)
          return address.fetch(:address) if address

          raise Failure, %("#{@url.host}" does not resolve to a public address — refused.)
        rescue SocketError
          raise Failure, %("#{@url.host}" does not resolve to a public address — refused.)
        end

        def build_request
          klass = @method == 'GET' ? Net::HTTP::Get : Net::HTTP::Head
          klass.new(@url.request_uri, 'User-Agent' => @agent, 'Accept' => '*/*',
                                      'Connection' => 'close', 'Accept-Encoding' => 'identity')
        end

        def inspect_response(response, client)
          code = response.code.to_i
          if REDIRECT.include?(code) && response['location'] && @redirects < Uptime::LIMITS[:maxRedirects]
            return { location: response['location'], code: }
          end

          cert = client.peer_cert if client.use_ssl?
          body = read_body(response)
          result(code, response.to_hash.slice(*HEADERS).transform_values(&:first), body, cert)
        end

        def redirect(location, code)
          target = URI.join(@url, location)
          raise Failure, "Redirect to a non-http(s) URL (#{target.scheme}:) — refused." unless target.is_a?(URI::HTTP)

          @method = 'GET' if code == 303
          @redirects += 1
          @url = target
        rescue URI::Error
          raise Failure, %(Redirect to an invalid URL: "#{location}".)
        end

        def read_body(response)
          bytes = ''.b
          response.read_body do |chunk|
            bytes << chunk.byteslice(0, Uptime::LIMITS[:maxBodyBytes] - bytes.bytesize)
            break if bytes.bytesize >= Uptime::LIMITS[:maxBodyBytes]
          end
          bytes
        end

        def basic
          fields = { checkedAt: Time.now.utc.iso8601(3), url: @spec[:url], method: @method }
          fields.merge!(finalUrl: @url.to_s, redirects: @redirects) if @redirects.positive?
          fields
        end

        def failure(message) = basic.merge(status: 'down', message:)

        def result(code, headers, body, cert)
          observation = { httpStatus: code, latencyMs: now - @started }
          observation[:expectTextMatched] = body.include?(@spec[:expectText].b) if @spec[:expectText]
          details = { redirects: @redirects, bodyBytesRead: body.bytesize }
          details[:headers] = headers unless headers.empty?
          details[:tls] = tls(cert) if cert
          basic.merge(details, observation, Uptime.derive(observation, @spec))
        end

        def attribute(name, key) = name.to_a.assoc(key)&.[](1)

        def tls(cert)
          { subject: attribute(cert.subject, 'CN'), issuer: attribute(cert.issuer, 'O'),
            validTo: cert.not_after.utc.iso8601(3),
            daysRemaining: ((cert.not_after - Time.now) / 86_400).floor }.compact
        end
      end
    end
  end
end
