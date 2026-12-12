# frozen_string_literal: true

require 'uri'
require_relative '../../uptime'

module Molecule
  module Providers
    # Headless-browser screenshot providers.
    module Screenshots
      SCREENSHOT_LIMITS = {
        minViewport: 16,
        maxViewport: 3840,
        maxScale: 3,
        maxQuality: 100,
        maxDelayMs: 5000,
        maxUrlChars: 2048,
        maxHtmlChars: 2_000_000,
        maxFullPageHeight: 20_000,
        maxPixels: 25_000_000
      }.freeze

      PRIVATE_TARGET = 'This capture would load a private, loopback or link-local address, so it was refused. ' \
                       'Pass `allowPrivateNetworks: true` to the provider to capture pages inside your own network.'

      # Egress guard for headless-browser screenshot captures.
      module Egress
        OFFLINE_SCHEMES = %w[data blob about].freeze

        module_function

        def admits_target?(uri)
          return true if OFFLINE_SCHEMES.include?(uri.scheme)
          return false unless %w[http https].include?(uri.scheme)

          host = uri.hostname.to_s.sub(/\A\[(.*)\]\z/, '\1')
          !Molecule::Uptime.resolve_public_address(host).nil?
        rescue StandardError
          false
        end

        def assert_public_target(url, admit = nil)
          checker = admit || method(:admits_target?)
          raise ArgumentError, PRIVATE_TARGET unless checker.call(URI.parse(url))
        end

        def guard_page(page, admit = nil)
          checker = admit || method(:admits_target?)
          on_request = ->(request) { handle_request(request, checker) }
          page.set_request_interception(true)
          page.on('request', on_request)
          -> { page.off('request', on_request) }
        end

        def handle_request(request, checker)
          allowed = judged?(request.url, checker)
          allowed ? request.continue : request.abort('blockedbyclient')
        rescue StandardError
          nil
        end

        def judged?(url, checker)
          checker.call(URI.parse(url.to_s)) ? true : false
        rescue StandardError
          false
        end
      end

      # PNG and JPEG binary header dimension reader.
      module ImageDimensions
        PNG_SIG = [137, 80, 78, 71, 13, 10, 26, 10].pack('C*').freeze

        module_function

        def read(bytes)
          raw = bytes.b
          return png_dimensions(raw) if raw.bytesize >= 24 && raw.byteslice(0, 8) == PNG_SIG
          return jpeg_dimensions(raw) if raw.bytesize >= 4 && raw.getbyte(0) == 0xff && raw.getbyte(1) == 0xd8

          nil
        end

        def png_dimensions(raw)
          width, height = raw.byteslice(16, 8).unpack('N2')
          { width:, height: }
        end

        def jpeg_dimensions(raw)
          offset = 2
          while offset + 9 < raw.bytesize
            next offset += 1 unless raw.getbyte(offset) == 0xff

            marker = raw.getbyte(offset + 1)
            return parse_sof(raw, offset) if sof_marker?(marker)

            offset += 2 + raw.byteslice(offset + 2, 2).unpack1('n')
          end
          nil
        end

        def sof_marker?(marker)
          marker.between?(0xc0, 0xc3) || marker.between?(0xc5, 0xc7)
        end

        def parse_sof(raw, offset)
          height, width = raw.byteslice(offset + 5, 4).unpack('n2')
          { width:, height: }
        end
      end

      # Capture source and option validation for @molecule/api-screenshots-puppeteer.
      module Planner
        module_function

        def image_dimensions(bytes) = ImageDimensions.read(bytes)

        def plan_capture(source, options = nil)
          src = (source || {}).transform_keys(&:to_sym)
          url, html = validate_source(src)
          opts = (options || {}).transform_keys(&:to_sym)
          viewport = validate_viewport(opts)
          fmt, quality, full_page, delay_ms = validate_output(opts)
          check_viewport_budget(viewport, full_page)
          { url:, html:, viewport:, fullPage: full_page, format: fmt, quality:, delayMs: delay_ms }
        end

        def validate_source(src)
          has_url = src[:url].is_a?(String)
          has_html = src[:html].is_a?(String)
          raise ArgumentError, 'Pass exactly one of "url" or "html".' if has_url == has_html

          [has_url ? validate_url(src[:url].strip) : nil, has_html ? validate_html(src[:html]) : nil]
        end

        def validate_url(url)
          max = SCREENSHOT_LIMITS[:maxUrlChars]
          raise ArgumentError, "\"url\" must be 1-#{max} characters." if url.empty? || utf16_len(url) > max

          parsed = URI.parse(url)
          raise ArgumentError, '"url" must be an absolute http(s) URL.' unless parsed.is_a?(URI::HTTP) && parsed.host

          url
        rescue URI::InvalidURIError
          raise ArgumentError, '"url" must be an absolute http(s) URL.'
        end

        def validate_html(html)
          raise ArgumentError, '"html" must be non-empty text.' if html.empty?

          max = SCREENSHOT_LIMITS[:maxHtmlChars]
          raise ArgumentError, "\"html\" is over #{max} characters." if utf16_len(html) > max

          html
        end

        def validate_viewport(opts)
          w = validate_dim(opts.fetch(:width, 1280), 'width')
          h = validate_dim(opts.fetch(:height, 800), 'height')
          scale = validate_scale(opts)
          { width: w, height: h, deviceScaleFactor: scale }
        end

        def validate_dim(val, field)
          min = SCREENSHOT_LIMITS[:minViewport]
          max = SCREENSHOT_LIMITS[:maxViewport]
          return val if val.is_a?(Integer) && val.between?(min, max)

          raise ArgumentError, "\"options.#{field}\" must be an integer from #{min} to #{max}."
        end

        def validate_scale(opts)
          scale = opts.key?(:scale) ? opts[:scale] : 1
          max = SCREENSHOT_LIMITS[:maxScale]
          return scale unless opts[:scale].is_a?(Numeric)
          return scale if scale.finite? && scale >= 1 && scale <= max

          raise ArgumentError, "\"options.scale\" must be a number from 1 to #{max}."
        end

        def validate_output(opts)
          fmt = opts.key?(:format) ? opts[:format] : 'png'
          raise ArgumentError, '"options.format" must be "png" or "jpeg".' unless %w[png jpeg].include?(fmt)

          quality = validate_int_opt(opts, :quality, 80, 1, SCREENSHOT_LIMITS[:maxQuality])
          full_page = validate_bool_opt(opts, :fullPage)
          delay_ms = validate_int_opt(opts, :delayMs, 0, 0, SCREENSHOT_LIMITS[:maxDelayMs])
          [fmt, quality, full_page, delay_ms]
        end

        def validate_int_opt(opts, key, default, min, max)
          return default unless opts.key?(key) && !opts[key].nil?

          val = opts[key]
          return val if val.is_a?(Integer) && val.between?(min, max)

          raise ArgumentError, "\"options.#{key}\" must be an integer from #{min} to #{max}."
        end

        def validate_bool_opt(opts, key)
          return false unless opts.key?(key) && !opts[key].nil?
          return opts[key] if [true, false].include?(opts[key])

          raise ArgumentError, "\"options.#{key}\" must be a boolean."
        end

        def check_viewport_budget(viewport, full_page)
          return if full_page

          width, height, scale = viewport.values_at(:width, :height, :deviceScaleFactor)
          return unless width * height * scale * scale > SCREENSHOT_LIMITS[:maxPixels]

          raise ArgumentError, "The capture is #{width}×#{height} at scale #{scale} — over the " \
                               "#{SCREENSHOT_LIMITS[:maxPixels]}-pixel budget. Reduce the viewport or the scale."
        end

        def utf16_len(str) = str.encode('UTF-16LE').bytesize / 2
      end

      # Puppeteer-backed screenshot provider for @molecule/api-screenshots-puppeteer.
      class PuppeteerProvider
        def initialize(config = {})
          @cfg = (config || {}).transform_keys(&:to_sym)
          @timeout = @cfg.fetch(:timeout, 30_000)
          @allow_private = @cfg[:allowPrivateNetworks] == true
          @reuse = @cfg[:reuseBrowser] != false
          @launcher = @cfg[:launcher]
          @browser = @cfg[:browser]
          @admit = @cfg[:admit]
          @sleeper = @cfg[:sleeper] || ->(ms) { sleep(ms / 1000.0) }
        end

        def capture(source, options = nil)
          plan = Planner.plan_capture(source, options)
          browser = obtain_browser
          run_capture(browser, plan)
        end

        private

        def launch_options
          opts = {
            headless: @cfg[:headless] != false,
            args: @cfg[:launchArgs] || ['--no-sandbox', '--disable-setuid-sandbox']
          }
          opts[:executablePath] = @cfg[:executablePath] if @cfg[:executablePath]
          opts
        end

        def obtain_browser
          return @browser if @reuse && @browser&.connected?
          raise 'Puppeteer browser launcher not configured.' unless @launcher

          launched = @launcher.call(launch_options)
          @browser = launched if @reuse
          launched
        end

        def run_capture(browser, plan)
          page = browser.new_page
          unguard = prepare_page(page, plan)
          load_content(page, plan)
          @sleeper.call(plan[:delayMs]) if plan[:delayMs].positive?
          page.screenshot(build_shot_options(page, plan)).b
        ensure
          cleanup_page(browser, page, unguard)
        end

        def prepare_page(page, plan)
          page.set_default_timeout(@timeout)
          page.set_viewport(plan[:viewport])
          return nil if @allow_private

          Egress.assert_public_target(plan[:url], @admit) if plan[:url]
          Egress.guard_page(page, @admit)
        end

        def load_content(page, plan)
          if plan[:url]
            page.goto(plan[:url], waitUntil: 'load', timeout: @timeout)
          else
            page.set_content(plan[:html], waitUntil: 'load', timeout: @timeout)
          end
        end

        def build_shot_options(page, plan)
          shot = plan[:format] == 'jpeg' ? { type: 'jpeg', quality: plan[:quality] } : { type: 'png' }
          return shot unless plan[:fullPage]

          shot.merge(clip: full_page_clip(page, plan[:viewport]))
        end

        def full_page_clip(page, viewport)
          claimed = page.evaluate_scroll_height
          scroll_h = claimed.is_a?(Numeric) && claimed.finite? ? [1, claimed.floor].max : viewport[:height]
          capture_h = [scroll_h, SCREENSHOT_LIMITS[:maxFullPageHeight]].min
          check_full_page_budget(scroll_h, capture_h, viewport)
          { x: 0, y: 0, width: viewport[:width], height: capture_h }
        end

        def check_full_page_budget(scroll_h, capture_h, viewport)
          scale = viewport[:deviceScaleFactor]
          return unless viewport[:width] * capture_h * scale * scale > SCREENSHOT_LIMITS[:maxPixels]

          raise ArgumentError, "The page is #{scroll_h}px tall — a full-page capture at width #{viewport[:width]} " \
                               "and scale #{scale} is over the #{SCREENSHOT_LIMITS[:maxPixels]}-pixel budget. " \
                               'Reduce the width or the scale.'
        end

        def cleanup_page(browser, page, unguard)
          unguard&.call
          page&.close
          browser&.close unless @reuse
        end
      end

      module_function

      def create_provider(config = {})
        PuppeteerProvider.new(config)
      end

      def image_dimensions(bytes)
        Planner.image_dimensions(bytes)
      end
    end
  end
end
