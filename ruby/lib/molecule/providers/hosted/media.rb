# frozen_string_literal: true

require 'base64'
require_relative 'service'

module Molecule
  module Providers
    module Hosted
      # Shared validation and billing guidance for hosted document and image services.
      class Media < Service
        def initialize(**config)
          super(timeoutMs: 60_000, **config)
        end

        private

        def hint(status)
          return super unless status == 402

          "The molecule project's owner has used the included allowance. Enable usage billing on molecule.dev, " \
            "or bond your own #{self.class::ALTERNATIVE}."
        end

        def invalid(message)
          raise ServiceError.new(message, 400, 'hostedServices.error.invalidInput')
        end

        def oversized(message)
          raise ServiceError.new(message, 413, 'hostedServices.error.inputTooLarge')
        end

        def length(value) = value.encode('UTF-16LE').bytesize / 2
      end

      # A transform returns metadata. Convenience operations return just the output bytes.
      class Image < Media
        ALTERNATIVE = 'image provider (e.g. @molecule/api-image-sharp)'
        SCOPE = 'image'
        LIMIT = 'Images are limited to 8 MB and pipelines to 6 operations.'

        def initialize(**config)
          super(timeoutMs: 30_000, **config)
        end

        def transform(input, ops)
          invalid('The image is empty.') if input.empty?
          oversized("The image is #{input.bytesize} bytes; the limit is 8388608.") if input.bytesize > 8_388_608
          invalid('"ops" must be a non-empty array of pipeline steps.') unless ops.is_a?(Array) && !ops.empty?
          oversized("#{ops.size} ops is over the limit of 6.") if ops.size > 6
          request('image/transform', image: Base64.strict_encode64(input), ops:)
        end

        def get_metadata(*)
          invalid('The hosted image service does not serve metadata-only reads — every transform() response ' \
                  "carries the final image's width, height, format and bytes.")
        end

        %w[resize crop optimize rotate flip flop].each do |op|
          define_method(op) { |input, options = nil| binary(input, op:, **(options || {})) }
        end

        def convert(input, format, quality = nil)
          binary(input, **{ op: 'convert', format:, quality: }.compact)
        end

        def thumbnail(input, size) = binary(input, op: 'thumbnail', size:)

        private

        def binary(input, step) = Base64.decode64(transform(input, [step]).fetch(:data))
      end

      # Validate the source before sharing it with the rendering or extraction broker.
      class Page < Media
        EXCLUSIVE = 'Pass exactly one of "url" or "html".'

        private

        def valid_source?(source)
          source.is_a?(Hash) && source[:url].is_a?(String) != source[:html].is_a?(String)
        end

        def source_body(source)
          invalid(EXCLUSIVE) unless valid_source?(source)
          if source[:url]
            invalid('"url" must be 1-2048 characters.') unless length(source[:url]).between?(1, 2048)
            validate_url(:url, source[:url])
            source.slice(:url)
          else
            validate_html(source[:html])
            source.slice(:html)
          end
        end

        def validate_html(html)
          invalid('"html" must be non-empty text.') if html.empty?
          size = length(html)
          oversized(%("html" is #{size} characters; the limit is 2000000.)) if size > 2_000_000
        end

        def validate_url(key, value)
          parsed = URI(value)
          return if parsed.is_a?(URI::HTTP) && parsed.hostname

          invalid(%("#{key}" must be an absolute http(s) URL.))
        rescue URI::InvalidURIError, ArgumentError
          invalid(%("#{key}" must be an absolute http(s) URL.))
        end

        def integer(options, key, low, high)
          return unless options.key?(key)

          value = options[key]
          return if value.is_a?(Integer) && value.between?(low, high)

          invalid(%("options.#{key}" must be an integer from #{low} to #{high}.))
        end

        def boolean(options, key)
          invalid(%("options.#{key}" must be a boolean.)) if options.key?(key) && ![true, false].include?(options[key])
        end

        def choice(options, key, first, last)
          return unless options.key?(key) && ![first, last].include?(options[key])

          invalid(%("options.#{key}" must be "#{first}" or "#{last}".))
        end
      end

      # Only supported extraction options are forwarded.
      class WebContent < Page
        ALTERNATIVE = 'provider (e.g. @molecule/api-web-content-readability)'
        SCOPE = 'web-content'
        LIMIT = 'HTML is limited to 2,000,000 characters, the URL to 2,048, and the returned content to 500,000.'

        def extract(source, options = :absent) = process(source, options, :html, 'extract')
        def fetch(source, options = :absent) = process(source, options, :url, 'fetch')

        private

        def process(source, options, key, action)
          body = source_body(source)
          validate_url(:baseUrl, source[:baseUrl]) if source.key?(:baseUrl)
          body[:baseUrl] = source[:baseUrl] if key == :html && source.key?(:baseUrl)
          body[:options] = filters(options) unless options == :absent
          invalid(EXCLUSIVE) unless body.key?(key)
          extract_result(request("web-content/#{action}", **body))
        end

        def extract_result(result)
          return result if result[:content].is_a?(String)

          raise ServiceError.new('molecule.dev returned no content.', 502, 'hostedServices.error.upstreamFailed')
        end

        def filters(options)
          invalid('"options" must be an object.') unless options.is_a?(Hash)
          choice(options, :mode, 'raw', 'browser')
          choice(options, :format, 'markdown', 'text')
          boolean(options, :includeLinks)
          integer(options, :settleMs, 0, 5000)
          options.slice(:mode, :format, :includeLinks, :settleMs)
        end
      end

      # Use the maximum full-page height to bound raster memory before capture.
      class Screenshots < Page
        ALTERNATIVE = 'screenshot provider (e.g. @molecule/api-screenshots-puppeteer)'
        SCOPE = 'screenshots'
        LIMIT = 'HTML is limited to 2,000,000 characters, the viewport to 3840×3840, the full-page height to ' \
                '20,000 px, and the raster to 25 megapixels.'

        def capture(...) = Base64.decode64(capture_with_meta(...).fetch(:data))

        def capture_with_meta(source, options = :absent)
          body = source_body(source)
          body[:options] = validate(options) unless options == :absent
          request('screenshots/capture', **body)
        end

        private

        def validate(options)
          invalid('"options" must be an object.') unless options.is_a?(Hash)
          %i[width height].each { |key| integer(options, key, 16, 3840) }
          scale = options.fetch(:scale, 1)
          invalid('"options.scale" must be a number from 1 to 3.') unless scale.is_a?(Numeric) && scale.between?(1, 3)
          integer(options, :quality, 1, 100)
          integer(options, :delayMs, 0, 5000)
          boolean(options, :fullPage)
          choice(options, :format, 'png', 'jpeg')
          budget(options, scale)
          options
        end

        def budget(options, scale)
          width = options.fetch(:width, 1280)
          height = options[:fullPage] ? 20_000 : options.fetch(:height, 800)
          return if width * height * scale * scale <= 25_000_000

          invalid("The capture is #{width}×#{height} at scale #{scale} — over the 25000000-pixel budget. " \
                  'Reduce the viewport or the scale.')
        end
      end

      MEDIA_FACTORIES = { 'web-content' => WebContent, 'screenshots' => Screenshots,
                          'image' => Image }.to_h do |slot, provider|
        ["#{slot}-molecule", [slot.to_sym, -> { provider.new }]]
      end.freeze
    end
  end
end
