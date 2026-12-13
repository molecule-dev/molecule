# frozen_string_literal: true

require 'fileutils'
require 'json'
require 'pathname'
require_relative 'validation'

module Molecule
  module Providers
    module Paracrine
      # Reads legacy JSON files and quarantines aged unreadable files beside the SQLite store.
      class LegacyQuarantine
        LEGACY_UNREADABLE = 'legacy-unreadable'
        RECENT_WRITE_MS = 60_000
        UNREADABLE = Object.new.freeze

        def initialize(db, root)
          @db = db
          @root = root
        end

        def directory_entries(path)
          Dir.children(path).sort
        rescue Errno::ENOENT
          []
        end

        def record_existing(dir = File.join(@root, LEGACY_UNREADABLE))
          directory_entries(dir).each do |name|
            full = File.join(dir, name)
            if File.directory?(full)
              record_existing(full)
            elsif File.file?(full)
              record(relative_path(full, @root), relative_path(full, File.join(@root, LEGACY_UNREADABLE)))
            end
          end
        end

        def read_json(path, original_path)
          raw = File.read(path, encoding: 'UTF-8')
          JSON.parse(raw)
        rescue JSON::ParserError
          age_ms = (Time.now - File.stat(path).mtime) * 1000.0
          raise if age_ms < RECENT_WRITE_MS

          quarantine(path, original_path, raw)
          UNREADABLE
        end

        private

        def record(rel_path, original_path)
          @db.execute('INSERT OR IGNORE INTO legacy_unreadable(path, original_path) VALUES(?, ?)',
                      [rel_path, original_path])
        end

        def relative_path(target, base)
          Pathname.new(target).relative_path_from(Pathname.new(base)).to_s
        end

        def quarantine(path, original_path, raw)
          rel = File.join(LEGACY_UNREADABLE, original_path)
          dest = File.join(@root, rel)
          FileUtils.mkdir_p(File.dirname(dest), mode: 0o700)
          move_file(path, dest, raw)
          record(rel, original_path)
        end

        def move_file(path, dest, raw)
          return File.rename(path, dest) unless File.exist?(dest)

          existing = File.read(dest, encoding: 'UTF-8')
          raise "Refusing to overwrite a different quarantined file: #{dest}" unless existing == raw

          File.unlink(path)
        end
      end

      # Imports legacy plain-JSON paracrine directory layouts into SQLite once, atomically.
      class LegacyImporter
        EPOCH = '1970-01-01T00:00:00.000Z'

        def initialize(db, root, register_fn)
          @db = db
          @root = root
          @register_fn = register_fn
          @quarantine = LegacyQuarantine.new(db, root)
        end

        def run
          return unless @db.get_first_row("SELECT value FROM migration WHERE key = 'legacy-complete'").nil?

          @quarantine.record_existing
          import_pending_recipients
          import_messages_tree
          import_receipts_tree
          @db.execute("INSERT INTO migration(key, value) VALUES('legacy-complete', 'done')")
        end

        private

        def import_pending_recipients
          pending_root = File.join(@root, 'pending')
          @quarantine.directory_entries(pending_root).each do |name|
            next unless File.directory?(File.join(pending_root, name)) && Molecule::Paracrine.agent_id?(name)

            @register_fn.call(name)
          end
        end

        def import_messages_tree
          root = File.join(@root, 'messages')
          @quarantine.directory_entries(root).each do |mailbox|
            dir = File.join(root, mailbox)
            next unless File.directory?(dir) && Validation.valid_recipient?(mailbox)

            import_mailbox(dir, mailbox)
          end
        end

        def import_mailbox(dir, mailbox)
          @quarantine.directory_entries(dir).each do |name|
            full = File.join(dir, name)
            next unless File.file?(full) && name.end_with?('.json')

            parsed = @quarantine.read_json(full, File.join('messages', mailbox, name))
            next if parsed.equal?(LegacyQuarantine::UNREADABLE)

            msg = Validation.legacy_message(parsed)
            insert_legacy_message(msg) if msg && msg[:to] == mailbox
          end
        end

        def insert_legacy_message(msg)
          sent_ms = Validation.parse_timestamp_ms(msg[:sentAt])
          @db.execute(
            'INSERT OR IGNORE INTO messages(id, sender, recipient, subject, body, sent_at, sent_ms, thread_id) ' \
            'VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
            [msg[:id], msg[:from], msg[:to], msg[:subject], msg[:body], msg[:sentAt], sent_ms, msg[:threadId]]
          )
          insert_legacy_delivery(msg, sent_ms)
          apply_receipts_for_message(msg[:id])
        end

        def insert_legacy_delivery(msg, sent_ms)
          if msg[:to] == Molecule::Paracrine::BROADCAST
            @db.execute('INSERT OR IGNORE INTO deliveries(message_id, recipient, state, sent_ms, selection_group) ' \
                        "SELECT ?, id, 'pending', ?, 1 FROM recipients", [msg[:id], sent_ms])
          else
            @db.execute('INSERT OR IGNORE INTO deliveries(message_id, recipient, state, sent_ms, selection_group) ' \
                        "VALUES(?, ?, 'pending', ?, 0)", [msg[:id], msg[:to], sent_ms])
          end
        end

        def apply_receipts_for_message(message_id)
          @db.execute("UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL " \
                      "WHERE message_id = ? AND state = 'pending' AND EXISTS (" \
                      'SELECT 1 FROM receipts r WHERE r.message_id = deliveries.message_id ' \
                      'AND r.recipient = deliveries.recipient)', [message_id])
        end

        def import_receipts_tree
          root = File.join(@root, 'reads')
          @quarantine.directory_entries(root).each do |msg_id|
            dir = File.join(root, msg_id)
            next unless File.directory?(dir) && Validation::MESSAGE_ID_RE.match?(msg_id)

            import_receipt_dir(dir, msg_id)
          end
        end

        def import_receipt_dir(dir, msg_id)
          @quarantine.directory_entries(dir).each do |name|
            full = File.join(dir, name)
            next unless File.file?(full) && name.end_with?('.json')

            parsed = @quarantine.read_json(full, File.join('reads', msg_id, name))
            insert_legacy_receipt(msg_id, name, parsed) unless parsed.equal?(LegacyQuarantine::UNREADABLE)
          end
        end

        def insert_legacy_receipt(msg_id, name, parsed)
          recipient = name[0...-5]
          return unless Molecule::Paracrine.agent_id?(recipient)

          at = resolve_receipt_time(msg_id, parsed)
          @db.execute('INSERT OR IGNORE INTO receipts(message_id, kind, recipient, at, legacy) ' \
                      "VALUES(?, 'read', ?, ?, 1)", [msg_id, recipient, at])
          @db.execute("UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL " \
                      'WHERE message_id = ? AND recipient = ?', [msg_id, recipient])
        end

        def resolve_receipt_time(msg_id, parsed)
          return parsed['at'] if parsed.is_a?(Hash) && parsed['at'].is_a?(String)

          existing = @db.get_first_row('SELECT sent_at FROM messages WHERE id = ?', [msg_id])
          existing ? existing['sent_at'] : EPOCH
        end
      end
    end
  end
end
