# frozen_string_literal: true

require_relative '../../bond'
require_relative '../../i18n'

module Molecule
  module Providers
    module Imaging
      # CSS color parsing and interpolation for @molecule/api-image-compositor.
      module CompositorColor
        HEX_PATTERN = /\A#([0-9a-f]{3,8})\z/i
        RGB_PATTERN = /\Argba?\(\s*([^)]+)\)\z/i

        module_function

        def clamp(value, low, high)
          return low if value < low
          return high if value > high

          value
        end

        def parse_css_color(input)
          return nil unless input.is_a?(String) && !input.empty?

          val = input.strip.downcase
          return keyword_color(val) if %w[transparent black white].include?(val)
          return parse_hex(Regexp.last_match(1)) if val.match(HEX_PATTERN)
          return parse_rgb_func(Regexp.last_match(1)) if val.match(RGB_PATTERN)

          nil
        end

        def keyword_color(val)
          return { r: 0, g: 0, b: 0, a: 0 } if val == 'transparent'
          return { r: 0, g: 0, b: 0, a: 255 } if val == 'black'

          { r: 255, g: 255, b: 255, a: 255 }
        end

        def parse_hex(body)
          return parse_short_hex(body) if [3, 4].include?(body.length)
          return parse_long_hex(body) if [6, 8].include?(body.length)

          nil
        end

        def parse_short_hex(body)
          {
            r: (body[0] * 2).to_i(16), g: (body[1] * 2).to_i(16), b: (body[2] * 2).to_i(16),
            a: body.length == 4 ? (body[3] * 2).to_i(16) : 255
          }
        end

        def parse_long_hex(body)
          {
            r: body[0, 2].to_i(16), g: body[2, 2].to_i(16), b: body[4, 2].to_i(16),
            a: body.length == 8 ? body[6, 2].to_i(16) : 255
          }
        end

        def parse_rgb_func(body)
          parts = body.split(%r{[\s,/]+}).reject(&:empty?)
          return nil unless [3, 4].include?(parts.length)

          rgb = parts[0, 3].map { |tok| parse_channel(tok) }
          alpha = parts.length == 4 ? parse_alpha(parts[3]) : 255
          build_rgba_hash(rgb, alpha)
        end

        def build_rgba_hash(rgb, alpha)
          return nil if rgb.any?(&:nil?) || alpha.nil?

          { r: rgb[0], g: rgb[1], b: rgb[2], a: alpha }
        end

        def parse_channel(token)
          if token.end_with?('%')
            pct = parse_float(token[0...-1])
            return pct ? ((pct / 100.0) * 255.0).round : nil
          end
          num = parse_float(token)
          num ? clamp(num.round, 0, 255) : nil
        end

        def parse_alpha(token)
          if token.end_with?('%')
            pct = parse_float(token[0...-1])
            return pct ? ((pct / 100.0) * 255.0).round : nil
          end
          num = parse_float(token)
          num ? clamp((num * 255.0).round, 0, 255) : nil
        end

        def parse_float(str)
          match = str.to_s.match(/\A\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/i)
          match ? match[0].to_f : nil
        end

        def lerp_rgba(first, second, fraction)
          ratio = clamp(fraction, 0.0, 1.0)
          %i[r g b a].to_h { |key| [key, (first[key] + ((second[key] - first[key]) * ratio)).round] }
        end
      end

      # Per-channel blend modes and Porter-Duff source-over pixel compositing.
      module CompositorBlend
        module_function

        def blend_channel(mode, src_val, dst_val)
          case mode.to_s
          when 'multiply' then ((src_val * dst_val) / 255.0).round
          when 'screen' then (255.0 - (((255 - src_val) * (255 - dst_val)) / 255.0)).round
          when 'overlay' then blend_overlay(src_val, dst_val)
          else src_val
          end
        end

        def blend_overlay(src_val, dst_val)
          return ((2 * src_val * dst_val) / 255.0).round if dst_val < 128

          (255.0 - ((2 * (255 - src_val) * (255 - dst_val)) / 255.0)).round
        end

        def compose_pixel(mode, src_opacity, dst, dst_off, src_spec)
          src_buf, src_off = src_spec
          src_a = (src_buf.getbyte(src_off + 3) / 255.0) * CompositorColor.clamp(src_opacity, 0.0, 1.0)
          return if src_a <= 0.0

          dst_a = dst.getbyte(dst_off + 3) / 255.0
          out_a = src_a + (dst_a * (1.0 - src_a))
          return write_zero(dst, dst_off) if out_a <= 0.0

          blend_channels(mode, dst, dst_off, src_spec, [src_a, dst_a, out_a])
        end

        def write_zero(dst, dst_off)
          4.times { |idx| dst.setbyte(dst_off + idx, 0) }
        end

        def blend_channels(mode, dst, dst_off, src_spec, alphas)
          3.times { |idx| blend_one(mode, dst, dst_off + idx, src_spec, [idx, *alphas]) }
          dst.setbyte(dst_off + 3, CompositorColor.clamp((alphas[2] * 255.0).round, 0, 255))
        end

        def blend_one(mode, dst, dst_pos, src_spec, params)
          idx, src_a, dst_a, out_a = params
          dst_ch = dst.getbyte(dst_pos)
          blended = blend_channel(mode, src_spec[0].getbyte(src_spec[1] + idx), dst_ch)
          out_ch = ((blended * src_a) + (dst_ch * dst_a * (1.0 - src_a))) / out_a
          dst.setbyte(dst_pos, CompositorColor.clamp(out_ch.round, 0, 255))
        end
      end

      # Gradient rasterization, alpha masking, rectangle fills, and layer blitting.
      module CompositorPainter
        TRANSPARENT = { r: 0, g: 0, b: 0, a: 0 }.freeze

        module_function

        def paint_gradient(out, grad)
          stops = parse_stops(grad[:stops])
          return if stops.empty?

          dims = [out[:width], out[:height]]
          dims[1].times { |row| paint_gradient_row(out[:data], grad, stops, row, dims) }
        end

        def paint_gradient_row(data, grad, stops, row, dims)
          dims[0].times do |col|
            color = color_at_offset(stops, sample_gradient(grad, col, row, dims))
            write_rgba(data, ((row * dims[0]) + col) * 4, color)
          end
        end

        def parse_stops(raw_stops)
          Array(raw_stops).map { |stop| stop.transform_keys(&:to_sym) }.sort_by { |stop| stop[:offset] }.map do |stop|
            { offset: CompositorColor.clamp(stop[:offset].to_f, 0.0, 1.0),
              color: CompositorColor.parse_css_color(stop[:color]) || TRANSPARENT }
          end
        end

        def sample_gradient(grad, col, row, dims)
          grad[:type].to_s == 'linear' ? sample_linear(grad, col, row, dims) : sample_radial(grad, col, row, dims)
        end

        def sample_linear(grad, col, row, dims)
          x0, y0, dx, dy = linear_vector(grad, dims)
          project_linear(col - x0, row - y0, dx, dy)
        end

        def linear_vector(grad, dims)
          width, height = dims
          x0 = grad[:x0].to_f * width
          y0 = grad[:y0].to_f * height
          [x0, y0, (grad[:x1].to_f * width) - x0, (grad[:y1].to_f * height) - y0]
        end

        def project_linear(off_x, off_y, vec_x, vec_y)
          len2 = (vec_x * vec_x) + (vec_y * vec_y)
          len2.zero? ? 0.0 : CompositorColor.clamp(((off_x * vec_x) + (off_y * vec_y)) / len2, 0.0, 1.0)
        end

        def sample_radial(grad, col, row, dims)
          radius = grad[:r].to_f * dims.max
          return 1.0 if radius <= 0.0

          CompositorColor.clamp(radial_distance(grad, col, row, dims) / radius, 0.0, 1.0)
        end

        def radial_distance(grad, col, row, dims)
          Math.hypot(col - (grad[:cx].to_f * dims[0]), row - (grad[:cy].to_f * dims[1]))
        end

        def color_at_offset(stops, param)
          return stops.first[:color] if stops.length == 1 || param <= stops.first[:offset]

          pair = stops.each_cons(2).find { |first, second| param.between?(first[:offset], second[:offset]) }
          return stops.last[:color] unless pair

          interpolate_stops(pair[0], pair[1], param)
        end

        def interpolate_stops(first, second, param)
          span = second[:offset] - first[:offset]
          CompositorColor.lerp_rgba(first[:color], second[:color], (param - first[:offset]) / (span.zero? ? 1.0 : span))
        end

        def paint_overlap(base, src, origin, blend, opacity)
          dx, dy = origin
          row_range(base[:height], dy, src[:height]).each do |row|
            paint_overlap_row(base, src, [dx, dy, row], [blend, opacity])
          end
        end

        def paint_overlap_row(base, src, geom, style)
          dx, dy, row = geom
          offsets = [row * base[:width], ((row - dy) * src[:width]) - dx]
          row_range(base[:width], dx, src[:width]).each do |col|
            compose_cell(base[:data], src[:data], offsets, col, style)
          end
        end

        def compose_cell(dst_data, src_data, offsets, col, style)
          CompositorBlend.compose_pixel(style[0], style[1], dst_data, (offsets[0] + col) * 4,
                                        [src_data, (offsets[1] + col) * 4])
        end

        def fill_rect(out, color, rect)
          row_range(out[:height], rect[:y], rect[:height]).each do |row|
            row_range(out[:width], rect[:x], rect[:width]).each do |col|
              write_rgba(out[:data], ((row * out[:width]) + col) * 4, color)
            end
          end
        end

        def row_range(limit, start, span) = ([0, start].max...[limit, start + span].min)

        def write_rgba(buf, off, color)
          buf.setbyte(off, color[:r])
          buf.setbyte(off + 1, color[:g])
          buf.setbyte(off + 2, color[:b])
          buf.setbyte(off + 3, color[:a])
        end
      end

      # Single-channel alpha mask application for @molecule/api-image-compositor.
      module CompositorMask
        module_function

        def apply_mask(raster, mask)
          same = mask[:width] == raster[:width] && mask[:height] == raster[:height]
          raster[:height].times do |row|
            raster[:width].times { |col| apply_mask_pixel(raster, mask, col, row, same) }
          end
        end

        def apply_mask_pixel(raster, mask, col, row, same)
          mx, my = mask_coords(same, col, row, raster, mask)
          factor = mask[:data].getbyte((my * mask[:width]) + mx) / 255.0
          scale_alpha(raster[:data], (((row * raster[:width]) + col) * 4) + 3, factor)
        end

        def scale_alpha(data, off, factor)
          data.setbyte(off, CompositorColor.clamp((data.getbyte(off) * factor).round, 0, 255))
        end

        def mask_coords(same, col, row, raster, mask)
          return [col, row] if same

          [scale_coord(col, raster[:width], mask[:width]), scale_coord(row, raster[:height], mask[:height])]
        end

        def scale_coord(pos, src_dim, dst_dim)
          [dst_dim - 1, ((pos.to_f / src_dim) * dst_dim).floor].min
        end
      end

      # Layer rasterizers (image, fill, gradient) for @molecule/api-image-compositor.
      module CompositorLayers
        module_function

        def invoke_resize_raw(codec, raw, width, height)
          codec.respond_to?(:resize_raw) ? codec.resize_raw(raw, width, height) : codec.resizeRaw(raw, width, height)
        end

        def apply_layer(base, layer, codec)
          raster = rasterize_layer(layer, codec)
          return unless raster

          CompositorMask.apply_mask(raster, layer[:mask].transform_keys(&:to_sym)) if layer[:mask]
          paint_layer(base, raster, layer)
        end

        def rasterize_layer(layer, codec)
          case layer[:kind].to_s
          when 'image' then rasterize_image(layer, codec)
          when 'fill' then rasterize_fill(layer)
          when 'gradient' then rasterize_gradient(layer)
          end
        end

        def rasterize_image(layer, codec)
          decoded = codec.decode(layer[:src])
          pos = layer[:position].transform_keys(&:to_sym)
          resize_decoded(codec, decoded, pos[:width] || decoded[:width], pos[:height] || decoded[:height])
        end

        def resize_decoded(codec, decoded, target_w, target_h)
          return nil if target_w <= 0 || target_h <= 0
          return decoded if target_w == decoded[:width] && target_h == decoded[:height]

          invoke_resize_raw(codec, decoded, target_w, target_h)
        end

        def rasterize_fill(layer)
          width, height = effective_size(layer[:position].transform_keys(&:to_sym))
          return nil if width <= 0 || height <= 0

          out = { data: ("\x00".b * (width * height * 4)), width:, height: }
          color = CompositorColor.parse_css_color(layer[:color]) || CompositorPainter::TRANSPARENT
          CompositorPainter.fill_rect(out, color, x: 0, y: 0, width:, height:)
          out
        end

        def rasterize_gradient(layer)
          width, height = effective_size(layer[:position].transform_keys(&:to_sym))
          return nil if width <= 0 || height <= 0

          out = { data: ("\x00".b * (width * height * 4)), width:, height: }
          CompositorPainter.paint_gradient(out, layer[:gradient].transform_keys(&:to_sym))
          out
        end

        def effective_size(pos)
          [[0, (pos[:width] || 0).floor].max, [0, (pos[:height] || 0).floor].max]
        end

        def paint_layer(base, layer_raster, layer)
          pos = layer[:position].transform_keys(&:to_sym)
          blend = (layer[:blendMode] || 'normal').to_s
          opacity = layer.key?(:opacity) && !layer[:opacity].nil? ? layer[:opacity].to_f : 1.0
          CompositorPainter.paint_overlap(base, layer_raster, [pos[:x].round, pos[:y].round], blend, opacity)
        end
      end

      # Multi-layer RGBA raster compositor for @molecule/api-image-compositor.
      module Compositor
        TRANSPARENT = CompositorPainter::TRANSPARENT

        module_function

        def raster_codec?(value)
          return false unless value

          value.respond_to?(:decode) && value.respond_to?(:encode) &&
            (value.respond_to?(:resize_raw) || value.respond_to?(:resizeRaw))
        end

        def raster_codec
          provider = Molecule::Bond.get('image')
          raise no_provider_error unless provider
          return provider if raster_codec?(provider)

          raise missing_methods_error
        end

        def no_provider_error
          Molecule::I18n.t(
            'image-compositor.error.noImageProvider', nil,
            default: 'No image provider bonded. Call bond("image", provider) at startup, ' \
                     'or pass deps.raster explicitly.'
          )
        end

        def missing_methods_error
          Molecule::I18n.t(
            'image-compositor.error.providerMissingRasterMethods', nil,
            default: 'Bonded image provider does not expose decode/encode/resizeRaw. ' \
                     'Pass deps.raster explicitly, or extend your image bond.'
          )
        end

        def composite_image(doc, options = {}, deps = {})
          opts = (options || {}).transform_keys(&:to_sym)
          codec = resolve_codec(deps)
          flat = composite_rgba(doc, codec)
          flat = apply_final_resize(flat, opts[:resize], codec) if opts[:resize]
          codec.encode(flat, (opts[:format] || 'png').to_s, opts[:quality])
        end

        def resolve_codec(deps)
          (deps || {}).transform_keys(&:to_sym)[:raster] || raster_codec
        end

        def apply_final_resize(flat, resize_opts, codec)
          res = resize_opts.transform_keys(&:to_sym)
          target_w = res[:width] || flat[:width]
          target_h = res[:height] || flat[:height]
          return flat if target_w == flat[:width] && target_h == flat[:height]

          CompositorLayers.invoke_resize_raw(codec, flat, target_w, target_h)
        end

        def composite_rgba(doc, codec)
          spec = doc.transform_keys(&:to_sym)
          width, height = validate_doc_dims(spec)
          base = { data: ("\x00".b * (width * height * 4)), width:, height: }
          fill_background(base, spec[:background]) if spec[:background]
          Array(spec[:layers]).each do |layer|
            CompositorLayers.apply_layer(base, layer.transform_keys(&:to_sym), codec)
          end
          base
        end

        def validate_doc_dims(spec)
          width = spec[:width]
          height = spec[:height]
          raise ArgumentError, 'LayeredImage.width must be a positive integer' unless width.is_a?(Integer) &&
                                                                                      width.positive?
          raise ArgumentError, 'LayeredImage.height must be a positive integer' unless height.is_a?(Integer) &&
                                                                                       height.positive?

          [width, height]
        end

        def fill_background(base, bg_str)
          color = CompositorColor.parse_css_color(bg_str) || TRANSPARENT
          CompositorPainter.fill_rect(base, color, x: 0, y: 0, width: base[:width], height: base[:height])
        end
      end
    end
  end
end
