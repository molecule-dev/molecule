# frozen_string_literal: true

module Molecule
  module Utilities
    module AnimationRenderer
      # Hex color parsing and channel-wise RGBA interpolation helpers.
      module ColorMath
        HEX_RE = /\A#[0-9a-fA-F]+\z/

        module_function

        def lerp_color(color_a, color_b, progress)
          ca = parse_hex(color_a)
          cb = parse_hex(color_b)
          return progress < 0.5 ? color_a : color_b unless ca && cb

          keys = ca[:has_alpha] || cb[:has_alpha] ? %i[r g b a] : %i[r g b]
          "##{keys.map { |ch| lerp_channel(ca[ch], cb[ch], progress) }.join}"
        end

        def lerp_channel(val_a, val_b, progress)
          hex_byte(js_round(Interpolate.lerp(val_a, val_b, progress)))
        end

        def parse_hex(str)
          return nil unless str.is_a?(String) && HEX_RE.match?(str)

          body = str[1..]
          case body.length
          when 3 then parse_hex3(body)
          when 6 then parse_hex6(body)
          when 8 then parse_hex8(body)
          end
        end

        def parse_hex3(body)
          { r: (body[0] * 2).to_i(16), g: (body[1] * 2).to_i(16), b: (body[2] * 2).to_i(16), a: 255, has_alpha: false }
        end

        def parse_hex6(body)
          { r: body[0, 2].to_i(16), g: body[2, 2].to_i(16), b: body[4, 2].to_i(16), a: 255, has_alpha: false }
        end

        def parse_hex8(body)
          {
            r: body[0, 2].to_i(16), g: body[2, 2].to_i(16),
            b: body[4, 2].to_i(16), a: body[6, 2].to_i(16), has_alpha: true
          }
        end

        def js_round(num)
          (num.to_f + 0.5).floor
        end

        def hex_byte(num)
          format('%02x', num.clamp(0, 255))
        end
      end

      # Pure keyframe interpolation and easing helpers.
      module Interpolate
        module_function

        def apply_easing(progress, easing = nil)
          clamped = progress.to_f
          return 0 if clamped <= 0
          return 1 if clamped >= 1

          ease_curve(clamped, easing)
        end

        def ease_curve(progress, easing)
          case easing
          when nil, 'linear' then progress
          when 'step' then 0
          when 'ease-in' then progress * progress
          when 'ease-out' then 1.0 - ((1.0 - progress) * (1.0 - progress))
          when 'ease-in-out'
            progress < 0.5 ? 2.0 * progress * progress : 1.0 - ((((-2.0 * progress) + 2.0)**2) / 2.0)
          else raise StandardError, "Unknown easing: #{easing}"
          end
        end

        def lerp(start_val, end_val, progress)
          start_val + ((end_val - start_val) * progress)
        end

        def lerp_color(color_a, color_b, progress)
          ColorMath.lerp_color(color_a, color_b, progress)
        end

        def js_round(num)
          ColorMath.js_round(num)
        end

        def value_at_time(track, time)
          return nil if track.nil? || track.empty?
          return kf_value(track[0]) if track.length == 1 || time <= kf_time(track[0])

          last = track.last
          return kf_value(last) if time >= kf_time(last)

          interpolate_segment(track, time)
        end

        def interpolate_segment(track, time)
          (0...(track.length - 1)).each do |idx|
            kf_a = track[idx]
            kf_b = track[idx + 1]
            next unless time.between?(kf_time(kf_a), kf_time(kf_b))

            return blend_keyframes(kf_a, kf_b, time)
          end
          kf_value(track.last)
        end

        def blend_keyframes(kf_a, kf_b, time)
          span = kf_time(kf_b) - kf_time(kf_a)
          eased = span <= 0 ? 1 : apply_easing((time - kf_time(kf_a)).to_f / span, kf_field(kf_a, :easing))
          interpolate_pair(kf_value(kf_a), kf_value(kf_b), eased)
        end

        def interpolate_pair(val_a, val_b, eased)
          return lerp(val_a, val_b, eased) if val_a.is_a?(Numeric) && val_b.is_a?(Numeric)
          return lerp_color(val_a, val_b, eased) if val_a.is_a?(String) && val_b.is_a?(String)

          eased < 1 ? val_a : val_b
        end

        def kf_time(frame)
          kf_field(frame, :time)
        end

        def kf_value(frame)
          kf_field(frame, :value)
        end

        def kf_field(hash, key)
          hash.key?(key) ? hash[key] : hash[key.to_s]
        end
      end
    end
  end
end
