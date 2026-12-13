# frozen_string_literal: true

require 'base64'
require 'net/imap'

module Molecule
  module Utilities
    module Imap
      # Formatting helpers translating Net::IMAP responses to ImapFlowLike hashes.
      module NetImapFormat
        SPECIAL_USE = %i[Inbox Sent Drafts Trash Junk Archive All Flagged].freeze

        module_function

        def build_ssl_options(options)
          return false if options[:secure] == false

          options.dig(:tls, :rejectUnauthorized) == false ? { verify_mode: OpenSSL::SSL::VERIFY_NONE } : true
        end

        def extract_special_use(attrs)
          found = (attrs || []).find { |atr| SPECIAL_USE.include?(atr) }
          found ? "\\#{found}" : nil
        end

        def build_search_criteria(query)
          criteria = []
          criteria.push('SINCE', Net::IMAP.format_date(query[:since])) if query[:since]
          criteria.push('TEXT', query[:text]) if query[:text]
          criteria.empty? ? ['ALL'] : criteria
        end

        def convert_fetch_row(row)
          attr = row.attr
          { uid: attr['UID'], flags: (attr['FLAGS'] || []).map { |flg| "\\#{flg}" },
            envelope: convert_envelope(attr['ENVELOPE']),
            internalDate: attr['INTERNALDATE'], headers: attr['BODY[HEADER]'] }
        end

        def convert_envelope(env)
          return nil unless env

          { date: env.date, subject: env.subject, from: convert_addrs(env.from),
            to: convert_addrs(env.to), cc: convert_addrs(env.cc) }
        end

        def convert_addrs(list)
          (list || []).map { |addr| { name: addr.name, address: "#{addr.mailbox}@#{addr.host}" } }
        end
      end

      # Net::IMAP-backed driver adapting Ruby's net-imap gem to the ImapFlowLike interface.
      class NetImapDriver
        def initialize(options)
          @options = options
          @imap = nil
        end

        def connect
          ssl = NetImapFormat.build_ssl_options(@options)
          @imap = Net::IMAP.new(@options[:host], port: @options[:port], ssl:)
          authenticate
        end

        def logout
          @imap&.logout
          @imap&.disconnect
        end

        def close = @imap&.disconnect

        def list
          (@imap.list('', '*') || []).map do |box|
            { path: box.name, delimiter: box.delim || '/',
              specialUse: NetImapFormat.extract_special_use(box.attr), subscribed: !box.attr.include?(:Noselect) }
          end
        end

        def mailbox_open(path) = @imap.select(path)

        def search(query, uid: true)
          criteria = NetImapFormat.build_search_criteria(query)
          uid ? @imap.uid_search(criteria) : @imap.search(criteria)
        end

        def fetch_one(seq, _query, uid: true)
          items = %w[UID ENVELOPE FLAGS BODYSTRUCTURE INTERNALDATE BODY.PEEK[HEADER]]
          row = (uid ? @imap.uid_fetch(seq.to_i, items) : @imap.fetch(seq.to_i, items))&.first
          row ? NetImapFormat.convert_fetch_row(row) : false
        end

        def fetch_all(range, _query, uid: true)
          items = %w[UID ENVELOPE FLAGS BODYSTRUCTURE INTERNALDATE]
          rows = uid ? @imap.uid_fetch(range, items) : @imap.fetch(range, items)
          (rows || []).map { |row| NetImapFormat.convert_fetch_row(row) }
        end

        def message_flags_add(range, flags, uid: true) = store_flags(range, '+FLAGS', flags, uid:)
        def message_flags_remove(range, flags, uid: true) = store_flags(range, '-FLAGS', flags, uid:)

        def message_move(range, destination, uid: true)
          uid ? @imap.uid_move(range, destination) : @imap.move(range, destination)
        end

        def message_delete(range, uid: true)
          store_flags(range, '+FLAGS', ['\\Deleted'], uid:)
          @imap.expunge
        end

        def download_many(uid_val, parts, uid: true)
          parts.each_with_object({}) do |part, out|
            attr = "BODY.PEEK[#{part}]"
            row = (uid ? @imap.uid_fetch(uid_val, [attr]) : @imap.fetch(uid_val, [attr]))&.first
            out[part] = { meta: {}, content: row&.attr&.fetch(attr, nil) }
          end
        end

        private

        def store_flags(range, mode, flags, uid:)
          syms = flags.map { |flg| flg.delete_prefix('\\').to_sym }
          uid ? @imap.uid_store(range, mode, syms) : @imap.store(range, mode, syms)
        end

        def authenticate
          auth = @options[:auth]
          if auth[:accessToken]
            @imap.authenticate('XOAUTH2', auth[:user], auth[:accessToken])
          else
            @imap.login(auth[:user], auth[:pass])
          end
        end
      end
    end
  end
end
