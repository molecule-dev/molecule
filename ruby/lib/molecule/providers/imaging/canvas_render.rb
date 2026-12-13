# frozen_string_literal: true

require 'base64'
require_relative 'canvas_raster'

module Molecule
  module Providers
    module Imaging
      # Escaping, numeric formatting, and transform attribute builders for SVG/PDF canvas output.
      module CanvasSvgAttrs
        module_function

        def shape_attrs(layer)
          fill = layer[:fill] ? " fill=\"#{escape_attr(layer[:fill])}\"" : ' fill="none"'
          fill + stroke_attr(layer)
        end

        def stroke_attr(layer)
          return '' unless layer[:stroke]

          " stroke=\"#{escape_attr(layer[:stroke])}\" stroke-width=\"#{num(layer[:strokeWidth] || 1)}\""
        end

        def transform_attr(trans)
          parts = transform_parts(trans)
          attr = parts.empty? ? '' : " transform=\"#{parts.join(' ')}\""
          return attr if trans[:opacity].nil? || trans[:opacity] == 1

          "#{attr} opacity=\"#{num(trans[:opacity])}\""
        end

        def transform_parts(trans)
          [translate_part(trans), rotate_part(trans), scale_part(trans)].compact
        end

        def translate_part(trans)
          "translate(#{num(trans[:x] || 0)},#{num(trans[:y] || 0)})" if translate?(trans)
        end

        def rotate_part(trans)
          "rotate(#{num(trans[:rotation])})" if truthy_num?(trans[:rotation])
        end

        def scale_part(trans)
          "scale(#{num(trans[:scaleX] || 1)},#{num(trans[:scaleY] || 1)})" if scale?(trans)
        end

        def translate?(trans) = truthy_num?(trans[:x]) || truthy_num?(trans[:y])
        def scale?(trans) = !trans[:scaleX].nil? || !trans[:scaleY].nil?
        def truthy_num?(val) = val.is_a?(Numeric) && !val.zero?

        def resolve_image_href(layer)
          present = [layer[:src], layer[:data], layer[:buffer]].compact
          raise ArgumentError, 'image layer requires one of: src, data, buffer' if present.empty?
          raise ArgumentError, 'image layer accepts only one of: src, data, buffer' if present.length > 1

          format_image_href(layer)
        end

        def format_image_href(layer)
          return layer[:src] unless layer[:src].nil?
          return layer[:data].start_with?('data:') ? layer[:data] : "data:#{layer[:data]}" unless layer[:data].nil?

          "data:#{layer[:mimeType] || 'image/png'};base64,#{Base64.strict_encode64(layer[:buffer].b)}"
        end

        def num(value)
          fval = value.to_f
          return fval.to_i.to_s if fval == fval.to_i

          format('%.4f', fval).sub(/0+\z/, '').sub(/\.\z/, '')
        end

        def escape_attr(val) = val.to_s.gsub('&', '&amp;').gsub('"', '&quot;').gsub('<', '&lt;')
        def escape_text(val) = val.to_s.gsub('&', '&amp;').gsub('<', '&lt;').gsub('>', '&gt;')
        def escape_pdf(val) = val.to_s.gsub('\\', '\\\\').gsub('(', '\\(').gsub(')', '\\)')
      end

      # Pure-string SVG serializer for @molecule/api-canvas-render.
      module CanvasSvg
        ANCHORS = { 'center' => 'middle', 'right' => 'end' }.freeze
        BASELINES = { 'top' => 'hanging', 'middle' => 'middle', 'bottom' => 'text-after-edge' }.freeze
        RENDERERS = {
          'rect' => ->(layer) { rect_svg(layer) },
          'ellipse' => ->(layer) { ellipse_svg(layer) },
          'line' => ->(layer) { line_svg(layer) },
          'path' => ->(layer) { path_svg(layer) },
          'text' => ->(layer) { text_svg(layer) },
          'image' => ->(layer) { image_svg(layer) },
          'group' => ->(layer) { group_svg(layer) }
        }.freeze

        module_function

        def render_svg(doc, options = {})
          spec = doc.transform_keys(&:to_sym)
          opts = (options || {}).transform_keys(&:to_sym)
          parts = [svg_open(spec, opts)]
          parts << bg_rect(spec) if spec[:background]
          "#{parts.concat(render_layers(spec[:layers])).join}</svg>".encode('UTF-8').b
        end

        def render_layers(layers)
          Array(layers).map { |layer| layer_to_svg(layer.transform_keys(&:to_sym)) }
        end

        def svg_open(spec, opts)
          width = opts[:width] || spec[:width]
          height = opts[:height] || spec[:height]
          "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"#{num(width)}\" height=\"#{num(height)}\" " \
            "viewBox=\"0 0 #{num(spec[:width])} #{num(spec[:height])}\">"
        end

        def bg_rect(spec)
          "<rect x=\"0\" y=\"0\" width=\"#{num(spec[:width])}\" height=\"#{num(spec[:height])}\" " \
            "fill=\"#{CanvasSvgAttrs.escape_attr(spec[:background])}\"/>"
        end

        def layer_to_svg(layer)
          renderer = RENDERERS[layer[:kind].to_s]
          raise ArgumentError, "Unknown layer kind: #{layer.inspect}" unless renderer

          renderer.call(layer)
        end

        def rect_svg(layer)
          attrs = "#{radius_attr(layer)}#{CanvasSvgAttrs.shape_attrs(layer)}#{CanvasSvgAttrs.transform_attr(layer)}"
          "<rect x=\"#{num(layer[:x])}\" y=\"#{num(layer[:y])}\" width=\"#{num(layer[:width])}\" " \
            "height=\"#{num(layer[:height])}\"#{attrs}/>"
        end

        def radius_attr(layer)
          layer[:radius].to_f.positive? ? " rx=\"#{num(layer[:radius])}\" ry=\"#{num(layer[:radius])}\"" : ''
        end

        def ellipse_svg(layer)
          cx, cy, rx, ry = ellipse_geom(layer)
          attrs = "#{CanvasSvgAttrs.shape_attrs(layer)}#{CanvasSvgAttrs.transform_attr(layer)}"
          "<ellipse cx=\"#{num(cx)}\" cy=\"#{num(cy)}\" rx=\"#{num(rx)}\" ry=\"#{num(ry)}\"#{attrs}/>"
        end

        def ellipse_geom(layer)
          rx = layer[:width].to_f / 2.0
          ry = layer[:height].to_f / 2.0
          [layer[:x].to_f + rx, layer[:y].to_f + ry, rx, ry]
        end

        def line_svg(layer)
          attrs = "#{CanvasSvgAttrs.shape_attrs(layer.merge(fill: nil))}#{CanvasSvgAttrs.transform_attr(layer)}"
          "<line x1=\"#{num(layer[:x1])}\" y1=\"#{num(layer[:y1])}\" x2=\"#{num(layer[:x2])}\" " \
            "y2=\"#{num(layer[:y2])}\"#{attrs}/>"
        end

        def path_svg(layer)
          attrs = "#{CanvasSvgAttrs.shape_attrs(layer)}#{CanvasSvgAttrs.transform_attr(layer)}"
          "<path d=\"#{CanvasSvgAttrs.escape_attr(layer[:d])}\"#{attrs}/>"
        end

        def text_svg(layer)
          "<text x=\"#{num(layer[:x])}\" y=\"#{num(layer[:y])}\" #{text_font_attrs(layer)}" \
            "#{text_paint_attrs(layer)}#{CanvasSvgAttrs.transform_attr(layer)}>" \
            "#{CanvasSvgAttrs.escape_text(layer[:text])}</text>"
        end

        def text_font_attrs(layer)
          style = layer[:italic] ? ' font-style="italic"' : ''
          "font-family=\"#{CanvasSvgAttrs.escape_attr(layer[:fontFamily] || 'sans-serif')}\" " \
            "font-size=\"#{num(layer[:fontSize] || 16)}\" " \
            "font-weight=\"#{CanvasSvgAttrs.escape_attr((layer[:fontWeight] || 'normal').to_s)}\"#{style}"
        end

        def text_paint_attrs(layer)
          " fill=\"#{CanvasSvgAttrs.escape_attr(layer[:fill] || '#000000')}\"#{CanvasSvgAttrs.stroke_attr(layer)} " \
            "text-anchor=\"#{ANCHORS.fetch(layer[:align].to_s, 'start')}\" " \
            "dominant-baseline=\"#{BASELINES.fetch(layer[:baseline].to_s, 'alphabetic')}\""
        end

        def image_svg(layer)
          href = CanvasSvgAttrs.escape_attr(CanvasSvgAttrs.resolve_image_href(layer))
          "<image x=\"#{num(layer[:x])}\" y=\"#{num(layer[:y])}\" width=\"#{num(layer[:width])}\" " \
            "height=\"#{num(layer[:height])}\" href=\"#{href}\"#{CanvasSvgAttrs.transform_attr(layer)}/>"
        end

        def group_svg(layer)
          "<g#{CanvasSvgAttrs.transform_attr(layer)}>#{render_layers(layer[:children]).join}</g>"
        end

        def num(value) = CanvasSvgAttrs.num(value)
      end

      # Minimal single-page PDF serializer embedding the rendered SVG stream.
      module CanvasPdf
        module_function

        def render_pdf(doc, options = {})
          spec = doc.transform_keys(&:to_sym)
          opts = (options || {}).transform_keys(&:to_sym)
          width = opts[:width] || spec[:width]
          height = opts[:height] || spec[:height]
          build_minimal_pdf(width, height, build_pdf_stream(spec, width, height), CanvasSvg.render_svg(spec, opts))
        end

        def build_pdf_stream(spec, width, height)
          lines = spec[:background] ? bg_lines(spec[:background], width, height) : []
          label = CanvasSvgAttrs.escape_pdf("canvas (#{Array(spec[:layers]).length} layers)")
          lines.push('BT', '/F1 12 Tf', "1 0 0 1 12 #{num(height - 24)} Tm", "(#{label}) Tj", 'ET').join("\n")
        end

        def bg_lines(color, width, height)
          rgb = parse_pdf_color(color).map { |val| num(val) }.join(' ')
          ["#{rgb} rg", "0 0 #{num(width)} #{num(height)} re f"]
        end

        def build_minimal_pdf(width, height, content, svg_buf)
          objs = pdf_object_bodies(width, height, content, svg_buf)
          body = +"%PDF-1.4\n%\xE2\xE3\xCF\xD3\n".b
          offsets = objs.each_with_index.map do |obj, idx|
            off = body.bytesize
            body << "#{idx + 1} 0 obj\n#{obj}\nendobj\n".b
            off
          end
          append_pdf_xref(body, offsets)
        end

        def pdf_object_bodies(width, height, content, svg_buf)
          [
            '<< /Type /Catalog /Pages 2 0 R >>',
            '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 #{num(width)} #{num(height)}] " \
            '/Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
            "<< /Length #{content.b.bytesize} >>\nstream\n#{content}\nendstream",
            '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
            "<< /Type /EmbeddedFile /Subtype /image#2Bsvg+xml /Length #{svg_buf.bytesize} >>\n" \
            "stream\n#{svg_buf}\nendstream"
          ]
        end

        def append_pdf_xref(body, offsets)
          xref_start = body.bytesize
          body << "xref\n0 #{offsets.length + 1}\n0000000000 65535 f \n".b
          offsets.each { |off| body << format("%010d 00000 n \n", off).b }
          body << "trailer\n<< /Size #{offsets.length + 1} /Root 1 0 R /Info 2 0 R >>\n".b
          body << "startxref\n#{xref_start}\n%%EOF\n".b
        end

        def parse_pdf_color(color)
          str = color.to_s
          return parse_hex_color(Regexp.last_match(1)) if str.match(/\A#([\da-f]{3}|[\da-f]{6})\z/i)
          return parse_rgb_color(Regexp.last_match) if str.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/)

          [1.0, 1.0, 1.0]
        end

        def parse_hex_color(hex)
          parts = if hex.length == 3
                    hex.chars.map { |ch| (ch * 2).to_i(16) }
                  else
                    hex.scan(/../).map { |pair| pair.to_i(16) }
                  end
          parts.map { |val| val / 255.0 }
        end

        def parse_rgb_color(match)
          [match[1].to_f / 255.0, match[2].to_f / 255.0, match[3].to_f / 255.0]
        end

        def num(value) = CanvasSvgAttrs.num(value)
      end

      # Facade preserving CanvasVector.render_svg and CanvasVector.render_pdf entry points.
      module CanvasVector
        module_function

        def render_svg(doc, options = {}) = CanvasSvg.render_svg(doc, options)
        def render_pdf(doc, options = {}) = CanvasPdf.render_pdf(doc, options)
      end

      # Draws text, image, and fill/stroke layers onto a 2D canvas context.
      module CanvasMediaPainter
        module_function

        def draw_text(ctx, layer)
          configure_text_ctx(ctx, layer)
          fill_text_layer(ctx, layer)
          stroke_text_layer(ctx, layer) if layer[:stroke]
        end

        def configure_text_ctx(ctx, layer)
          style = layer[:italic] ? 'italic ' : ''
          ctx.font = "#{style}#{layer[:fontWeight] || 'normal'} #{layer[:fontSize] || 16}px " \
                     "#{layer[:fontFamily] || 'sans-serif'}"
          ctx.text_align = (layer[:align] || 'left').to_s
          ctx.text_baseline = (layer[:baseline] || 'alphabetic').to_s
        end

        def fill_text_layer(ctx, layer)
          return if layer[:fill].nil? && layer[:stroke]

          ctx.fill_style = layer[:fill] || '#000000'
          ctx.fill_text(layer[:text], layer[:x], layer[:y])
        end

        def stroke_text_layer(ctx, layer)
          ctx.stroke_style = layer[:stroke]
          ctx.line_width = layer[:strokeWidth] || 1
          ctx.stroke_text(layer[:text], layer[:x], layer[:y])
        end

        def draw_image(ctx, layer, mod)
          source = resolve_image_source(layer)
          handle = mod.respond_to?(:load_image) ? mod.load_image(source) : source
          ctx.draw_image(handle, layer[:x], layer[:y], layer[:width], layer[:height])
        end

        def resolve_image_source(layer)
          sources = [layer[:src], layer[:data], layer[:buffer]].compact
          raise ArgumentError, 'image layer requires one of: src, data, buffer' if sources.empty?
          raise ArgumentError, 'image layer accepts only one of: src, data, buffer' if sources.length > 1

          sources.first
        end

        def paint_fill_stroke(ctx, layer)
          if layer[:fill]
            ctx.fill_style = layer[:fill]
            ctx.fill
          end
          return unless layer[:stroke]

          ctx.stroke_style = layer[:stroke]
          ctx.line_width = layer[:strokeWidth] || 1
          ctx.stroke
        end
      end

      # Drives a 2D canvas drawing context through CanvasDocument layers.
      module CanvasPainter
        DRAWERS = {
          'rect' => ->(ctx, layer, _mod) { draw_rect(ctx, layer) },
          'ellipse' => ->(ctx, layer, _mod) { draw_ellipse(ctx, layer) },
          'line' => ->(ctx, layer, _mod) { draw_line(ctx, layer) },
          'path' => ->(ctx, layer, _mod) { draw_path(ctx, layer) },
          'text' => ->(ctx, layer, _mod) { CanvasMediaPainter.draw_text(ctx, layer) },
          'image' => ->(ctx, layer, mod) { CanvasMediaPainter.draw_image(ctx, layer, mod) },
          'group' => ->(ctx, layer, mod) { draw_group(ctx, layer, mod) }
        }.freeze

        module_function

        def draw_document(ctx, spec, fit, mod)
          ctx.save
          ctx.scale(fit[0], fit[1])
          draw_background(ctx, spec) if spec[:background]
          Array(spec[:layers]).each { |layer| draw_layer(ctx, layer.transform_keys(&:to_sym), mod) }
          ctx.restore
        end

        def draw_background(ctx, spec)
          ctx.fill_style = spec[:background]
          ctx.fill_rect(0, 0, spec[:width], spec[:height])
        end

        def draw_layer(ctx, layer, mod)
          ctx.save
          apply_transform(ctx, layer)
          dispatch_draw(ctx, layer, mod)
          ctx.restore
        end

        def apply_transform(ctx, trans)
          ctx.global_alpha = trans[:opacity] unless trans[:opacity].nil?
          apply_position_transform(ctx, trans)
          ctx.scale(trans[:scaleX] || 1, trans[:scaleY] || 1) if CanvasSvgAttrs.scale?(trans)
        end

        def apply_position_transform(ctx, trans)
          ctx.translate(trans[:x] || 0, trans[:y] || 0) if CanvasSvgAttrs.translate?(trans)
          ctx.rotate((trans[:rotation] * Math::PI) / 180.0) if CanvasSvgAttrs.truthy_num?(trans[:rotation])
        end

        def dispatch_draw(ctx, layer, mod)
          drawer = DRAWERS[layer[:kind].to_s]
          raise ArgumentError, "Unknown layer kind: #{layer.inspect}" unless drawer

          drawer.call(ctx, layer, mod)
        end

        def draw_group(ctx, layer, mod)
          Array(layer[:children]).each { |child| draw_layer(ctx, child.transform_keys(&:to_sym), mod) }
        end

        def draw_rect(ctx, layer)
          ctx.begin_path
          if layer[:radius].to_f.positive?
            path_rounded_rect(ctx, layer)
          else
            ctx.rect(layer[:x], layer[:y], layer[:width], layer[:height])
          end
          CanvasMediaPainter.paint_fill_stroke(ctx, layer)
        end

        def path_rounded_rect(ctx, layer)
          pts = rounded_rect_points(layer)
          ctx.move_to(*pts.first)
          pts[1..].each { |pt| ctx.line_to(*pt) }
          ctx.close_path
        end

        def rounded_rect_points(layer)
          left, top, width, height = layer.values_at(:x, :y, :width, :height)
          rad = [layer[:radius], width / 2.0, height / 2.0].min
          right = left + width
          bottom = top + height
          [[left + rad, top], [right - rad, top], [right, top + rad], [right, bottom - rad],
           [right - rad, bottom], [left + rad, bottom], [left, bottom - rad], [left, top + rad]]
        end

        def draw_ellipse(ctx, layer)
          ctx.begin_path
          ctx.ellipse(layer[:x] + (layer[:width] / 2.0), layer[:y] + (layer[:height] / 2.0),
                      layer[:width] / 2.0, layer[:height] / 2.0, 0, 0, Math::PI * 2)
          CanvasMediaPainter.paint_fill_stroke(ctx, layer)
        end

        def draw_line(ctx, layer)
          ctx.begin_path
          ctx.move_to(layer[:x1], layer[:y1])
          ctx.line_to(layer[:x2], layer[:y2])
          CanvasMediaPainter.paint_fill_stroke(ctx, layer.merge(fill: nil))
        end

        def draw_path(ctx, layer)
          ctx.begin_path
          PathWalker.new(ctx, layer[:d].to_s).walk
          CanvasMediaPainter.paint_fill_stroke(ctx, layer)
        end
      end

      # PNG dispatch and CanvasDocument renderer for @molecule/api-canvas-render.
      module CanvasRender
        PNG_CONTENT_TYPE = 'image/png'
        SVG_CONTENT_TYPE = 'image/svg+xml'
        PDF_CONTENT_TYPE = 'application/pdf'

        @injected_module = nil

        class << self
          def canvas_module=(mod)
            @injected_module = mod
          end

          def load_canvas_module = @injected_module || PureCanvasModule
          def render_svg(doc, options = {}) = CanvasVector.render_svg(doc, options)
          def render_pdf(doc, options = {}) = CanvasVector.render_pdf(doc, options)

          def render_canvas_document(doc, options)
            spec = validate_document(doc)
            opts = (options || {}).transform_keys(&:to_sym)
            dispatch_format(spec, opts)
          end

          def render_png(doc, options = {})
            spec = doc.transform_keys(&:to_sym)
            opts = (options || {}).transform_keys(&:to_sym)
            pw, ph, fit_x, fit_y = compute_png_dims(spec, opts)
            mod = load_canvas_module
            canvas = mod.create_canvas(pw, ph)
            CanvasPainter.draw_document(canvas.get_context('2d'), spec, [fit_x, fit_y], mod)
            canvas.to_buffer('image/png')
          end

          private

          def validate_document(doc)
            unless doc.is_a?(Hash) && (doc[:layers] || doc['layers']).is_a?(Array)
              raise TypeError, 'renderCanvasDocument: doc.layers must be an array'
            end

            spec = doc.transform_keys(&:to_sym)
            unless spec[:width].is_a?(Numeric) && spec[:height].is_a?(Numeric)
              raise TypeError, 'renderCanvasDocument: doc.width and doc.height must be numbers'
            end

            spec
          end

          def dispatch_format(spec, opts)
            case opts[:format].to_s
            when 'png' then { buffer: render_png(spec, opts), contentType: PNG_CONTENT_TYPE, extension: 'png' }
            when 'svg' then { buffer: render_svg(spec, opts), contentType: SVG_CONTENT_TYPE, extension: 'svg' }
            when 'pdf' then { buffer: render_pdf(spec, opts), contentType: PDF_CONTENT_TYPE, extension: 'pdf' }
            else raise ArgumentError, "Unsupported format: #{opts[:format]}"
            end
          end

          def compute_png_dims(spec, opts)
            dpi = (opts[:dpi] || 1).to_f
            target_w = (opts[:width] || spec[:width]).to_f
            target_h = (opts[:height] || spec[:height]).to_f
            pix_w, pix_h = check_raster_limit(target_w * dpi, target_h * dpi)
            [pix_w, pix_h, scale_factor(target_w, spec[:width], dpi), scale_factor(target_h, spec[:height], dpi)]
          end

          def scale_factor(target, base, dpi) = (target / base) * dpi

          def check_raster_limit(raw_w, raw_h)
            pix_w = [1, raw_w.round].max
            pix_h = [1, raw_h.round].max
            if [pix_w, pix_h].max > 32_768 || (pix_w * pix_h) > 64_000_000
              raise RangeError, 'Requested PNG dimensions exceed the canvas raster limit'
            end

            [pix_w, pix_h]
          end
        end
      end

      # Minimal SVG path-data walker (M/L/H/V/Z + relative variants) matching renderPng.ts.
      class PathWalker
        def initialize(ctx, path_data)
          @ctx = ctx
          @tokens = path_data.scan(/[a-zA-Z]|-?\d+(?:\.\d+)?/)
          @idx = 0
          @cur_x = 0.0
          @cur_y = 0.0
          @cmd = ''
        end

        def walk
          step while @idx < @tokens.length
        end

        private

        def step
          tok = @tokens[@idx]
          if tok.match?(/[a-zA-Z]/)
            @cmd = tok
            @idx += 1
            @ctx.close_path if %w[Z z].include?(@cmd)
            return
          end
          execute_cmd
        end

        def next_num
          val = @tokens[@idx].to_f
          @idx += 1
          val
        end

        def execute_cmd
          case @cmd
          when 'M', 'm' then exec_move(@cmd == 'm')
          when 'L', 'l' then exec_line(@cmd == 'l')
          when 'H', 'h' then exec_horiz(@cmd == 'h')
          when 'V', 'v' then exec_vert(@cmd == 'v')
          when 'Z', 'z' then @ctx.close_path
          else @idx += 1
          end
        end

        def exec_move(rel)
          nx = rel ? @cur_x + next_num : next_num
          ny = rel ? @cur_y + next_num : next_num
          @ctx.move_to(nx, ny)
          @cur_x = nx
          @cur_y = ny
          @cmd = rel ? 'l' : 'L'
        end

        def exec_line(rel)
          nx = rel ? @cur_x + next_num : next_num
          ny = rel ? @cur_y + next_num : next_num
          @ctx.line_to(nx, ny)
          @cur_x = nx
          @cur_y = ny
        end

        def exec_horiz(rel)
          nx = rel ? @cur_x + next_num : next_num
          @ctx.line_to(nx, @cur_y)
          @cur_x = nx
        end

        def exec_vert(rel)
          ny = rel ? @cur_y + next_num : next_num
          @ctx.line_to(@cur_x, ny)
          @cur_y = ny
        end
      end
    end
  end
end
