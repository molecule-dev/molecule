# frozen_string_literal: true

require 'json'
require_relative 'file'

module Molecule
  module Providers
    module Paracrine
      # Simple flag and positional argv parser for the paracrine CLI.
      module ArgParser
        module_function

        def parse(argv)
          flags = {}
          rest = []
          idx = 0
          idx = consume(argv, idx, flags, rest) while idx < argv.length
          [flags, rest]
        end

        def consume(argv, idx, flags, rest)
          arg = argv[idx]
          unless arg.start_with?('--')
            rest << arg
            return idx + 1
          end
          assign_flag(argv, idx, flags)
        end

        def assign_flag(argv, idx, flags)
          key = argv[idx][2..]
          nxt = argv[idx + 1]
          if !nxt.nil? && !nxt.start_with?('--')
            flags[key] = nxt
            idx + 2
          else
            flags[key] = true
            idx + 1
          end
        end
      end

      # CLI runner mirroring @molecule/api-paracrine-file's runCli(argv, config).
      module Cli
        # Raised on missing or invalid CLI arguments.
        class UsageError < StandardError; end

        USAGE = 'usage: paracrine <send|recv|ack|reads|status> …  (send --from A --to B|--to * body; ' \
                'recv --for A [--unread]; ack --for A <id…>; reads <id>; status)'

        module_function

        def run(argv, config = {})
          command, *command_args = argv
          flags, rest = ArgParser.parse(command_args)
          as_text = flags['text'] == true
          store = FileStore.new(**config)
          dispatch(command, store, flags, rest, as_text)
        ensure
          store&.close
        end

        def dispatch(command, store, flags, rest, as_text)
          case command
          when 'send' then run_send(store, flags, rest, as_text)
          when 'recv' then run_recv(store, flags, as_text)
          when 'ack' then run_ack(store, flags, rest)
          when 'reads' then run_reads(store, rest, as_text)
          when 'status' then run_status(store, as_text)
          else raise UsageError, USAGE
          end
        end

        def require_flag(flags, key)
          val = flags[key]
          raise UsageError, "--#{key} <value> is required" unless val.is_a?(String) && !val.empty?

          val
        end

        def render(value, as_text) = as_text ? yield(value) : JSON.generate(value)

        def run_send(store, flags, rest, as_text)
          body = rest.join(' ')
          raise UsageError, 'a message body is required: send … <body>' if body.empty?

          msg = store.send(build_send_input(flags, body))
          [render(msg, as_text) { |m| "sent #{m[:id]} -> #{m[:to]}" }]
        end

        def build_send_input(flags, body)
          input = { from: require_flag(flags, 'from'), to: require_flag(flags, 'to'), body: }
          input[:subject] = flags['subject'].to_s if flags.key?('subject')
          input[:threadId] = require_flag(flags, 'thread') if flags.key?('thread')
          input
        end

        def run_recv(store, flags, as_text)
          query = { for: require_flag(flags, 'for') }
          query[:since] = require_flag(flags, 'since') if flags.key?('since')
          query[:unreadOnly] = true if flags['unread'] == true
          query[:subjectPrefix] = require_flag(flags, 'prefix') if flags.key?('prefix')
          format_recv(store.receive(query), as_text)
        end

        def format_recv(messages, as_text)
          return [as_text ? '(no messages)' : '[]'] if messages.empty?

          messages.map do |msg|
            render(msg, as_text) do |m|
              suffix = m[:subject].nil? ? '' : " — #{m[:subject]}"
              "#{m[:sentAt]} #{m[:from]} -> #{m[:to]}#{suffix}\n#{m[:body]}"
            end
          end
        end

        def run_ack(store, flags, rest)
          raise UsageError, 'ack needs at least one message id' if rest.empty?

          by = require_flag(flags, 'for')
          rest.each { |msg_id| store.ack(msg_id, by) }
          ["acked #{rest.length} message(s) for #{by}"]
        end

        def run_reads(store, rest, as_text)
          raise UsageError, 'reads needs exactly one message id' unless rest.length == 1

          receipts = store.reads(rest.first)
          return [as_text ? '(no receipts)' : '[]'] if receipts.empty?

          receipts.map { |rec| render(rec, as_text) { |r| "read by #{r[:by]} at #{r[:at]}" } }
        end

        def run_status(store, as_text)
          stat = store.status
          files = stat[:unreadableLegacyFiles]
          text = files.empty? ? '(no unreadable legacy files)' : files.join("\n")
          [render(stat, as_text) { text }]
        end
      end
    end
  end
end
