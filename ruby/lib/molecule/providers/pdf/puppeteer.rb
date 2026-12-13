# frozen_string_literal: true

require 'chunky_png'
require_relative 'egress'
require_relative 'html_renderer'

module Molecule
  module Providers
    # Puppeteer-backed PDF provider and page rasterizer.
    module Pdf
      # Options mapping and pure-Ruby page rasterization for @molecule/api-pdf-puppeteer.
      module PuppeteerHelpers
        DIRECT_KEYS = %i[landscape printBackground width height pageRanges scale].freeze

        module_function

        def to_puppeteer_options(options = nil)
          return { format: 'A4' } unless options.is_a?(Hash)

          opts = options.transform_keys(&:to_sym)
          res = { format: opts[:format] || 'A4' }
          copy_direct(opts, res)
          copy_margins(opts, res)
          copy_headers_footers(opts, res)
          res
        end

        def copy_direct(opts, res)
          DIRECT_KEYS.each { |key| res[key] = opts[key] unless opts[key].nil? }
        end

        def copy_margins(opts, res)
          return unless opts[:margin].is_a?(Hash)

          m = opts[:margin].transform_keys(&:to_sym)
          res[:margin] = { top: m[:top], right: m[:right], bottom: m[:bottom], left: m[:left] }.compact
        end

        def copy_headers_footers(opts, res)
          if opts[:headerTemplate]
            res[:headerTemplate] = opts[:headerTemplate]
            res[:displayHeaderFooter] = true
          end
          return unless opts[:footerTemplate]

          res[:footerTemplate] = opts[:footerTemplate]
          res[:displayHeaderFooter] = true
        end

        def rasterize_pdf(pdf, options = nil)
          opts = (options || {}).transform_keys(&:to_sym)
          dpi, fmt, quality = validate_raster_options(opts)
          doc = Document.new(pdf)
          pages = doc.pages
          selected = opts[:pages] || (1..pages.length).to_a
          selected.filter_map { |num| render_page_image(pages, num, dpi, fmt, quality) }
        end

        def validate_raster_options(opts)
          dpi = validate_dpi(opts.key?(:dpi) ? opts[:dpi] : 150)
          fmt = opts[:format].to_s == 'jpeg' ? 'jpeg' : 'png'
          quality = validate_quality(fmt, opts.key?(:quality) ? opts[:quality] : 80)
          [dpi.to_f, fmt, quality.to_i]
        end

        def validate_dpi(dpi)
          return dpi if dpi.is_a?(Numeric) && dpi.finite? && dpi.between?(1, 1200)

          raise RangeError, 'PDF rasterization DPI must be between 1 and 1200.'
        end

        def validate_quality(fmt, quality)
          return quality unless fmt == 'jpeg'
          return quality if quality.is_a?(Numeric) && quality.finite? && quality.between?(0, 100)

          raise RangeError, 'JPEG quality must be between 0 and 100.'
        end

        def render_page_image(pages, num, dpi, fmt, quality)
          return nil unless num.is_a?(Integer) && num.between?(1, pages.length)

          width, height = page_pixel_size(pages[num - 1][:media_box], dpi / 96.0)
          encode_blank(width, height, fmt, quality)
        end

        def page_pixel_size(box, scale)
          [[1, ((box[2].to_f - box[0].to_f) * scale).round].max,
           [1, ((box[3].to_f - box[1].to_f) * scale).round].max]
        end

        def encode_blank(width, height, fmt, quality)
          img = ChunkyPNG::Image.new(width, height, ChunkyPNG::Color::WHITE)
          return img.to_blob(:fast_rgba) unless fmt == 'jpeg'

          require_relative '../imaging/jpeg'
          Imaging::Jpeg.encode_rgb(Array.new(width * height * 3, 255).pack('C*'), width, height, quality:)
        end
      end

      # Headless-browser PDF provider for @molecule/api-pdf-puppeteer.
      class PuppeteerProvider
        def initialize(config = {})
          @cfg = (config || {}).transform_keys(&:to_sym)
          @timeout = @cfg.fetch(:timeout, 30_000)
          @reuse = @cfg.fetch(:reuseBrowser, true)
          @allow_private = @cfg[:allowPrivateNetworks] == true
          @open_delim = @cfg.fetch(:templateOpenDelimiter, '{{')
          @close_delim = @cfg.fetch(:templateCloseDelimiter, '}}')
          @launcher = @cfg[:launcher]
          @browser = @cfg[:browser]
          @admit = @cfg[:admit]
        end

        def from_html(html, options = nil)
          browser = obtain_browser
          return HtmlLayout.new({}, options).render(html) unless browser

          render_in_browser(browser, html, options)
        end

        def from_template(template, data, options = nil)
          html = HtmlParser.interpolate_template(template, data || {}, @open_delim, @close_delim)
          from_html(html, options)
        end

        def merge(pdfs) = Manipulator.merge(pdfs)
        def add_watermark(pdf, text, options = nil) = Manipulator.add_watermark(pdf, text, options)
        def get_page_count(pdf) = Document.new(pdf).page_count

        def get_metadata(pdf)
          Document.new(pdf).metadata.slice(:pageCount, :title, :author, :subject, :creator,
                                           :creationDate, :modificationDate)
        end

        def to_images(pdf, options = nil)
          PuppeteerHelpers.rasterize_pdf(pdf, options)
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
          return nil unless @launcher

          launched = @launcher.call(launch_options)
          @browser = launched if @reuse
          launched
        end

        def render_in_browser(browser, html, options)
          page = browser.new_page
          unguard = prepare_page(page)
          page.set_content(html, waitUntil: 'load', timeout: @timeout)
          page.pdf(PuppeteerHelpers.to_puppeteer_options(options)).b
        ensure
          cleanup_page(browser, page, unguard)
        end

        def prepare_page(page)
          page.set_default_timeout(@timeout)
          @allow_private ? nil : Egress.guard_page(page, @admit)
        end

        def cleanup_page(browser, page, unguard)
          unguard&.call
          page&.close
          browser&.close unless @reuse
        end
      end

      module_function

      def create_puppeteer_provider(config = {})
        PuppeteerProvider.new(config)
      end
    end
  end
end
