# frozen_string_literal: true

module Molecule
  module Utilities
    module Imap
      # Traverses IMAP BODYSTRUCTURE trees and classifies leaf parts.
      module BodyStructure
        module_function

        def flatten_body_structure(root)
          return [] unless root

          out = []
          walk_part(root, out, '1')
          out
        end

        def walk_part(node, out, path)
          children = fetch(node, :childNodes)
          if children.is_a?(Array) && !children.empty?
            children.each_with_index do |child, idx|
              child_path = path.empty? ? (idx + 1).to_s : "#{path}.#{idx + 1}"
              walk_part(child, out, child_path)
            end
            return
          end
          out << build_discovered_part(node, path)
        end

        def build_discovered_part(node, path)
          filename = extract_filename(node)
          disposition = fetch(node, :disposition)&.downcase
          raw_id = fetch(node, :id)
          inline = disposition == 'inline' || (disposition.nil? && !raw_id.to_s.empty?)
          part_hash(node, path, filename, disposition, inline)
        end

        def part_hash(node, path, filename, disposition, inline)
          raw_id = fetch(node, :id)
          {
            part: fetch(node, :part) || path,
            type: (fetch(node, :type) || 'application/octet-stream').downcase,
            encoding: fetch(node, :encoding), filename:,
            contentId: raw_id ? strip_angle_brackets(raw_id) : nil,
            disposition:, inline:, size: fetch(node, :size) || 0
          }.compact
        end

        def extract_filename(node)
          disp_params = fetch(node, :dispositionParameters)
          params = fetch(node, :parameters)
          fetch(disp_params, :filename) || fetch(params, :name)
        end

        def strip_angle_brackets(value)
          value.start_with?('<') && value.end_with?('>') ? value[1...-1] : value
        end

        def classify_text_part(part)
          return nil if part[:disposition] == 'attachment' || part[:filename]
          return 'text' if part[:type] == 'text/plain'
          return 'html' if part[:type] == 'text/html'

          nil
        end

        def attachment_part?(part)
          part[:disposition] == 'attachment' || !part[:filename].nil? || !part[:contentId].nil?
        end

        def fetch(hash, key)
          return nil unless hash.is_a?(Hash)
          return hash[key] if hash.key?(key)

          hash[key.to_s]
        end
      end
    end
  end
end
