# frozen_string_literal: true

require 'json'

module Molecule
  module Ai
    module Pipelines
      # Shared key lookup, chat-stream collection, and resilient JSON extraction.
      module Support
        FENCE_RE = /```(?:json)?\s*(.*?)```/im

        module_function

        def fetch(hash, key, default = nil)
          return default unless hash.is_a?(Hash)
          return hash[key] if hash.key?(key)

          alt = key.is_a?(Symbol) ? key.to_s : key.to_sym
          hash.key?(alt) ? hash[alt] : default
        end

        def stream_text(events)
          raw = +''
          events.each do |event|
            next unless fetch(event, :type) == 'text'

            raw << fetch(event, :content).to_s
          end
          raw
        end

        def extract_json_slice(raw)
          match = FENCE_RE.match(raw.to_s)
          body = (match ? match[1] : raw.to_s).strip
          slice_outer_json(body)
        end

        def slice_outer_json(body)
          start_idx, close_char = json_bounds_start(body)
          end_idx = start_idx ? body.rindex(close_char) : nil
          start_idx && end_idx && end_idx > start_idx ? body[start_idx..end_idx] : body
        end

        def json_bounds_start(body)
          obj_at = body.index('{')
          arr_at = body.index('[')
          return [arr_at, ']'] if arr_at && (obj_at.nil? || arr_at < obj_at)

          [obj_at, '}']
        end

        def parse_json(raw)
          JSON.parse(extract_json_slice(raw), symbolize_names: true)
        end

        def normalize_number(value)
          return value.to_i if value.is_a?(Float) && value.finite? && value == value.to_i

          value
        end
      end
    end
  end
end
