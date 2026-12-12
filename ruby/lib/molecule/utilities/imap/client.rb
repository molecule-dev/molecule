# frozen_string_literal: true

require_relative 'body_structure'
require_relative 'headers'
require_relative 'normalize'

module Molecule
  module Utilities
    module Imap
      # Strongly-typed error raised by IMAP connect and client operations.
      class ImapError < StandardError
        attr_reader :code

        def initialize(code, message)
          super(message)
          @code = code
        end
      end

      # Message assembly and error-mapping helpers for Client.
      module ClientHelpers
        module_function

        def wrap_protocol_error(action, error)
          ImapError.new('protocol-error', "IMAP #{action} failed: #{error.message}")
        end

        def folder_not_found?(error)
          code = error.respond_to?(:code) ? error.code : nil
          resp_code = error.respond_to?(:server_response_code) ? error.server_response_code : nil
          code == 'NoSuchMailbox' || resp_code == 'NONEXISTENT' ||
            /no such mailbox|nonexistent/i.match?(error.message.to_s)
        end

        def decode_text(bytes, charset)
          raw = bytes.is_a?(String) ? bytes.b : bytes.pack('C*')
          enc = Encoding.find((charset || 'utf-8').to_s)
          raw.dup.force_encoding(enc).encode('UTF-8', invalid: :replace, undef: :replace)
        rescue ArgumentError
          raw.dup.force_encoding('UTF-8').scrub
        end

        def build_summary(msg)
          env = Normalize.normalize_envelope(BodyStructure.fetch(msg, :envelope))
          {
            uid: BodyStructure.fetch(msg, :uid),
            from: env[:from], to: env[:to], subject: env[:subject], date: env[:date],
            hasAttachments: Normalize.attachments?(BodyStructure.fetch(msg, :bodyStructure)),
            flags: Normalize.normalize_flags(BodyStructure.fetch(msg, :flags))
          }
        end

        def assemble_full_message(raw, downloaded)
          env = Normalize.normalize_envelope(BodyStructure.fetch(raw, :envelope))
          parts = BodyStructure.flatten_body_structure(BodyStructure.fetch(raw, :bodyStructure))
          text, html = extract_bodies(parts, downloaded)
          msg = { uid: BodyStructure.fetch(raw, :uid), from: env[:from], to: env[:to],
                  subject: env[:subject], date: env[:date],
                  attachments: build_attachments(parts, downloaded),
                  headers: Headers.parse_headers(BodyStructure.fetch(raw, :headers)) }
          attach_optional_fields(msg, env[:cc], text, html)
        end

        def extract_bodies(parts, downloaded)
          bodies = { 'text' => nil, 'html' => nil }
          parts.each do |part|
            kind = BodyStructure.classify_text_part(part)
            entry = kind && downloaded[part[:part]]
            next unless entry && entry[:content] && bodies[kind].nil?

            bodies[kind] = decode_text(entry[:content], entry.dig(:meta, :charset))
          end
          [bodies['text'], bodies['html']]
        end

        def build_attachments(parts, downloaded)
          parts.each_with_object([]) do |part, out|
            next unless BodyStructure.attachment_part?(part) && BodyStructure.classify_text_part(part).nil?

            out << build_attachment(part, downloaded[part[:part]])
          end
        end

        def build_attachment(part, entry)
          content = raw_attachment_bytes(entry)
          meta = entry.is_a?(Hash) ? (entry[:meta] || {}) : {}
          att = { contentType: meta[:contentType] || part[:type], content:,
                  size: content.bytesize, inline: part[:inline] }
          filename = meta[:filename] || part[:filename]
          att[:filename] = filename if filename
          att[:contentId] = part[:contentId] if part[:contentId]
          att
        end

        def raw_attachment_bytes(entry)
          content = entry.is_a?(Hash) ? entry[:content] : nil
          return ''.b if content.nil?

          content.is_a?(Array) ? content.pack('C*') : content
        end

        def attach_optional_fields(msg, cc_list, text, html)
          msg[:cc] = cc_list unless cc_list.empty?
          msg[:text] = text unless text.nil?
          msg[:html] = html unless html.nil?
          msg
        end
      end

      # Internal driver call wrappers shared by Client.
      module ClientOps
        private

        def ensure_connected
          raise ImapError.new('not-connected', 'IMAP client has been disconnected') unless @connected
        end

        def ensure_folder
          ensure_connected
          return @current_folder if @current_folder

          raise ImapError.new('no-folder-selected', "No IMAP folder selected \u2014 call selectFolder() first")
        end

        def search_uids(since:, search:)
          query = {}
          query[:since] = since if since
          query[:text] = search if search
          res = @driver.search(query, uid: true)
          res.is_a?(Array) ? res : []
        rescue StandardError => e
          raise ClientHelpers.wrap_protocol_error('search messages', e)
        end

        def slice_uids(uids, limit, offset)
          return [] if uids.empty?

          sorted = uids.sort
          finish = [sorted.length - offset, 0].max
          start = [finish - limit, 0].max
          sorted[start...finish] || []
        end

        def fetch_summaries(tail)
          msgs = @driver.fetch_all(tail, { uid: true, envelope: true, flags: true,
                                           bodyStructure: true, internalDate: true }, uid: true)
          msgs.map { |msg| ClientHelpers.build_summary(msg) }.sort_by { |item| -item[:uid] }
        rescue StandardError => e
          raise ClientHelpers.wrap_protocol_error('fetch message summaries', e)
        end

        def fetch_one_raw(uid)
          @driver.fetch_one(uid.to_s, { uid: true, envelope: true, flags: true, bodyStructure: true,
                                        internalDate: true, headers: true }, uid: true)
        rescue StandardError => e
          raise ClientHelpers.wrap_protocol_error("fetch message uid=#{uid}", e)
        end

        def collect_part_ids(structure)
          parts = BodyStructure.flatten_body_structure(structure)
          wanted = parts.select { |prt| BodyStructure.classify_text_part(prt) || BodyStructure.attachment_part?(prt) }
          wanted.map { |prt| prt[:part] }.uniq.reject { |pid| pid.nil? || pid.empty? }
        end

        def download_parts(uid, part_ids)
          @driver.download_many(uid, part_ids, uid: true)
        rescue StandardError => e
          raise ClientHelpers.wrap_protocol_error("download parts for uid=#{uid}", e)
        end

        def mutate_flags(uid, method_name, label)
          ensure_folder
          @driver.public_send(method_name, [uid], ['\\Seen'], uid: true)
          nil
        rescue StandardError => e
          raise if e.is_a?(ImapError)

          raise ClientHelpers.wrap_protocol_error("#{label} uid=#{uid}", e)
        end

        def close_driver
          @driver.logout
        rescue StandardError
          force_close_driver
        end

        def force_close_driver
          @driver.close
        rescue StandardError
          nil
        end
      end

      # Stateful IMAP client handle wrapping an ImapFlowLike driver.
      class Client
        include ClientOps

        def initialize(driver)
          @driver = driver
          @current_folder = nil
          @connected = true
        end

        def list_folders
          ensure_connected
          @driver.list.map { |entry| Normalize.normalize_folder(entry) }
        rescue StandardError => e
          raise if e.is_a?(ImapError)

          raise ClientHelpers.wrap_protocol_error('list folders', e)
        end

        def select_folder(name)
          ensure_connected
          @driver.mailbox_open(name)
          @current_folder = name
          nil
        rescue StandardError => e
          raise if e.is_a?(ImapError)
          raise ImapError.new('folder-not-found', "Folder not found: #{name}") if ClientHelpers.folder_not_found?(e)

          raise ClientHelpers.wrap_protocol_error("open folder #{name}", e)
        end

        def list_messages(folder:, limit: 50, offset: 0, since: nil, search: nil)
          ensure_connected
          select_folder(folder) unless @current_folder == folder
          tail = slice_uids(search_uids(since:, search:), [limit, 0].max, [offset, 0].max)
          return [] if tail.empty?

          fetch_summaries(tail)
        end

        def fetch_message(uid)
          ensure_folder
          raw = fetch_one_raw(uid)
          raise ImapError.new('message-not-found', "Message uid=#{uid} not found") unless raw

          part_ids = collect_part_ids(BodyStructure.fetch(raw, :bodyStructure))
          downloaded = part_ids.empty? ? {} : download_parts(uid, part_ids)
          ClientHelpers.assemble_full_message(raw, downloaded)
        end

        def mark_read(uid) = mutate_flags(uid, :message_flags_add, 'mark read')
        def mark_unread(uid) = mutate_flags(uid, :message_flags_remove, 'mark unread')

        def move_message(uid, to_folder)
          ensure_folder
          @driver.message_move([uid], to_folder, uid: true)
          nil
        rescue StandardError => e
          raise if e.is_a?(ImapError)

          if ClientHelpers.folder_not_found?(e)
            raise ImapError.new('folder-not-found', "Folder not found: #{to_folder}")
          end

          raise ClientHelpers.wrap_protocol_error("move uid=#{uid} \u2192 #{to_folder}", e)
        end

        def delete_message(uid)
          ensure_folder
          @driver.message_delete([uid], uid: true)
          nil
        rescue StandardError => e
          raise if e.is_a?(ImapError)

          raise ClientHelpers.wrap_protocol_error("delete uid=#{uid}", e)
        end

        def disconnect
          return unless @connected

          @connected = false
          @current_folder = nil
          close_driver
        end
      end
    end
  end
end
