# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-media-streaming.
  module MediaStreaming
    extend Core

    bond_type 'media-streaming',
              error: "Media streaming provider not configured. Bond one first using bond('media-streaming', provider)."

    def self.create_stream(input, options = nil)
      provider.create_stream(input, options)
    end

    def self.transcode(input, profiles)
      provider.transcode(input, profiles)
    end

    def self.generate_manifest(segments, options = nil)
      provider.generate_manifest(segments, options)
    end

    def self.get_segment(stream_id, segment_index)
      provider.get_segment(stream_id, segment_index)
    end
  end
end
