# frozen_string_literal: true

require 'json'
require 'nokogiri'
require 'uri'
require_relative 'link_preview'

module Molecule
  module Utilities
    # oEmbed consumer with built-in provider registry, HTML discovery, SSRF guard, and HTML sanitization.
    module OEmbed
      DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; oEmbedBot/1.0)'
      VALID_TYPES = %w[photo video link rich].freeze
      NUMERIC_FIELDS = %w[width height thumbnail_width thumbnail_height cache_age].freeze
      SSRF = LinkPreview::SSRF

      # Typed error raised when oEmbed discovery, fetching, or payload validation fails.
      class Error < StandardError
        attr_reader :code, :url

        def initialize(code, message, url)
          super(message)
          @code = code
          @url = url
        end
      end

      # Built-in provider URL patterns and endpoint builders.
      module Providers
        BUILTIN_PROVIDERS = [
          { name: 'YouTube',
            match: %r{\Ahttps?://(?:www\.)?youtube\.com/(?:watch\?|embed/|shorts/|playlist\?)}i,
            endpoint: 'https://www.youtube.com/oembed?format=json' },
          { name: 'YouTube',
            match: %r{\Ahttps?://youtu\.be/}i,
            endpoint: 'https://www.youtube.com/oembed?format=json' },
          { name: 'Vimeo',
            match: %r{\Ahttps?://(?:www\.)?vimeo\.com/(?:\d+|channels/|groups/)}i,
            endpoint: 'https://vimeo.com/api/oembed.json' },
          { name: 'Twitter',
            match: %r{\Ahttps?://(?:www\.)?(?:twitter\.com|x\.com)/[^/]+/status/\d+}i,
            endpoint: 'https://publish.twitter.com/oembed?format=json' },
          { name: 'SoundCloud',
            match: %r{\Ahttps?://(?:www\.)?soundcloud\.com/}i,
            endpoint: 'https://soundcloud.com/oembed?format=json' },
          { name: 'Spotify',
            match: %r{\Ahttps?://open\.spotify\.com/(?:track|album|artist|playlist|episode|show)/}i,
            endpoint: 'https://open.spotify.com/oembed' },
          { name: 'CodePen',
            match: %r{\Ahttps?://codepen\.io/[^/]+/(?:pen|details|full)/}i,
            endpoint: 'https://codepen.io/api/oembed?format=json' }
        ].freeze

        module_function

        def find_provider(url, providers = [])
          (providers || []).find { |prov| prov[:match].match?(url) } ||
            BUILTIN_PROVIDERS.find { |prov| prov[:match].match?(url) }
        end

        def build_provider_endpoint(provider, target_url, max_width = nil, max_height = nil)
          sep = provider[:endpoint].include?('?') ? '&' : '?'
          params = [['url', target_url]]
          params << ['maxwidth', max_width.to_s] if max_width.is_a?(Numeric)
          params << ['maxheight', max_height.to_s] if max_height.is_a?(Numeric)
          "#{provider[:endpoint]}#{sep}#{URI.encode_www_form(params)}"
        end
      end

      # Nokogiri-based oEmbed discovery and conservative HTML sanitizer.
      module Markup
        SCRIPT_BLOCK_RE = %r{<script\b[^>]*>.*?</script\s*>}mi
        SCRIPT_TAG_RE = %r{<script\b[^>]*/?>}i

        module_function

        def discover_oembed_url(html, base_url)
          head = LinkPreview::Parser.head_region(html.to_s)
          doc = Nokogiri::HTML.parse(head)
          href = LinkPreview::Parser.extract_oembed(doc)
          LinkPreview::Parser.resolve_url(href, base_url)
        end

        def sanitize_html(html)
          return '' if html.nil? || html.empty?

          out = html.gsub(SCRIPT_BLOCK_RE, '').gsub(SCRIPT_TAG_RE, '')
          out = strip_event_handlers(out)
          neutralize_javascript_urls(out)
        end

        def strip_event_handlers(text)
          text.gsub(/\s+on[a-z]+\s*=\s*"[^"]*"/i, '')
              .gsub(/\s+on[a-z]+\s*=\s*'[^']*'/i, '')
              .gsub(/\s+on[a-z]+\s*=\s*[^\s>]+/i, '')
        end

        def neutralize_javascript_urls(text)
          text.gsub(/(\s(?:href|src)\s*=\s*)(["'])\s*javascript:[^"']*\2/i, '\1\2about:blank\2')
              .gsub(/(\s(?:href|src)\s*=\s*)javascript:[^\s>]+/i, '\1about:blank')
        end
      end

      # Payload validator and normalizer for JSON oEmbed responses.
      module Payload
        module_function

        def parse_oembed(raw, source_url)
          parsed = decode_json(raw, source_url)
          validate_object(parsed, source_url)
          normalize_fields(parsed)
        end

        def decode_json(raw, source_url)
          JSON.parse(raw)
        rescue JSON::ParserError
          raise Error.new('invalid-oembed-payload', 'oEmbed payload is not valid JSON', source_url)
        end

        def validate_object(parsed, source_url)
          unless parsed.is_a?(Hash)
            raise Error.new('invalid-oembed-payload', 'oEmbed payload is not a JSON object', source_url)
          end

          type = parsed['type']
          return if type.is_a?(String) && VALID_TYPES.include?(type)

          raise Error.new('invalid-oembed-payload', "oEmbed payload has invalid type: #{type}", source_url)
        end

        def normalize_fields(parsed)
          result = parsed.dup
          result['version'] = '1.0' unless result['version'].is_a?(String)
          sanitize_html_field(result)
          coerce_numeric_fields(result)
          result
        end

        def sanitize_html_field(result)
          if result['html'].is_a?(String)
            result['html'] = Markup.sanitize_html(result['html'])
          else
            result.delete('html')
          end
        end

        def coerce_numeric_fields(result)
          NUMERIC_FIELDS.each do |key|
            val = result[key]
            result[key] = val.to_i if val.is_a?(String) && /\A\d+\z/.match?(val)
          end
        end
      end

      # SSRF-guarded text fetcher mirroring LinkPreview::Fetcher with OEmbedError codes.
      module Fetcher
        module_function

        def validate_url(raw_url, allow_private)
          LinkPreview::Fetcher.validate_url(raw_url, allow_private)
        rescue LinkPreview::Error => e
          raise Error.new(e.code, e.message, e.url)
        end

        def fetch_text(input_url, **options)
          opts = normalize_fetch_options(options)
          LinkPreview::Fetcher.new(opts).fetch_html(input_url)
        rescue LinkPreview::Error => e
          raise Error.new(e.code, e.message, e.url)
        end

        def normalize_fetch_options(options)
          accepted = options[:accepted_content_types] || options[:acceptedContentTypes]
          {
            user_agent: options[:user_agent] || options[:userAgent] || DEFAULT_USER_AGENT,
            max_body_bytes: options[:max_body_bytes] || options[:maxBodyBytes] || 262_144,
            accept: options[:accept] || '*/*',
            accepted_content_types: accepted,
            **options.slice(:fetch, :dns_lookup, :dnsLookup, :timeout_ms, :timeoutMs,
                            :max_redirects, :maxRedirects, :allow_private_networks, :allowPrivateNetworks)
          }
        end
      end

      # Resolves an input URL to its oEmbed endpoint via providers or HTML discovery.
      module Resolver
        HTML_TYPES = %w[text/html application/xhtml+xml].freeze
        JSON_TYPES = %w[application/json text/javascript application/javascript].freeze

        module_function

        def resolve(url, options)
          allow_private = (options[:allow_private_networks] || options[:allowPrivateNetworks]) == true
          Fetcher.validate_url(url, allow_private)
          endpoint = resolve_endpoint(url, options)
          json = Fetcher.fetch_text(endpoint, **options, accept: 'application/json,*/*;q=0.1',
                                                         accepted_content_types: JSON_TYPES)
          Payload.parse_oembed(json[:body], endpoint)
        end

        def resolve_endpoint(url, options)
          max_w = options[:max_width] || options[:maxWidth]
          max_h = options[:max_height] || options[:maxHeight]
          prov = Providers.find_provider(url, options[:providers])
          return Providers.build_provider_endpoint(prov, url, max_w, max_h) if prov

          discover_endpoint(url, options, max_w, max_h)
        end

        def discover_endpoint(url, options, max_w, max_h)
          max_bytes = options[:max_body_bytes] || options[:maxBodyBytes] || 1_048_576
          html = Fetcher.fetch_text(url, **options, max_body_bytes: max_bytes, accepted_content_types: HTML_TYPES)
          discovered = Markup.discover_oembed_url(html[:body], html[:finalUrl])
          raise Error.new('no-oembed-endpoint', 'No oEmbed discovery link found on page', url) unless discovered

          append_dimensions(discovered, max_w, max_h)
        end

        def append_dimensions(discovered, max_w, max_h)
          return discovered unless max_w.is_a?(Numeric) || max_h.is_a?(Numeric)

          uri = URI.parse(discovered)
          params = URI.decode_www_form(uri.query || '')
          params = set_param(params, 'maxwidth', max_w.to_s) if max_w.is_a?(Numeric)
          params = set_param(params, 'maxheight', max_h.to_s) if max_h.is_a?(Numeric)
          uri.query = URI.encode_www_form(params)
          uri.to_s
        rescue URI::InvalidURIError
          discovered
        end

        def set_param(params, key, value)
          filtered = params.reject { |k, _| k == key }
          filtered << [key, value]
        end
      end

      BUILTIN_PROVIDERS = Providers::BUILTIN_PROVIDERS

      module_function

      def private_host?(hostname) = SSRF.private_host?(hostname)
      def private_ipv4?(ip) = SSRF.private_ipv4?(ip)
      def private_ipv6?(ip) = SSRF.private_ipv6?(ip)
      def private_address?(ip) = SSRF.private_address?(ip)
      def ip_literal?(hostname) = SSRF.ip_literal?(hostname)
      def host_resolves_to_private?(hostname, dns_lookup = nil) = SSRF.host_resolves_to_private?(hostname, dns_lookup)
      def host_blocked?(hostname, dns_lookup = nil) = SSRF.host_blocked?(hostname, dns_lookup)
      def find_provider(url, providers = []) = Providers.find_provider(url, providers)

      def build_provider_endpoint(provider, target_url, max_width = nil, max_height = nil)
        Providers.build_provider_endpoint(provider, target_url, max_width, max_height)
      end

      def discover_oembed_url(html, base_url) = Markup.discover_oembed_url(html, base_url)
      def sanitize_html(html) = Markup.sanitize_html(html)
      def validate_url(raw_url, allow_private) = Fetcher.validate_url(raw_url, allow_private)
      def fetch_text(input_url, **) = Fetcher.fetch_text(input_url, **)

      def oembed(url, **options)
        cache = options[:cache]
        cached = cache&.get(url)
        return cached if cached

        response = Resolver.resolve(url, options)
        cache&.set(url, response, options[:cache_ttl_ms] || options[:cacheTtlMs] || 600_000)
        response
      end
    end
  end
end
