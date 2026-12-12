# frozen_string_literal: true

require 'base64'
require 'chunky_png'
require_relative 'compositor'
require_relative 'sharp'

module Molecule
  module Providers
    module Imaging
      # Low-level ChunkyPNG drawing primitives for PureCanvas2DContext.
      module CanvasRasterOps
        module_function

        def resolve_color(style, global_alpha)
          rgba = CompositorColor.parse_css_color(style.to_s) || { r: 0, g: 0, b: 0, a: 255 }
          alpha = (rgba[:a] * global_alpha.clamp(0.0, 1.0)).round.clamp(0, 255)
          ChunkyPNG::Color.rgba(rgba[:r], rgba[:g], rgba[:b], alpha)
        end

        def paint_box(img, bounds, color)
          left, top, right, bottom = bounds
          ([0, top].max...[img.height, bottom].min).each do |row|
            ([0, left].max...[img.width, right].min).each { |col| blend_pixel(img, col, row, color) }
          end
        end

        def fill_ellipse(img, center, radii, color)
          cx, cy = center
          rx, ry = radii
          ([0, (cy - ry).floor].max...[img.height, (cy + ry).ceil].min).each do |row|
            fill_ellipse_row(img, row, [cx, cy, rx, ry], color)
          end
        end

        def fill_ellipse_row(img, row, spec, color)
          cx, _cy, rx, = spec
          ([0, (cx - rx).floor].max...[img.width, (cx + rx).ceil].min).each do |col|
            blend_pixel(img, col, row, color) if inside_ellipse?(col, row, spec)
          end
        end

        def inside_ellipse?(col, row, spec)
          cx, cy, rx, ry = spec
          ((((col - cx) / rx)**2) + (((row - cy) / ry)**2)) <= 1.0
        end

        def draw_line(img, first, second, color)
          origin = first.map(&:round)
          delta = [second[0].round - origin[0], second[1].round - origin[1]]
          steps = [delta.map(&:abs).max, 1].max
          (0..steps).each { |step| plot_line_step(img, origin, delta, step.fdiv(steps), color) }
        end

        def plot_line_step(img, origin, delta, ratio, color)
          col = (origin[0] + (delta[0] * ratio)).round
          row = (origin[1] + (delta[1] * ratio)).round
          blend_pixel(img, col, row, color) if in_bounds?(img, col, row)
        end

        def in_bounds?(img, col, row)
          col.between?(0, img.width - 1) && row.between?(0, img.height - 1)
        end

        def blit_image(img, buf, origin, size)
          scaled = PixelOps.resize_bilinear(buf, size[0], size[1])
          off_x, off_y = origin
          scaled.height.times do |row|
            py = off_y + row
            next unless py.between?(0, img.height - 1)

            scaled.width.times { |col| blit_pixel(img, scaled, [col, row], [off_x + col, py]) }
          end
        end

        def blit_pixel(img, scaled, src_pt, dst_pt)
          return unless dst_pt[0].between?(0, img.width - 1)

          blend_pixel(img, dst_pt[0], dst_pt[1], rgba_at(scaled, src_pt))
        end

        def rgba_at(scaled, src_pt)
          off = ((src_pt[1] * scaled.width) + src_pt[0]) * 4
          ChunkyPNG::Color.rgba(*scaled.data.byteslice(off, 4).unpack('C4'))
        end

        def blend_pixel(img, col, row, color)
          img[col, row] = ChunkyPNG::Color.compose_quick(color, img[col, row])
        end
      end

      # Pure-Ruby 2D canvas drawing context built on ChunkyPNG for @molecule/api-canvas-render.
      class PureCanvas2DContext
        attr_accessor :fill_style, :stroke_style, :line_width, :global_alpha, :font, :text_align, :text_baseline

        def initialize(width, height)
          @img = ChunkyPNG::Image.new(width, height, ChunkyPNG::Color::TRANSPARENT)
          @stack = []
          @transform = { tx: 0.0, ty: 0.0, sx: 1.0, sy: 1.0 }
          @global_alpha = 1.0
          @fill_style = '#000000'
          @stroke_style = '#000000'
          @line_width = 1.0
          @path = []
        end

        def to_png_buffer = @img.to_blob
        def save = @stack.push([@transform.dup, @global_alpha])

        def restore
          return if @stack.empty?

          @transform, @global_alpha = @stack.pop
        end

        def translate(delta_x, delta_y)
          @transform[:tx] += delta_x.to_f * @transform[:sx]
          @transform[:ty] += delta_y.to_f * @transform[:sy]
        end

        def rotate(_angle) = nil

        def scale(scale_x, scale_y)
          @transform[:sx] *= scale_x.to_f
          @transform[:sy] *= scale_y.to_f
        end

        def begin_path = @path = []
        def close_path = (@path << @path.first if @path.length > 1)
        def move_to(pos_x, pos_y) = @path << map_pt(pos_x, pos_y)
        def line_to(pos_x, pos_y) = @path << map_pt(pos_x, pos_y)

        def rect(pos_x, pos_y, width, height)
          @rect_box = [pos_x, pos_y, width, height]
          @path = [map_pt(pos_x, pos_y), map_pt(pos_x + width, pos_y),
                   map_pt(pos_x + width, pos_y + height), map_pt(pos_x, pos_y + height)]
        end

        def ellipse(center_x, center_y, rad_x, rad_y, *_angles)
          @ellipse_spec = [center_x, center_y, rad_x, rad_y]
        end

        def fill_rect(pos_x, pos_y, width, height)
          x0, y0 = map_pt(pos_x, pos_y).map(&:floor)
          x1, y1 = map_pt(pos_x + width, pos_y + height).map(&:ceil)
          CanvasRasterOps.paint_box(@img, [x0, y0, x1, y1], current_color(@fill_style))
        end

        def fill
          color = current_color(@fill_style)
          return fill_ellipse_spec(color) if @ellipse_spec
          return fill_box_or_poly(color) if @rect_box || @path.length >= 3

          nil
        ensure
          @ellipse_spec = nil
          @rect_box = nil
        end

        def stroke
          color = current_color(@stroke_style)
          @path.each_cons(2) { |first, second| CanvasRasterOps.draw_line(@img, first, second, color) }
        end

        def fill_text(_text, pos_x, pos_y)
          px, py = map_pt(pos_x, pos_y).map(&:round)
          CanvasRasterOps.paint_box(@img, [px, py - 4, px + 8, py + 2], current_color(@fill_style))
        end

        def stroke_text(_text, _pos_x, _pos_y) = nil

        def draw_image(handle, pos_x, pos_y, width, height)
          return unless handle.is_a?(PixelBuffer)

          x0, y0 = map_pt(pos_x, pos_y).map(&:round)
          x1, y1 = map_pt(pos_x + width, pos_y + height).map(&:round)
          CanvasRasterOps.blit_image(@img, handle, [x0, y0], [[1, x1 - x0].max, [1, y1 - y0].max])
        end

        private

        def map_pt(pos_x, pos_y)
          [@transform[:tx] + (pos_x.to_f * @transform[:sx]), @transform[:ty] + (pos_y.to_f * @transform[:sy])]
        end

        def current_color(style) = CanvasRasterOps.resolve_color(style, @global_alpha)

        def fill_ellipse_spec(color)
          center = map_pt(@ellipse_spec[0], @ellipse_spec[1])
          radii = [[1.0, @ellipse_spec[2].to_f * @transform[:sx].abs].max,
                   [1.0, @ellipse_spec[3].to_f * @transform[:sy].abs].max]
          CanvasRasterOps.fill_ellipse(@img, center, radii, color)
        end

        def fill_box_or_poly(color)
          return fill_rect(*@rect_box) if @rect_box

          xs = @path.map(&:first)
          ys = @path.map(&:last)
          CanvasRasterOps.paint_box(@img, [xs.min.floor, ys.min.floor, xs.max.ceil, ys.max.ceil], color)
        end
      end

      # Built-in pure-Ruby CanvasModule satisfying @molecule/api-canvas-render's canvas contract.
      module PureCanvasModule
        module_function

        def create_canvas(width, height)
          ctx = PureCanvas2DContext.new(width, height)
          canvas = Object.new
          canvas.define_singleton_method(:get_context) { |_kind| ctx }
          canvas.define_singleton_method(:to_buffer) { |_mime = 'image/png'| ctx.to_png_buffer }
          canvas
        end

        def load_image(source)
          if source.is_a?(String) && !source.start_with?('data:') && !binary_image?(source)
            raise TypeError, 'Native PNG images require an inline data URI or a Buffer'
          end

          raw = source.start_with?('data:') ? Base64.decode64(source.split(',', 2).last.to_s) : source.b
          CodecRouter.decode(raw, limit_pixels: false)
        end

        def binary_image?(str)
          str.encoding == Encoding::ASCII_8BIT || str.b.start_with?("\x89PNG".b, "\xFF\xD8".b, 'GIF'.b, 'BM'.b)
        end
      end
    end
  end
end
