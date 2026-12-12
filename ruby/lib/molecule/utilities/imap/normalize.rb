# frozen_string_literal: true

require 'time'
require_relative 'body_structure'

module Molecule
  module Utilities
    module Imap
      # Pure normalization helpers converting raw driver structures into public IMAP shapes.
      module Normalize
        module_function

        def normalize_addresses(raw)
          return [] unless raw.is_a?(Array)

          raw.each_with_object([]) do |entry, out|
            addr = fetch(entry, :address)
            next unless addr && !addr.empty?

            item = { address: addr }
            name = fetch(entry, :name)
            item[:name] = name if name && !name.empty?
            out << item
          end
        end

        def normalize_date(raw)
          return raw.getutc if raw.is_a?(Time)
          return Time.parse(raw).utc if raw.is_a?(String) && !raw.strip.empty?

          Time.at(0).utc
        rescue ArgumentError
          Time.at(0).utc
        end

        def normalize_flags(raw)
          return [] unless raw

          raw.to_a.dup
        end

        def normalize_folder(raw)
          path = fetch(raw, :path).to_s
          delimiter = fetch(raw, :delimiter) || '/'
          name = fetch(raw, :name) || path.split(delimiter).last || path
          folder = { path:, name:, delimiter:, subscribed: fetch(raw, :subscribed) == true }
          special = fetch(raw, :specialUse)
          folder[:specialUse] = special if special && !special.empty?
          folder
        end

        def normalize_subject(raw)
          raw.is_a?(String) ? raw.strip : ''
        end

        def attachments?(root)
          return false unless root

          walk_for_attachment?(root)
        end

        def walk_for_attachment?(node)
          return true if attachment_node?(node)

          children = fetch(node, :childNodes)
          children.is_a?(Array) && children.any? { |child| walk_for_attachment?(child) }
        end

        def attachment_node?(node)
          disp = fetch(node, :disposition)&.downcase
          return true if disp == 'attachment'

          filename = BodyStructure.extract_filename(node)
          !filename.to_s.empty? && disp != 'inline'
        end

        def normalize_envelope(envelope)
          {
            from: normalize_addresses(fetch(envelope, :from)),
            to: normalize_addresses(fetch(envelope, :to)),
            cc: normalize_addresses(fetch(envelope, :cc)),
            subject: normalize_subject(fetch(envelope, :subject)),
            date: normalize_date(fetch(envelope, :date))
          }
        end

        def fetch(hash, key) = BodyStructure.fetch(hash, key)
      end
    end
  end
end
