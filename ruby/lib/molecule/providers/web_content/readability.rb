# frozen_string_literal: true

require 'net/http'
require 'timeout'
require 'uri'
require_relative 'extract'
require_relative 'public_only'

module Molecule
  module Providers
    # Mozilla Readability web content extraction provider.
    module WebContent
      FETCH_LIMITS = {
        maxUrlChars: 2048,
        maxFetchBytes: 3 * 1024 * 1024,
        maxRedirects: 20
      }.freeze

      # Validates fetch/extract source and option contracts matching @molecule/api-web-content-readability.
      module ReadPlanner
        module_function

        def plan_read(source, options = nil)
          src = (source || {}).transform_keys(&:to_sym)
          url, html = validate_source(src)
          base_url = validate_base_url(src[:baseUrl])
          opts = (options || {}).transform_keys(&:to_sym)
          format, include_links = validate_options(opts)
          { url:, html:, baseUrl: base_url, format:, includeLinks: include_links }
        end

        def validate_source(src)
          has_url = src[:url].is_a?(String)
          has_html = src[:html].is_a?(String)
          raise ArgumentError, 'Pass exactly one of "url" or "html".' if has_url == has_html

          [has_url ? validate_url(src[:url].strip) : nil, has_html ? validate_html(src[:html]) : nil]
        end

        def validate_url(url)
          max = FETCH_LIMITS[:maxUrlChars]
          raise ArgumentError, "\"url\" must be 1-#{max} characters." if url.empty? || utf16_len(url) > max

          parsed = URI.parse(url)
          raise ArgumentError, '"url" must be an absolute http(s) URL.' unless parsed.is_a?(URI::HTTP) && parsed.host

          url
        rescue URI::InvalidURIError
          raise ArgumentError, '"url" must be an absolute http(s) URL.'
        end

        def validate_html(html)
          raise ArgumentError, '"html" must be non-empty text.' if html.empty?

          len = utf16_len(html)
          max = WEB_CONTENT_LIMITS[:maxHtmlChars]
          raise ArgumentError, "\"html\" is #{len} characters; the limit is #{max}." if len > max

          html
        end

        def validate_base_url(raw)
          return nil unless raw.is_a?(String) && !raw.empty?

          parsed = URI.parse(raw)
          raise ArgumentError, '"baseUrl" must be an absolute http(s) URL.' unless parsed.is_a?(URI::HTTP) &&
                                                                                   parsed.host

          raw
        rescue URI::InvalidURIError
          raise ArgumentError, '"baseUrl" must be an absolute http(s) URL.'
        end

        def validate_options(opts)
          validate_mode(opts[:mode])
          fmt = validate_format(opts[:format])
          include_links = validate_include_links(opts)
          validate_settle(opts[:settleMs])
          [fmt, include_links]
        end

        def validate_mode(mode)
          return if mode.nil? || mode == 'raw'

          raise ArgumentError, 'mode "browser" needs a browser engine; this provider never executes page ' \
                               'JavaScript. Use a Chromium-backed provider (the hosted molecule.dev one) ' \
                               'for script-rendered pages.'
        end

        def validate_format(fmt)
          return 'markdown' if fmt.nil?
          return fmt if %w[markdown text].include?(fmt)

          raise ArgumentError, '"options.format" must be "markdown" or "text".'
        end

        def validate_include_links(opts)
          return false unless opts.key?(:includeLinks) && !opts[:includeLinks].nil?
          return opts[:includeLinks] if [true, false].include?(opts[:includeLinks])

          raise ArgumentError, '"options.includeLinks" must be a boolean.'
        end

        def validate_settle(millis)
          return if millis.nil?
          unless millis.is_a?(Integer) && millis.between?(0, 5000)
            raise ArgumentError, '"options.settleMs" must be an integer from 0 to 5000.'
          end
          return unless millis.positive?

          raise ArgumentError, '"options.settleMs" waits for client-side rendering, which this provider never runs.'
        end

        def utf16_len(str) = str.encode('UTF-16LE').bytesize / 2
      end

      # Bounded manual-redirect HTTP fetcher with public-only egress enforcement.
      class BoundedFetcher
        ACCEPT = 'text/html,application/xhtml+xml,text/*;q=0.9,*/*;q=0.1'

        def initialize(cfg)
          @timeout_ms = cfg.fetch(:timeoutMs, 30_000)
          @max_fetch_bytes = cfg.fetch(:maxFetchBytes, FETCH_LIMITS[:maxFetchBytes])
          @user_agent = cfg.fetch(:userAgent, ReadabilityProvider::DEFAULT_UA)
          @allow_private = cfg[:allowPrivateNetworks] == true
          @resolver = cfg[:resolver]
          @transport = cfg[:transport]
        end

        def fetch(start_url)
          Timeout.timeout(@timeout_ms / 1000.0) { follow_hops(start_url) }
        end

        private

        def follow_hops(url)
          hop = 0
          loop do
            uri = URI.parse(url)
            PublicOnly.assert_public_literal(uri) unless @allow_private
            res = perform_hop(uri)
            location = res[:status].between?(300, 399) ? res[:headers]['location'] : nil
            return res.merge(final_url: url) unless location

            url = advance_redirect(url, location, hop)
            hop += 1
          end
        end

        def advance_redirect(current, location, hop)
          if hop >= FETCH_LIMITS[:maxRedirects]
            raise ArgumentError, "The page redirects more than #{FETCH_LIMITS[:maxRedirects]} times."
          end

          nxt = URI.join(current, location)
          raise ArgumentError, '"url" must be an absolute http(s) URL.' unless nxt.is_a?(URI::HTTP)

          nxt.to_s
        end

        def perform_hop(uri)
          headers = { 'user-agent' => @user_agent, 'accept' => ACCEPT }
          @transport ? run_transport(uri, headers) : run_net_http(uri, headers)
        end

        def run_transport(uri, headers)
          PublicOnly.resolve_public_ip(PublicOnly.bare_host(uri), @resolver) unless @allow_private
          res = @transport.call(uri.to_s, headers)
          body = res[:body].to_s.b
          check_body_size(body.bytesize)
          hdrs = (res[:headers] || {}).transform_keys(&:downcase)
          { status: res[:status].to_i, headers: hdrs, content_type: hdrs['content-type'], body: }
        end

        def run_net_http(uri, headers)
          client = Net::HTTP.new(uri.hostname, uri.port)
          client.ipaddr = PublicOnly.resolve_public_ip(PublicOnly.bare_host(uri), @resolver) unless @allow_private
          client.use_ssl = uri.scheme == 'https'
          client.max_retries = 0
          execute_net_http(client, uri, headers)
        end

        def execute_net_http(client, uri, headers)
          client.start do |http|
            http.request(Net::HTTP::Get.new(uri.request_uri, headers)) do |resp|
              hdrs = resp.each_header.to_h
              body = resp.code.to_i.between?(300, 399) && hdrs['location'] ? ''.b : read_bounded(resp)
              return { status: resp.code.to_i, headers: hdrs, content_type: hdrs['content-type'], body: }
            end
          end
        end

        def read_bounded(resp)
          buf = +''.b
          resp.read_body do |chunk|
            buf << chunk
            check_body_size(buf.bytesize)
          end
          buf
        end

        def check_body_size(size)
          return unless size > @max_fetch_bytes

          mb = format('%.0f', @max_fetch_bytes / (1024.0 * 1024.0))
          raise ArgumentError, "The page is over #{mb} MB — refused rather than read into memory."
        end
      end

      # Readability implementation of WebContentProvider matching @molecule/api-web-content-readability.
      class ReadabilityProvider
        DEFAULT_UA = 'molecule-web-content/1.0 (+https://www.molecule.dev)'

        def initialize(config = {})
          @fetcher = BoundedFetcher.new((config || {}).transform_keys(&:to_sym))
        end

        def fetch(source, options = nil)
          plan = ReadPlanner.plan_read(source, options)
          raise ArgumentError, 'Pass exactly one of "url" or "html".' unless plan[:url]

          res = @fetcher.fetch(plan[:url])
          extracted = Extractor.extract_readable(
            res[:body].force_encoding('UTF-8'),
            baseUrl: res[:final_url] || plan[:url], format: plan[:format], includeLinks: plan[:includeLinks]
          )
          build_fetch_result(plan[:url], res, extracted)
        end

        def extract(source, options = nil)
          plan = ReadPlanner.plan_read(source, options)
          raise ArgumentError, 'Pass exactly one of "url" or "html".' unless plan[:html]

          extracted = Extractor.extract_readable(
            plan[:html], baseUrl: plan[:baseUrl], format: plan[:format], includeLinks: plan[:includeLinks]
          )
          out = extracted.merge(bytes: plan[:html].bytesize)
          out[:url] = plan[:baseUrl] if plan[:baseUrl]
          out
        end

        private

        def build_fetch_result(orig_url, res, extracted)
          out = {
            url: orig_url, finalUrl: res[:final_url], statusCode: res[:status],
            title: extracted[:title], description: extracted[:description],
            content: extracted[:content], format: extracted[:format],
            links: extracted[:links], truncated: extracted[:truncated], bytes: res[:body].bytesize
          }
          out[:contentType] = res[:content_type] if res[:content_type]
          out.compact
        end
      end

      module_function

      def create_provider(config = {})
        ReadabilityProvider.new(config)
      end

      def extract_readable(html, options = {})
        Extractor.extract_readable(html, options)
      end
    end
  end
end
