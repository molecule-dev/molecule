# frozen_string_literal: true

require_relative 'interpolate'

module Molecule
  module Utilities
    module AnimationRenderer
      # Builds per-frame CanvasDocument-shaped snapshots from AnimationDocuments.
      module Snapshot
        TRANSFORM_KEYS = %w[x y rotation scaleX scaleY opacity].freeze

        module_function

        def snapshot_at_time(doc, time)
          out = {
            'width' => fetch(doc, :width),
            'height' => fetch(doc, :height)
          }
          background = fetch(doc, :background)
          out['background'] = background if background && !background.empty?
          out['layers'] = (fetch(doc, :layers) || []).map { |layer| snapshot_layer(layer, time) }
          out
        end

        def snapshot_layer(layer, time)
          out = stringify_keys(fetch(layer, :shape) || {})
          out['kind'] = fetch(layer, :kind)
          apply_transform(out, fetch(layer, :transform))
          apply_tracks(out, fetch(layer, :tracks), time)
          apply_children(out, layer, time)
          out
        end

        def apply_transform(out, transform)
          return unless transform.is_a?(Hash)

          TRANSFORM_KEYS.each do |key|
            val = fetch(transform, key.to_sym)
            out[key] = val unless val.nil?
          end
        end

        def apply_tracks(out, tracks, time)
          return unless tracks.is_a?(Hash)

          tracks.each do |raw_key, track|
            next if track.nil? || track.empty?

            val = Interpolate.value_at_time(track, time)
            next if val.nil?

            key = raw_key.to_s
            target = key.start_with?('transform.') ? key.delete_prefix('transform.') : key
            out[target] = val
          end
        end

        def apply_children(out, layer, time)
          children = fetch(layer, :children)
          return unless fetch(layer, :kind) == 'group' && children.is_a?(Array)

          out['children'] = children.map { |child| snapshot_layer(child, time) }
        end

        def stringify_keys(hash)
          hash.each_with_object({}) { |(key, val), acc| acc[key.to_s] = val }
        end

        def fetch(hash, key)
          return nil unless hash.is_a?(Hash)

          hash.key?(key) ? hash[key] : hash[key.to_s]
        end
      end
    end
  end
end
