# frozen_string_literal: true

require 'fileutils'
require 'securerandom'
require 'time'
require_relative 'legacy_import'
require_relative 'validation'

module Molecule
  module Providers
    module Paracrine
      # SQLite DDL statements for the paracrine backing database.
      module SchemaDdl
        DDL = <<~SQL
          CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            sender TEXT NOT NULL,
            recipient TEXT NOT NULL,
            subject TEXT,
            body TEXT NOT NULL,
            sent_at TEXT NOT NULL,
            sent_ms INTEGER NOT NULL,
            thread_id TEXT
          );
          CREATE INDEX IF NOT EXISTS messages_recipient_sent ON messages(recipient, sent_ms, id);
          CREATE TABLE IF NOT EXISTS recipients (
            id TEXT PRIMARY KEY,
            registered_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS deliveries (
            message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
            recipient TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('pending', 'claimed', 'acknowledged')),
            claim_token TEXT,
            claimed_at INTEGER,
            sent_ms INTEGER NOT NULL DEFAULT 0,
            selection_group INTEGER NOT NULL DEFAULT 0,
            emission_count INTEGER NOT NULL DEFAULT 0,
            last_emitted_at INTEGER,
            PRIMARY KEY(message_id, recipient)
          );
          CREATE TABLE IF NOT EXISTS migration (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS legacy_unreadable (path TEXT PRIMARY KEY, original_path TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS receipts (
            message_id TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('read', 'delivery')),
            recipient TEXT NOT NULL,
            at TEXT NOT NULL,
            legacy INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(message_id, kind, recipient)
          );
          CREATE INDEX IF NOT EXISTS deliveries_pending_selection
            ON deliveries(recipient, selection_group, sent_ms, message_id) WHERE state = 'pending';
          CREATE INDEX IF NOT EXISTS deliveries_stale_selection
            ON deliveries(recipient, selection_group, sent_ms, message_id, claimed_at) WHERE state = 'claimed';
          PRAGMA user_version = 1;
        SQL
      end

      # SQLite schema initialization, WAL retry, and row mapping helpers.
      module Schema
        BUSY_TIMEOUT_MS = 5_000
        DELIVERY_SUFFIX = '.delivered'
        SEQUENCE_WIDTH = 13
        MIN_MS = -9_007_199_254_740_991

        module_function

        def open_database(root)
          require 'sqlite3'
          FileUtils.mkdir_p(root, mode: 0o700)
          File.chmod(0o700, root)
          filename = File.join(root, 'paracrine.sqlite')
          db = SQLite3::Database.new(filename, results_as_hash: true)
          configure_database(db, filename)
          db
        rescue StandardError
          db&.close
          raise
        end

        def configure_database(db, filename)
          File.chmod(0o600, filename)
          db.busy_timeout(BUSY_TIMEOUT_MS)
          enable_wal(db)
          db.execute('PRAGMA synchronous = FULL')
          db.execute('PRAGMA foreign_keys = ON')
          transaction(db) { db.execute_batch(SchemaDdl::DDL) }
        end

        def enable_wal(db)
          deadline = Time.now + (BUSY_TIMEOUT_MS / 1000.0)
          delay = 0.01
          delay = [delay * 2, 0.2].min until try_enable_wal?(db, deadline, delay)
        end

        def try_enable_wal?(db, deadline, delay)
          return true if wal_mode_active?(db)

          db.execute('PRAGMA journal_mode = WAL')
          true
        rescue SQLite3::BusyException, SQLite3::LockedException
          raise if Time.now >= deadline

          remaining = [0.001, deadline - Time.now].max
          sleep((delay + (rand * delay)).clamp(0.0, remaining))
          false
        end

        def wal_mode_active?(db)
          row = db.get_first_row('PRAGMA journal_mode')
          row && row['journal_mode'].to_s.downcase == 'wal'
        end

        def transaction(db)
          db.execute('BEGIN IMMEDIATE')
          value = yield
          db.execute('COMMIT')
          value
        rescue StandardError
          db.execute('ROLLBACK')
          raise
        end

        def to_message(row)
          msg = { id: row['id'], from: row['sender'], to: row['recipient'],
                  body: row['body'], sentAt: row['sent_at'] }
          msg[:subject] = row['subject'] unless row['subject'].nil?
          msg[:threadId] = row['thread_id'] unless row['thread_id'].nil?
          msg
        end
      end

      # Claiming, acknowledging, and releasing bounded delivery leases atomically.
      module ClaimOperations
        DEFAULT_LEASE_MS = 30_000
        PENDING_SQL = 'SELECT m.*, d.selection_group, d.state AS old_state, ' \
                      'd.claim_token AS old_token, d.claimed_at AS old_claimed_at ' \
                      'FROM deliveries d JOIN messages m ON m.id = d.message_id ' \
                      "WHERE d.recipient = ? AND d.selection_group = ? AND d.sent_ms >= ? AND d.state = 'pending' " \
                      'ORDER BY d.selection_group, d.sent_ms, d.message_id LIMIT ?'
        STALE_SQL = 'SELECT m.*, d.selection_group, d.state AS old_state, ' \
                    'd.claim_token AS old_token, d.claimed_at AS old_claimed_at ' \
                    'FROM deliveries d JOIN messages m ON m.id = d.message_id ' \
                    "WHERE d.recipient = ? AND d.selection_group = ? AND d.sent_ms >= ? AND d.state = 'claimed' " \
                    'AND d.claimed_at <= ? ORDER BY d.selection_group, d.sent_ms, d.message_id LIMIT ?'
        CLAIM_UPDATE_SQL = "UPDATE deliveries SET state = 'claimed', claim_token = ?, claimed_at = ? " \
                           'WHERE message_id = ? AND recipient = ? AND state = ? ' \
                           'AND claim_token IS ? AND claimed_at IS ?'

        module_function

        def claim_pending(db, recipient, options)
          maximum = (options[:limit] || 5).floor.clamp(0, 20)
          return { claims: [], hidden: 0 } if maximum.zero?

          now = (Time.now.to_f * 1000).round
          since_ms = options[:since] ? Validation.parse_timestamp_ms(options[:since]) : Schema::MIN_MS
          ctx = { recipient:, since_ms:, stale_before: now - (options[:lease_ms] || DEFAULT_LEASE_MS),
                  maximum:, now: }
          Schema.transaction(db) { select_and_claim(db, ctx) }
        end

        def select_and_claim(db, ctx)
          candidates = gather_candidates(db, ctx)
          claims = acquire_claims(db, ctx[:recipient], candidates.first(ctx[:maximum]), ctx[:now])
          { claims:, hidden: [0, candidates.length - claims.length].max }
        end

        def gather_candidates(db, ctx)
          rows = [0, 1].flat_map { |group| probe_group(db, ctx, group) }
          rows.sort_by { |row| [row['selection_group'], row['sent_ms'], row['id']] }
        end

        def probe_group(db, ctx, group)
          probe = ctx[:maximum] + 1
          db.execute(PENDING_SQL, [ctx[:recipient], group, ctx[:since_ms], probe]) +
            db.execute(STALE_SQL, [ctx[:recipient], group, ctx[:since_ms], ctx[:stale_before], probe])
        end

        def acquire_claims(db, recipient, selected, now)
          selected.filter_map do |row|
            token = SecureRandom.uuid
            db.execute(CLAIM_UPDATE_SQL,
                       [token, now, row['id'], recipient, row['old_state'], row['old_token'], row['old_claimed_at']])
            next unless db.changes == 1

            { message: Schema.to_message(row), messageId: row['id'], recipientId: recipient, claimToken: token }
          end
        end

        def acknowledge_claims(db, claims)
          Schema.transaction(db) { claims.each { |claim| settle_claim(db, claim) } }
        end

        def settle_claim(db, claim)
          msg_id, rec_id, token = claim_fields(claim)
          db.execute("UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL " \
                     "WHERE message_id = ? AND recipient = ? AND state = 'claimed' AND claim_token = ?",
                     [msg_id, rec_id, token])
          return unless db.changes == 1

          db.execute('INSERT OR IGNORE INTO receipts(message_id, kind, recipient, at, legacy) ' \
                     "VALUES(?, 'delivery', ?, ?, 0)", [msg_id, rec_id, Time.now.utc.iso8601(3)])
        end

        def release_claims(db, claims)
          Schema.transaction(db) do
            claims.each do |claim|
              msg_id, rec_id, token = claim_fields(claim)
              db.execute("UPDATE deliveries SET state = 'pending', claim_token = NULL, claimed_at = NULL " \
                         "WHERE message_id = ? AND recipient = ? AND state = 'claimed' AND claim_token = ?",
                         [msg_id, rec_id, token])
            end
          end
        end

        def claim_fields(claim)
          [claim[:messageId] || claim['messageId'], claim[:recipientId] || claim['recipientId'],
           claim[:claimToken] || claim['claimToken']]
        end
      end

      # Message insertion and recipient registration SQL helpers.
      module MessageWriter
        RECEIVE_SQL = "SELECT * FROM messages WHERE recipient IN (?, '*') AND sent_ms >= ? " \
                      'AND NOT (? AND EXISTS (SELECT 1 FROM receipts r WHERE r.message_id = messages.id ' \
                      "AND r.kind = 'read' AND r.recipient = ?)) ORDER BY sent_ms, id"

        module_function

        def register_in_tx(db, recipient)
          db.execute('INSERT OR IGNORE INTO recipients(id, registered_at) VALUES(?, ?)',
                     [recipient, Time.now.utc.iso8601(3)])
          return if db.changes.zero?

          db.execute('INSERT OR IGNORE INTO deliveries(message_id, recipient, state, sent_ms, selection_group) ' \
                     "SELECT id, ?, 'pending', sent_ms, 1 FROM messages WHERE recipient = '*'", [recipient])
          apply_receipts(db, recipient)
        end

        def apply_receipts(db, recipient)
          db.execute("UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL " \
                     "WHERE recipient = ? AND state = 'pending' AND EXISTS (" \
                     'SELECT 1 FROM receipts r WHERE r.message_id = deliveries.message_id ' \
                     'AND r.recipient = deliveries.recipient)', [recipient])
        end

        def build_message(db, input, sent_ms)
          id = next_message_id(db, sent_ms)
          sent_at = Time.at(sent_ms / 1000.0).utc.iso8601(3)
          { id:, from: input[:from], to: input[:to], body: input[:body], sentAt: sent_at,
            subject: input[:subject], threadId: input[:thread_id] }.compact
        end

        def next_message_id(db, sent_ms)
          seq = db.get_first_value('SELECT COALESCE(MAX(rowid), 0) + 1 FROM messages').to_i
          "#{sent_ms.to_s(36)}-#{seq.to_s(36).rjust(Schema::SEQUENCE_WIDTH, '0')}-#{SecureRandom.uuid}"
        end

        def write_message(db, msg, sent_ms)
          db.execute('INSERT INTO messages(id, sender, recipient, subject, body, sent_at, sent_ms, thread_id) ' \
                     'VALUES(?, ?, ?, ?, ?, ?, ?, ?)',
                     [msg[:id], msg[:from], msg[:to], msg[:subject], msg[:body], msg[:sentAt], sent_ms,
                      msg[:threadId]])
          insert_deliveries(db, msg, sent_ms)
        end

        def insert_deliveries(db, msg, sent_ms)
          if msg[:to] == Molecule::Paracrine::BROADCAST
            db.execute('INSERT INTO deliveries(message_id, recipient, state, sent_ms, selection_group) ' \
                       "SELECT ?, id, 'pending', ?, 1 FROM recipients", [msg[:id], sent_ms])
          else
            db.execute('INSERT INTO deliveries(message_id, recipient, state, sent_ms, selection_group) ' \
                       "VALUES(?, ?, 'pending', ?, 0)", [msg[:id], msg[:to], sent_ms])
          end
        end
      end

      # Synchronous SQLite backing store for @molecule/api-paracrine-file.
      class Database
        def initialize(root)
          @root = root
          @db = Schema.open_database(root)
        end

        def close = @db.close

        def unreadable_legacy_files
          @db.execute('SELECT path FROM legacy_unreadable ORDER BY path').map { |row| File.join(@root, row['path']) }
        end

        def import_legacy
          reg = ->(recipient) { MessageWriter.register_in_tx(@db, recipient) }
          Schema.transaction(@db) { LegacyImporter.new(@db, @root, reg).run }
        end

        def register(recipient)
          Schema.transaction(@db) { MessageWriter.register_in_tx(@db, recipient) }
        end

        def insert_message(input)
          Schema.transaction(@db) do
            sent_ms = (Time.now.to_f * 1000).round
            message = MessageWriter.build_message(@db, input, sent_ms)
            MessageWriter.write_message(@db, message, sent_ms)
            message
          end
        end

        def pending(recipient)
          rows = @db.execute("SELECT message_id FROM deliveries WHERE recipient = ? AND state = 'pending' " \
                             'ORDER BY message_id', [recipient])
          rows.map { |row| "#{row['message_id']}.json" }
        end

        def receive(query)
          since_ms = query[:since] ? Validation.parse_timestamp_ms(query[:since]) : Schema::MIN_MS
          unread = query[:unread_only] ? 1 : 0
          rows = @db.execute(MessageWriter::RECEIVE_SQL, [query[:for], since_ms, unread, query[:for]])
          messages = rows.map { |row| Schema.to_message(row) }
          prefix = query[:subject_prefix]
          prefix.nil? ? messages : messages.select { |msg| (msg[:subject] || '').start_with?(prefix) }
        end

        def acknowledge(message_id, by)
          Schema.transaction(@db) do
            @db.execute('INSERT OR IGNORE INTO receipts(message_id, kind, recipient, at, legacy) ' \
                        "VALUES(?, 'read', ?, ?, 0)", [message_id, by, Time.now.utc.iso8601(3)])
            @db.execute("UPDATE deliveries SET state = 'acknowledged', claim_token = NULL, claimed_at = NULL " \
                        'WHERE message_id = ? AND recipient = ?', [message_id, by])
          end
        end

        def reads(message_id)
          rows = @db.execute('SELECT kind, recipient, at FROM receipts WHERE message_id = ? ORDER BY recipient, kind',
                             [message_id])
          rows.map do |row|
            who = row['kind'] == 'delivery' ? "#{row['recipient']}#{Schema::DELIVERY_SUFFIX}" : row['recipient']
            { messageId: message_id, by: who, at: row['at'] }
          end
        end

        def purge(before_ms, include_receipts)
          Schema.transaction(@db) do
            rows = @db.execute('DELETE FROM messages WHERE sent_ms < ? RETURNING id', [before_ms])
            if include_receipts
              rows.each { |row| @db.execute('DELETE FROM receipts WHERE message_id = ?', [row['id']]) }
            end
            rows.length
          end
        end

        def claim_pending(recipient, options) = ClaimOperations.claim_pending(@db, recipient, options)
        def acknowledge_claims(claims) = ClaimOperations.acknowledge_claims(@db, claims)
        def release_claims(claims) = ClaimOperations.release_claims(@db, claims)
      end
    end
  end
end
