# frozen_string_literal: true

require 'ipaddr'
require 'net/http'
require 'nokogiri'
require 'socket'
require 'timeout'
require 'uri'

module Molecule
  module Utilities
    # URL preview and Open Graph / Twitter Card metadata scraper with SSRF protection.
    module LinkPreview
      DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; LinkPreviewBot/1.0)'
      DEFAULT_ACCEPTED_TYPES = %w[text/html application/xhtml+xml].freeze

      # Typed error raised when link preview resolution or fetching fails.
      class Error < StandardError
        attr_reader :code, :url

        def initialize(code, message, url)
          super(message)
          @code = code
          @url = url
        end
      end

      # Synchronous and DNS-aware SSRF host/IP classification helpers.
      module SSRF
        IPV4_RE = /\A\d{1,3}(?:\.\d{1,3}){3}\z/
        DOTTED_V6_RE = /\A::(?:ffff:)?(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})\z/
        HEX_V6_RE = /\A::(?:ffff:)?(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})\z/
        PRIVATE_SUFFIXES = %w[.localhost .local .internal .intranet].freeze
        LINK_LOCAL_V6 = %w[fe8 fe9 fea feb fc fd].freeze

        module_function

        def private_host?(hostname)
          return true if hostname.nil? || hostname.empty?

          host = hostname.downcase
          return true if reserved_hostname?(host)
          return private_ipv4?(host) if IPV4_RE.match?(host)

          stripped = strip_brackets(host)
          stripped.include?(':') ? private_ipv6?(stripped) : false
        end

        def reserved_hostname?(host)
          %w[localhost broadcasthost].include?(host) || PRIVATE_SUFFIXES.any? { |sfx| host.end_with?(sfx) }
        end

        def private_ipv4?(ip)
          parts = ip.to_s.split('.').map { |seg| Integer(seg, 10, exception: false) }
          return true unless parts.length == 4 && parts.all? { |oct| oct&.between?(0, 255) }

          private_ipv4_octets?(parts[0], parts[1])
        end

        PRIVATE_V4_RANGES = [
          [169, 254..254].freeze, [172, 16..31].freeze, [192, [0, 168].freeze].freeze,
          [100, 64..127].freeze, [198, 18..19].freeze
        ].freeze

        def private_ipv4_octets?(first, second)
          [0, 10, 127].include?(first) || first >= 224 || private_ipv4_range?(first, second)
        end

        def private_ipv4_range?(first, second)
          PRIVATE_V4_RANGES.any? { |oct, matcher| oct == first && matcher.include?(second) }
        end

        def private_ipv6?(ip)
          lower = ip.to_s.downcase
          return true if %w[::1 ::].include?(lower) || LINK_LOCAL_V6.any? { |pfx| lower.start_with?(pfx) }

          mapped = mapped_ipv4(lower)
          return private_ipv4?(mapped) if mapped

          lower.start_with?('::ffff:')
        end

        def mapped_ipv4(lower)
          return Regexp.last_match(1) if DOTTED_V6_RE.match?(lower)
          return nil unless (match = HEX_V6_RE.match(lower))

          hi = match[1].to_i(16)
          lo = match[2].to_i(16)
          "#{hi >> 8}.#{hi & 255}.#{lo >> 8}.#{lo & 255}"
        end

        def private_address?(ip)
          ipv6_literal?(ip) ? private_ipv6?(ip) : private_ipv4?(ip)
        end

        def ip_literal?(hostname)
          host = strip_brackets(hostname.to_s)
          return false if host.empty? || host.include?('/')

          IPAddr.new(host)
          true
        rescue IPAddr::InvalidAddressError
          false
        end

        def ipv6_literal?(ip)
          ip.to_s.include?(':') && ip_literal?(ip)
        end

        def strip_brackets(host)
          host.start_with?('[') && host.end_with?(']') ? host[1...-1] : host
        end

        def host_resolves_to_private?(hostname, dns_lookup = nil)
          records = dns_lookup ? dns_lookup.call(hostname) : default_lookup(hostname)
          return true if records.nil? || records.empty?

          records.any? { |rec| private_address?(rec[:address] || rec['address']) }
        rescue StandardError
          true
        end

        def host_blocked?(hostname, dns_lookup = nil)
          return true if private_host?(hostname)
          return false if ip_literal?(hostname)

          host_resolves_to_private?(hostname, dns_lookup)
        end

        def default_lookup(hostname)
          Addrinfo.getaddrinfo(hostname, nil, nil, :STREAM).map do |entry|
            { address: entry.ip_address, family: entry.ipv6? ? 6 : 4 }
          end
        end
      end

      # Nokogiri-backed HTML metadata parser for Open Graph, Twitter Card, and oEmbed tags.
      module Parser
        HEAD_LIMIT = 262_144

        module_function

        def resolve_url(maybe_relative, base_url)
          return nil if maybe_relative.nil? || maybe_relative.empty?

          uri = URI.join(base_url, maybe_relative)
          normalize_uri(uri)
        rescue URI::Error, ArgumentError
          nil
        end

        def normalize_uri(uri)
          uri.path = '/' if uri.is_a?(URI::HTTP) && uri.path.empty?
          uri.to_s
        end

        def parse_html(html, final_url)
          doc = Nokogiri::HTML.parse(head_region(html.to_s))
          {
            title: extract_title(doc),
            description: extract_description(doc),
            image: resolve_url(extract_image(doc), final_url),
            siteName: first_meta(doc, 'property', 'og:site_name') || hostname_of(final_url),
            url: final_url,
            type: first_meta(doc, 'property', 'og:type') || 'website',
            oembedUrl: resolve_url(extract_oembed(doc), final_url)
          }
        end

        def extract_title(doc)
          first_meta(doc, 'property', 'og:title') ||
            first_meta(doc, 'name', 'twitter:title') ||
            title_text(doc)
        end

        def head_region(html)
          idx = html.index(%r{</head\s*>}i)
          return html[0...idx] if idx&.positive?

          html.length > HEAD_LIMIT ? html[0, HEAD_LIMIT] : html
        end

        def first_meta(doc, attr_name, attr_value)
          doc.css('meta').each do |node|
            next unless node[attr_name]&.casecmp?(attr_value)

            content = node['content']&.strip
            return content unless content.nil? || content.empty?
          end
          nil
        end

        def title_text(doc)
          text = doc.at_css('title')&.text&.strip
          text.nil? || text.empty? ? nil : text
        end

        def extract_description(doc)
          first_meta(doc, 'property', 'og:description') ||
            first_meta(doc, 'name', 'twitter:description') ||
            first_meta(doc, 'name', 'description')
        end

        def extract_image(doc)
          first_meta(doc, 'property', 'og:image') ||
            first_meta(doc, 'property', 'og:image:url') ||
            first_meta(doc, 'property', 'og:image:secure_url') ||
            first_meta(doc, 'name', 'twitter:image') ||
            first_meta(doc, 'name', 'twitter:image:src')
        end

        def extract_oembed(doc)
          doc.css('link').each do |node|
            next unless node['type']&.casecmp?('application/json+oembed')

            href = node['href']&.strip
            return href unless href.nil? || href.empty?
          end
          nil
        end

        def hostname_of(url)
          URI.parse(url).hostname
        rescue URI::InvalidURIError
          nil
        end
      end

      # HTTP transport for Fetcher with timeout, bounded body reads, and SSRF pinning.
      module Transport
        module_function

        def default_fetch(url, init, max_bytes, timeout_ms)
          uri = URI.parse(url)
          Timeout.timeout(timeout_ms.fdiv(1000)) do
            open_http(uri, init[:headers], max_bytes)
          end
        end

        def open_http(uri, headers, max_bytes)
          req = Net::HTTP::Get.new(uri.request_uri, headers)
          Net::HTTP.start(uri.hostname, uri.port, use_ssl: uri.scheme == 'https') do |http|
            http.request(req) do |resp|
              return { status: resp.code.to_i, headers: resp.each_header.to_h, body: read_capped(resp, max_bytes) }
            end
          end
        end

        def read_capped(resp, max_bytes)
          buf = +''.b
          resp.read_body do |chunk|
            remaining = max_bytes - buf.bytesize
            break if remaining <= 0

            buf << (chunk.bytesize > remaining ? chunk.byteslice(0, remaining) : chunk)
            break if buf.bytesize >= max_bytes
          end
          buf.force_encoding('UTF-8').scrub
        end
      end

      # Shared URL validation helpers for Fetcher.
      module UrlValidator
        def validate_url(raw_url, allow_private)
          uri = parse_strict_uri(raw_url)
          unless %w[http https].include?(uri.scheme)
            raise Error.new('unsupported-protocol', "Unsupported URL protocol: #{uri.scheme}:", raw_url)
          end
          return uri if allow_private || !SSRF.private_host?(uri.hostname)

          raise Error.new('private-network-blocked',
                          "Refusing to fetch private/loopback host: #{uri.hostname}", raw_url)
        end

        def parse_strict_uri(raw_url)
          uri = URI.parse(raw_url.to_s)
          invalid = !uri.scheme || (%w[http https].include?(uri.scheme) && uri.hostname.to_s.empty?)
          raise Error.new('invalid-url', "Invalid URL: #{raw_url}", raw_url.to_s) if invalid

          uri
        rescue URI::InvalidURIError
          raise Error.new('invalid-url', "Invalid URL: #{raw_url}", raw_url.to_s)
        end
      end

      # Manual-redirect HTML fetcher enforcing SSRF, timeout, content-type, and size limits.
      class Fetcher
        extend UrlValidator

        def initialize(options = {})
          @opts = options
          @fetch = options[:fetch]
          @dns_lookup = pick(:dns_lookup, :dnsLookup)
          @user_agent = pick(:user_agent, :userAgent, DEFAULT_USER_AGENT)
          @allow_private = pick(:allow_private_networks, :allowPrivateNetworks, false) == true
          configure_limits
        end

        def configure_limits
          @timeout_ms = pick(:timeout_ms, :timeoutMs, 5000)
          @max_body_bytes = pick(:max_body_bytes, :maxBodyBytes, 1_048_576)
          @max_redirects = pick(:max_redirects, :maxRedirects, 5)
          @accept = pick(:accept, :accept, 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1')
          types = pick(:accepted_content_types, :acceptedContentTypes, DEFAULT_ACCEPTED_TYPES)
          @accepted = types&.map(&:downcase)
        end

        def fetch_html(input_url)
          current_url = Parser.normalize_uri(self.class.validate_url(input_url, @allow_private))
          follow_loop(current_url)
        end

        private

        def pick(snake, camel, fallback = nil)
          return @opts[snake] if @opts.key?(snake)
          return @opts[camel] if @opts.key?(camel)

          fallback
        end

        def follow_loop(current_url)
          redirects = 0
          loop do
            check_dns(current_url)
            resp = execute_request(current_url)
            status = resp[:status].to_i
            return finalize_response(current_url, status, resp) unless (300..399).cover?(status)

            current_url = next_redirect(current_url, resp, redirects)
            redirects += 1
          end
        end

        def check_dns(current_url)
          return if @allow_private

          host = URI.parse(current_url).hostname
          return unless SSRF.host_blocked?(host, @dns_lookup)

          raise Error.new('private-network-blocked', "Refusing to fetch private/loopback host: #{host}", current_url)
        end

        def execute_request(url)
          init = { method: 'GET', redirect: 'manual', headers: request_headers }
          return invoke_custom_fetch(url, init) if @fetch

          Transport.default_fetch(url, init, @max_body_bytes, @timeout_ms)
        rescue Timeout::Error
          raise Error.new('timeout', "Request timed out after #{@timeout_ms}ms", url)
        rescue Error
          raise
        rescue StandardError => e
          raise Error.new('fetch-failed', "Fetch failed: #{e.message}", url)
        end

        def invoke_custom_fetch(url, init)
          resp = @fetch.call(url, init)
          headers = (resp[:headers] || resp['headers'] || {}).transform_keys { |key| key.to_s.downcase }
          body = (resp[:body] || resp['body'] || '').to_s
          { status: resp[:status] || resp['status'], headers:, body: body.byteslice(0, @max_body_bytes) }
        end

        def request_headers
          { 'user-agent' => @user_agent, 'accept' => @accept, 'accept-language' => 'en;q=0.9, *;q=0.5' }
        end

        def next_redirect(current_url, resp, redirects)
          location = resp[:headers]['location']
          raise Error.new('http-error', "HTTP #{resp[:status]} without Location header", current_url) unless location

          if redirects >= @max_redirects
            raise Error.new('too-many-redirects', "Exceeded #{@max_redirects} redirects", current_url)
          end

          target = Parser.resolve_url(location, current_url)
          raise Error.new('http-error', "Invalid redirect target: #{location}", current_url) unless target

          Parser.normalize_uri(self.class.validate_url(target, @allow_private))
        end

        def finalize_response(current_url, status, resp)
          raise Error.new('http-error', "HTTP #{status}", current_url) unless (200..299).cover?(status)

          ctype = extract_content_type(resp[:headers])
          validate_content_type!(ctype, current_url)
          { body: resp[:body], finalUrl: current_url, contentType: ctype }
        end

        def extract_content_type(headers)
          headers['content-type'].to_s.downcase.split(';').first.to_s.strip
        end

        def validate_content_type!(ctype, current_url)
          return unless @accepted && (ctype.empty? || @accepted.none? { |prefix| ctype.start_with?(prefix) })

          raise Error.new('unsupported-content-type',
                          "Unsupported content-type: #{ctype.empty? ? '(none)' : ctype}", current_url)
        end
      end

      module_function

      def private_host?(hostname) = SSRF.private_host?(hostname)
      def private_ipv4?(ip) = SSRF.private_ipv4?(ip)
      def private_ipv6?(ip) = SSRF.private_ipv6?(ip)
      def private_address?(ip) = SSRF.private_address?(ip)
      def ip_literal?(hostname) = SSRF.ip_literal?(hostname)
      def host_resolves_to_private?(hostname, dns_lookup = nil) = SSRF.host_resolves_to_private?(hostname, dns_lookup)
      def host_blocked?(hostname, dns_lookup = nil) = SSRF.host_blocked?(hostname, dns_lookup)
      def resolve_url(maybe_relative, base_url) = Parser.resolve_url(maybe_relative, base_url)
      def parse_html(html, final_url) = Parser.parse_html(html, final_url)
      def validate_url(raw_url, allow_private) = Fetcher.validate_url(raw_url, allow_private)

      def fetch_html(input_url, **options)
        Fetcher.new(options).fetch_html(input_url).slice(:body, :finalUrl)
      end

      def get_link_preview(url, **options)
        cache = options[:cache]
        cached = cache&.get(url)
        return cached if cached

        fetched = fetch_html(url, **options)
        preview = parse_html(fetched[:body], fetched[:finalUrl])
        cache&.set(url, preview, options[:cache_ttl_ms] || options[:cacheTtlMs] || 600_000)
        preview
      end
    end
  end
end
