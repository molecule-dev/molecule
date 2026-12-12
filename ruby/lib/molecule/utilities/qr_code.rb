# frozen_string_literal: true

require 'base64'
require 'chunky_png'
require 'rqrcode'
require 'uri'

module Molecule
  module Utilities
    # Server-side QR code generator producing SVG, PNG, and data URL outputs.
    module QrCode
      SVG_CONTENT_TYPE = 'image/svg+xml'
      PNG_CONTENT_TYPE = 'image/png'
      VALID_EC_LEVELS = %w[L M Q H].freeze
      VALID_FORMATS = %w[svg png dataUrl].freeze
      HEX_COLOR_RE = /\A#?([0-9a-f]{3}|[0-9a-f]{6})\z/i
      ESCAPE_MAP = { '&' => '&amp;', '"' => '&quot;', '<' => '&lt;', '>' => '&gt;' }.freeze

      # Built QR matrix descriptor with quiet-zone margin.
      class Matrix
        attr_reader :module_count, :margin

        def initialize(modules, margin)
          @modules = modules
          @module_count = modules.length
          @margin = margin
        end

        def dark?(row, col) = @modules[row][col] == true
      end

      # SVG and PNG rendering routines for a QR matrix.
      module Renderer
        module_function

        def build_svg_path(matrix)
          segments = []
          matrix.module_count.times { |row| collect_row_runs(matrix, row, segments) }
          segments.join
        end

        def collect_row_runs(matrix, row, segments)
          col = 0
          col = advance_run(matrix, row, col, segments) while col < matrix.module_count
        end

        def advance_run(matrix, row, col, segments)
          return col + 1 unless matrix.dark?(row, col)

          run_start = col
          col += 1 while col < matrix.module_count && matrix.dark?(row, col)
          segments << "M#{run_start + matrix.margin} #{row + matrix.margin}h#{col - run_start}v1h-#{col - run_start}z"
          col
        end

        def render_svg(matrix, size:, fg_color:, bg_color:)
          total = matrix.module_count + (matrix.margin * 2)
          bg_attr = escape_attr(bg_color)
          fg_attr = escape_attr(fg_color)
          [
            %(<svg xmlns="http://www.w3.org/2000/svg" width="#{size}" height="#{size}" ),
            %(viewBox="0 0 #{total} #{total}" shape-rendering="crispEdges">),
            %(<rect x="0" y="0" width="#{total}" height="#{total}" fill="#{bg_attr}"/>),
            %(<path d="#{build_svg_path(matrix)}" fill="#{fg_attr}"/></svg>)
          ].join
        end

        def render_png(matrix, size:, fg_color:, bg_color:)
          raise ArgumentError, 'size must be a positive finite number' unless positive_finite?(size)

          dims = png_dimensions(matrix, size)
          fg_px = ChunkyPNG::Color.rgb(*parse_color(fg_color))
          bg_px = ChunkyPNG::Color.rgb(*parse_color(bg_color))
          image = ChunkyPNG::Image.new(dims[:final], dims[:final], bg_px)
          stamp_modules(image, matrix, dims, fg_px)
          image.to_blob(color_mode: ChunkyPNG::COLOR_TRUECOLOR)
        end

        def positive_finite?(num)
          num.is_a?(Numeric) && num.finite? && num.positive?
        end

        def png_dimensions(matrix, size)
          total = matrix.module_count + (matrix.margin * 2)
          mod_size = [1, size.fdiv(total).floor].max
          drawn = mod_size * total
          final = [size.to_i, drawn].max
          { mod_size:, final:, padding: (final - drawn) / 2 }
        end

        def stamp_modules(image, matrix, dims, fg_px)
          pad, mod, margin = dims.values_at(:padding, :mod_size) << matrix.margin
          matrix.module_count.times do |row|
            y_pos = pad + ((row + margin) * mod)
            matrix.module_count.times do |col|
              fill_block(image, pad + ((col + margin) * mod), y_pos, mod, fg_px) if matrix.dark?(row, col)
            end
          end
        end

        def fill_block(image, x_start, y_start, mod_size, color)
          mod_size.times do |dy|
            mod_size.times { |dx| image[x_start + dx, y_start + dy] = color }
          end
        end

        def parse_color(input)
          match = HEX_COLOR_RE.match(input.to_s.strip)
          unless match
            raise ArgumentError,
                  "Unsupported color: #{input}. Use 3- or 6-digit hex (e.g. \"#000\" or \"#ff0000\")."
          end

          hex = expand_hex(match[1])
          [0, 2, 4].map { |offset| hex[offset, 2].to_i(16) }
        end

        def expand_hex(raw) = raw.length == 3 ? raw.chars.map { |ch| ch * 2 }.join : raw

        def escape_attr(value) = value.to_s.gsub(/[&"<>]/, ESCAPE_MAP)
      end

      # Querystring parser for the framework-neutral QR HTTP handler.
      module QueryParser
        module_function

        def parse(query, defaults)
          qry = (query || {}).transform_keys(&:to_s)
          fmt = first_string(qry['format']) || defaults[:default_format]
          unless VALID_FORMATS.include?(fmt)
            return { error: "format must be one of: svg, png, dataUrl (got \"#{fmt}\")" }
          end

          build_parsed_options(qry, fmt, defaults)
        end

        def build_parsed_options(qry, fmt, defaults)
          size = parse_size(first_string(qry['size']), defaults)
          return size if size.is_a?(Hash)

          ec_val = parse_ec(first_string(qry['errorCorrection']))
          return ec_val if ec_val.is_a?(Hash)

          margin = parse_margin(first_string(qry['margin']))
          return margin if margin.is_a?(Hash)

          assemble_options(qry, fmt, size, ec_val, margin)
        end

        def assemble_options(qry, fmt, size, ec_val, margin)
          opts = { format: fmt, size: }
          opts[:errorCorrection] = ec_val unless ec_val.nil?
          opts[:margin] = margin unless margin.nil?
          opts[:fgColor] = first_string(qry['fgColor']) if first_string(qry['fgColor'])
          opts[:bgColor] = first_string(qry['bgColor']) if first_string(qry['bgColor'])
          { options: opts }
        end

        def parse_size(raw, defaults)
          return defaults[:default_size] if raw.nil?

          num = Float(raw, exception: false)
          return { error: 'size must be a positive number' } unless num&.finite? && num.positive?
          return { error: "size must be \u2264 #{defaults[:max_size]}" } if num > defaults[:max_size]

          num
        end

        def parse_ec(raw)
          return nil if raw.nil?
          return raw if VALID_EC_LEVELS.include?(raw)

          { error: 'errorCorrection must be one of: L, M, Q, H' }
        end

        def parse_margin(raw)
          return nil if raw.nil?

          num = Float(raw, exception: false)
          return { error: 'margin must be a non-negative number' } unless num&.finite? && num >= 0

          num
        end

        def first_string(value) = value.is_a?(Array) ? value.first : value
      end

      # Framework-neutral HTTP handler for GET /qr/:value.
      class Handler
        def initialize(validate: nil, max_size: 1024, default_size: 200, default_format: 'png')
          @validate = validate
          @defaults = { max_size:, default_size:, default_format: }
        end

        def call(req, res)
          value = extract_route_value(req)
          return send_error(res, 'Missing path parameter `:value`.') unless value
          return unless validator_passes?(value, res)

          parsed = QueryParser.parse(req[:query] || req['query'], @defaults)
          return send_error(res, parsed[:error]) if parsed.key?(:error)

          write_output(res, parsed[:options], QrCode.generate_qr_code(value, **parsed[:options]))
        end

        private

        def extract_route_value(req)
          params = req[:params] || req['params']
          raw = params ? (params[:value] || params['value']) : nil
          decode_route_value(raw)
        end

        def decode_route_value(raw)
          return nil unless raw.is_a?(String) && !raw.empty?

          URI.decode_uri_component(raw)
        rescue ArgumentError
          raw
        end

        def validator_passes?(value, res)
          @validate&.call(value)
          true
        rescue StandardError => e
          send_error(res, e.message)
          false
        end

        def send_error(res, message)
          res[:setStatus].call(400)
          res[:sendJson].call({ error: message })
        end

        def write_output(res, options, output)
          if options[:format] == 'png'
            write_png(res, output)
          else
            ctype = options[:format] == 'dataUrl' ? 'text/plain; charset=utf-8' : SVG_CONTENT_TYPE
            res[:setHeader].call('Content-Type', ctype)
            res[:setStatus].call(200)
            res[:sendText].call(output)
          end
        end

        def write_png(res, buf)
          res[:setHeader].call('Content-Type', PNG_CONTENT_TYPE)
          res[:setHeader].call('Content-Length', buf.bytesize.to_s)
          res[:setStatus].call(200)
          res[:sendBuffer].call(buf)
        end
      end

      module_function

      def build_matrix(value, error_correction = 'M', margin = 2)
        raise ArgumentError, 'value must be a non-empty string' unless value.is_a?(String) && !value.empty?

        unless margin.is_a?(Numeric) && margin.finite? && margin >= 0
          raise ArgumentError, 'margin must be a non-negative finite number'
        end

        qr = RQRCode::QRCode.new(value, level: error_correction.to_s.downcase.to_sym)
        Matrix.new(qr.modules, margin)
      end

      def build_svg_path(matrix) = Renderer.build_svg_path(matrix)
      def render_svg(matrix, **) = Renderer.render_svg(matrix, **)
      def render_png(matrix, **) = Renderer.render_png(matrix, **)
      def parse_color(input) = Renderer.parse_color(input)

      def generate_qr_code(value, **options)
        opts = normalize_options(options)
        matrix = build_matrix(value, opts[:error_correction], opts[:margin])
        format_output(matrix, opts)
      end

      def normalize_options(options)
        {
          format: options.fetch(:format, 'svg'),
          size: options.fetch(:size, 200),
          error_correction: options[:error_correction] || options[:errorCorrection] || 'M',
          margin: options.fetch(:margin, 2),
          fg_color: options[:fg_color] || options[:fgColor] || '#000',
          bg_color: options[:bg_color] || options[:bgColor] || '#fff'
        }
      end

      def format_output(matrix, opts)
        render_opts = { size: opts[:size], fg_color: opts[:fg_color], bg_color: opts[:bg_color] }
        case opts[:format]
        when 'svg' then render_svg(matrix, **render_opts)
        when 'png' then render_png(matrix, **render_opts)
        when 'dataUrl' then "data:image/svg+xml;base64,#{Base64.strict_encode64(render_svg(matrix, **render_opts))}"
        else raise ArgumentError, "Unsupported format: #{opts[:format]}. Expected 'svg' | 'png' | 'dataUrl'."
        end
      end

      def create_qr_code_handler(**options)
        Handler.new(
          validate: options[:validate],
          max_size: options[:max_size] || options[:maxSize] || 1024,
          default_size: options[:default_size] || options[:defaultSize] || 200,
          default_format: options[:default_format] || options[:defaultFormat] || 'png'
        )
      end
    end
  end
end
