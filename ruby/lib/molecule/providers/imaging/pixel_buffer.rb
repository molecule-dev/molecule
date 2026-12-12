# frozen_string_literal: true

module Molecule
  module Providers
    module Imaging
      # Parses CSS/hash background colors to 4-element RGBA byte arrays.
      module PixelBackground
        NAMED = { 'transparent' => [0, 0, 0, 0], 'white' => [255, 255, 255, 255], 'black' => [0, 0, 0, 255] }.freeze

        module_function

        def parse(color)
          return [0, 0, 0, 0] if color.nil?
          return from_hash(color) if color.is_a?(Hash)

          from_string(color.to_s)
        end

        def from_hash(hash)
          sym = hash.transform_keys(&:to_sym)
          alpha = sym[:alpha] ? (sym[:alpha].to_f * 255).round.clamp(0, 255) : 255
          [sym.fetch(:r, 0).to_i, sym.fetch(:g, 0).to_i, sym.fetch(:b, 0).to_i, alpha]
        end

        def from_string(str)
          val = str.strip.downcase
          NAMED[val] || parse_hex(val)
        end

        def parse_hex(val)
          match = val.match(/\A#([0-9a-f]{6})([0-9a-f]{2})?\z/)
          return [0, 0, 0, 255] unless match

          rgb = match[1].scan(/../).map { |pair| pair.to_i(16) }
          [*rgb, match[2] ? match[2].to_i(16) : 255]
        end
      end

      # Bilinear scaling, cropping, and pixel sampling on raw RGBA buffers.
      module PixelOps
        module_function

        def parse_background(color) = PixelBackground.parse(color)

        def resize_bilinear(src, dst_w, dst_h)
          out = +''.b
          scales = [src.width.to_f / dst_w, src.height.to_f / dst_h]
          dst_h.times { |row| append_scaled_row(out, src, dst_w, row, scales) }
          PixelBuffer.new(width: dst_w, height: dst_h, data: out, meta: src.meta)
        end

        def append_scaled_row(out, src, dst_w, row, scales)
          src_y = ((row + 0.5) * scales[1]) - 0.5
          dst_w.times { |col| out << sample_bilinear(src, ((col + 0.5) * scales[0]) - 0.5, src_y) }
        end

        def sample_bilinear(src, src_x, src_y)
          x0, x1, fx = axis_bounds(src_x, src.width - 1)
          y0, y1, fy = axis_bounds(src_y, src.height - 1)
          blend_four(src, corner_offsets(src.width, x0, y0, [x1, y1]), fx, fy)
        end

        def axis_bounds(coord, max_idx)
          lo = coord.floor.clamp(0, max_idx)
          [lo, [lo + 1, max_idx].min, (coord - lo).clamp(0.0, 1.0)]
        end

        def corner_offsets(width, lo_x, lo_y, hi_pair)
          hi_x, hi_y = hi_pair
          [((lo_y * width) + lo_x) * 4, ((lo_y * width) + hi_x) * 4,
           ((hi_y * width) + lo_x) * 4, ((hi_y * width) + hi_x) * 4]
        end

        def blend_four(src, offs, frac_x, frac_y)
          data = src.data
          weights = [frac_x, frac_y]
          (0..3).map { |chan| lerp_channel(data, offs, chan, weights) }.pack('C4')
        end

        def lerp_channel(data, offs, chan, weights)
          vals = offs.map { |off| data.getbyte(off + chan) }
          top = lerp(vals[0], vals[1], weights[0])
          bot = lerp(vals[2], vals[3], weights[0])
          lerp(top, bot, weights[1]).round.clamp(0, 255)
        end

        def lerp(first, second, weight) = (first * (1.0 - weight)) + (second * weight)

        def crop(src, left:, top:, width:, height:)
          out = +''.b
          height.times do |row|
            off = (((top + row) * src.width) + left) * 4
            out << src.data.byteslice(off, width * 4)
          end
          PixelBuffer.new(width:, height:, data: out, meta: src.meta)
        end

        def flip_vertical(src) = PixelRotate.flip_vertical(src)
        def flip_horizontal(src) = PixelRotate.flip_horizontal(src)
        def rotate_right_angle(src, turns) = PixelRotate.rotate_right_angle(src, turns)
        def rotate_arbitrary(src, angle_deg, bg_rgba) = PixelRotate.rotate_arbitrary(src, angle_deg, bg_rgba)
      end

      # Flip, right-angle transpose, and arbitrary-angle rotation transforms.
      module PixelRotate
        module_function

        def flip_vertical(src)
          stride = src.width * 4
          out = +''.b
          (src.height - 1).downto(0) { |row| out << src.data.byteslice(row * stride, stride) }
          PixelBuffer.new(width: src.width, height: src.height, data: out, meta: src.meta)
        end

        def flip_horizontal(src)
          out = +''.b
          src.height.times { |row| (src.width - 1).downto(0) { |col| out << pixel_at(src, col, row) } }
          PixelBuffer.new(width: src.width, height: src.height, data: out, meta: src.meta)
        end

        def rotate_right_angle(src, turns)
          case turns % 4
          when 0 then src
          when 1 then rotate_90_cw(src)
          when 2 then flip_horizontal(flip_vertical(src))
          else rotate_90_ccw(src)
          end
        end

        def rotate_90_cw(src)
          out = +''.b
          src.width.times { |col| (src.height - 1).downto(0) { |row| out << pixel_at(src, col, row) } }
          PixelBuffer.new(width: src.height, height: src.width, data: out, meta: src.meta)
        end

        def rotate_90_ccw(src)
          out = +''.b
          (src.width - 1).downto(0) { |col| src.height.times { |row| out << pixel_at(src, col, row) } }
          PixelBuffer.new(width: src.height, height: src.width, data: out, meta: src.meta)
        end

        def rotate_arbitrary(src, angle_deg, bg_rgba)
          rad = angle_deg * Math::PI / 180.0
          cos_a = Math.cos(rad)
          sin_a = Math.sin(rad)
          dst_w, dst_h = rotated_bounds(src, cos_a.abs, sin_a.abs)
          render_rotated(src, [dst_w, dst_h, cos_a, sin_a], bg_rgba.pack('C4'))
        end

        def rotated_bounds(src, abs_cos, abs_sin)
          [((src.width * abs_cos) + (src.height * abs_sin)).ceil,
           ((src.width * abs_sin) + (src.height * abs_cos)).ceil]
        end

        def render_rotated(src, geom, bg_bytes)
          dst_w, dst_h, cos_a, sin_a = geom
          out = +''.b
          dst_h.times do |row|
            dy = row - (dst_h / 2.0)
            dst_w.times { |col| out << rotated_pixel(src, [col - (dst_w / 2.0), dy], [cos_a, sin_a], bg_bytes) }
          end
          PixelBuffer.new(width: dst_w, height: dst_h, data: out, meta: src.meta)
        end

        def rotated_pixel(src, delta, trig, bg_bytes)
          src_x, src_y = rotated_source(src, delta, trig)
          in_bounds?(src, src_x, src_y) ? pixel_at(src, src_x, src_y) : bg_bytes
        end

        def rotated_source(src, delta, trig)
          dx, dy = delta
          cos_a, sin_a = trig
          [((dx * cos_a) + (dy * sin_a) + (src.width / 2.0)).round,
           ((-dx * sin_a) + (dy * cos_a) + (src.height / 2.0)).round]
        end

        def in_bounds?(src, col, row)
          col.between?(0, src.width - 1) && row.between?(0, src.height - 1)
        end

        def pixel_at(src, col, row)
          src.data.byteslice(((row * src.width) + col) * 4, 4)
        end
      end

      # Fit-mode resize calculations matching Sharp's cover/contain/fill/inside/outside semantics.
      module FitResize
        module_function

        def apply(buf, options)
          opts = options.transform_keys(&:to_sym)
          target_w, target_h = resolve_targets(buf, opts)
          return buf if opts[:withoutEnlargement] && target_w >= buf.width && target_h >= buf.height

          dispatch_fit(buf, opts.fetch(:fit, 'cover').to_s, target_w, target_h, opts[:background])
        end

        def resolve_targets(buf, opts)
          req_w = opts[:width]&.to_i
          req_h = opts[:height]&.to_i
          return [buf.width, buf.height] unless req_w || req_h
          return [req_w, scaled_dim(buf.height, req_w, buf.width)] unless req_h
          return [scaled_dim(buf.width, req_h, buf.height), req_h] unless req_w

          [req_w, req_h]
        end

        def scaled_dim(dim, numer, denom)
          [1, (dim * numer.fdiv(denom)).round].max
        end

        def dispatch_fit(buf, fit, target_w, target_h, background)
          case fit
          when 'fill' then PixelOps.resize_bilinear(buf, target_w, target_h)
          when 'inside' then resize_aspect(buf, scale_ratio(buf, target_w, target_h, :min))
          when 'outside' then resize_aspect(buf, scale_ratio(buf, target_w, target_h, :max))
          when 'contain' then resize_contain(buf, target_w, target_h, PixelOps.parse_background(background))
          else resize_cover(buf, target_w, target_h)
          end
        end

        def scale_ratio(buf, target_w, target_h, mode)
          [target_w.fdiv(buf.width), target_h.fdiv(buf.height)].public_send(mode)
        end

        def resize_aspect(buf, ratio)
          PixelOps.resize_bilinear(buf, [1, (buf.width * ratio).round].max, [1, (buf.height * ratio).round].max)
        end

        def resize_cover(buf, target_w, target_h)
          scaled = resize_aspect(buf, scale_ratio(buf, target_w, target_h, :max))
          left = [(scaled.width - target_w) / 2, 0].max
          top = [(scaled.height - target_h) / 2, 0].max
          PixelOps.crop(scaled, left:, top:, width: [target_w, scaled.width].min, height: [target_h, scaled.height].min)
        end

        def resize_contain(buf, target_w, target_h, bg_rgba)
          scaled = resize_aspect(buf, scale_ratio(buf, target_w, target_h, :min))
          canvas = (bg_rgba.pack('C4') * (target_w * target_h)).b
          blit_centered(canvas, target_w, scaled, (target_w - scaled.width) / 2, (target_h - scaled.height) / 2)
          PixelBuffer.new(width: target_w, height: target_h, data: canvas, meta: buf.meta)
        end

        def blit_centered(canvas, canvas_w, scaled, pad_x, pad_y)
          row_bytes = scaled.width * 4
          scaled.height.times do |row|
            dst_off = (((pad_y + row) * canvas_w) + pad_x) * 4
            canvas[dst_off, row_bytes] = scaled.data.byteslice(row * row_bytes, row_bytes)
          end
        end
      end

      # Immutable RGBA pixel buffer carrying format and optional EXIF/density metadata.
      class PixelBuffer
        ORIENT_OPS = {
          2 => ->(buf) { PixelOps.flip_horizontal(buf) },
          3 => ->(buf) { PixelOps.rotate_right_angle(buf, 2) },
          4 => ->(buf) { PixelOps.flip_vertical(buf) },
          5 => ->(buf) { PixelOps.flip_horizontal(PixelOps.rotate_right_angle(buf, 1)) },
          6 => ->(buf) { PixelOps.rotate_right_angle(buf, 1) },
          7 => ->(buf) { PixelOps.flip_horizontal(PixelOps.rotate_right_angle(buf, 3)) },
          8 => ->(buf) { PixelOps.rotate_right_angle(buf, 3) }
        }.freeze

        attr_reader :width, :height, :data, :meta

        def initialize(width:, height:, data:, meta: {})
          @width = width
          @height = height
          @data = data.b
          @meta = meta.dup
        end

        def any_transparent?
          (@width * @height).times { |idx| return true if @data.getbyte((idx * 4) + 3) < 255 }
          false
        end

        def auto_orient
          op = ORIENT_OPS[@meta[:orientation]]
          op ? op.call(self) : self
        end

        def rotate(angle, background: nil)
          norm = angle.to_f % 360.0
          return PixelOps.rotate_right_angle(self, (norm / 90.0).round) if (norm % 90.0).zero?

          PixelOps.rotate_arbitrary(self, norm, PixelOps.parse_background(background))
        end
      end
    end
  end
end
