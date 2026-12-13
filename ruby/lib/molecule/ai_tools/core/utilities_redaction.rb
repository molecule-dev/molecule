# frozen_string_literal: true

require_relative 'part2_bridge'

module Molecule
  module Core
    module AiTools
      # Shell quoting, control-char stripping, and env-dump / code-safe secret redaction.
      module UtilitiesRedaction
        SECRET_KEYWORDS = 'SECRET|PASSWORD|PASSWD|PWD|TOKEN|API_KEY|APIKEY|PRIVATE_KEY|' \
                          'DATABASE_URL|REDIS_URL|AUTH(?!OR(?!IZ))|CREDENTIAL|ACCESS_KEY|' \
                          'SIGNING_KEY|ENCRYPTION_KEY|CONNECTION_STRING|SERVICE_ACCOUNT|DSN|SMTP_PASS|_KEY'

        SECRET_KEY_PATTERN = /^(.*(?:#{SECRET_KEYWORDS})[A-Za-z0-9_]*)=(?![{<])(.+)$/i
        SECRET_ENV_ASSIGNMENT = /^((?:export[ \t]+)?[A-Za-z0-9_]*(?:#{SECRET_KEYWORDS})[A-Za-z0-9_]*)=(?![{<])(.+)$/i
        SECRET_JSON_DQ = %r{
          ((?<![\w@/.-])['"]?(?:\w*(?:#{SECRET_KEYWORDS})\w*)['"]?\s*[:=]\s*)
          "(?:[^"\\\n]|\\.)*(?:"|(?=\n)|\z)
        }ix
        SECRET_JSON_SQ = %r{
          ((?<![\w@/.-])['"]?(?:\w*(?:#{SECRET_KEYWORDS})\w*)['"]?\s*[:=]\s*)
          '(?:[^'\\\n]|\\.)*(?:'|(?=\n)|\z)
        }ix

        NON_SECRET_VALUES = Set.new(%w[current-password new-password one-time-code webauthn password username]).freeze
        REDACTION_MASK = /'\[REDACTED\]'|"\[REDACTED\]"|=[ \t]*\[REDACTED\]/
        VERSION_RE = /\A[\^~]?\d+\.\d+\.\d+(?:[-+][\w.-]+)?\z/

        class << self
          def shell_quote(str)
            unless str.is_a?(String)
              raise ArgumentError, "shellQuote expected a string, received #{str.nil? ? 'undefined' : str.class}"
            end

            "'#{str.gsub("'", "'\\\\''")}'"
          end

          def strip_control_chars(str)
            str.gsub(/[\x00-\x08\x0B\x0C\x0E-\x1F]/, '')
          end

          def redact_secrets(str)
            step1 = str.gsub(SECRET_KEY_PATTERN, '\1=[REDACTED]')
            step2 = redact_json_quotes(step1, SECRET_JSON_DQ, '"')
            redact_json_quotes(step2, SECRET_JSON_SQ, "'")
          end

          def redact_secrets_in_code(str)
            str.gsub(SECRET_ENV_ASSIGNMENT, '\1=[REDACTED]')
          end

          def added_redaction_mask(next_str, previous)
            before = previous.scan(REDACTION_MASK).length
            after = next_str.scan(REDACTION_MASK)
            return nil if after.length <= before

            after[before] || after[0] || '[REDACTED]'
          end

          def env_file_path?(path)
            base = path.to_s.split('/').last || ''
            base == '.env' || base.start_with?('.env.') || base.end_with?('.env')
          end
          alias is_env_file_path env_file_path?

          private

          def redact_json_quotes(str, pattern, quote)
            str.gsub(pattern) do |matched|
              match = Regexp.last_match
              replace_json_secret(matched, match[1], match.begin(0), str, quote)
            end
          end

          def replace_json_secret(matched, prefix, offset, whole, quote)
            value = matched[prefix.length..]
            inner = value[1...-1] || ''
            return matched if non_secret_json_context?(whole, offset, matched.length, inner)

            "#{prefix}#{quote}[REDACTED]#{quote}"
          end

          def non_secret_json_context?(whole, offset, len, inner)
            return true if /\A\s*\|/.match?(whole[(offset + len)..].to_s)
            return true if /\btype\s+\z/.match?(whole[[0, offset - 16].max...offset].to_s)

            inner.empty? || VERSION_RE.match?(inner) || NON_SECRET_VALUES.include?(inner.downcase)
          end
        end
      end

      # Classifies read-only workspace inspection and source-printing commands for redaction grading.
      module SourcePrintClassifier
        SOURCE_FILE_RE = /\.(?:[cm]?[jt]sx?|css|scss|html|vue|svelte|md|sql|hurl)\z/
        INSPECTION_PROGRAMS = Set.new(%w[find ls wc]).freeze
        FIND_NOT_INSPECTION = /\A-(?:exec|execdir|ok|okdir|delete|fls|fprint|fprint0|fprintf)/
        ALLOWED_SEPARATORS = Set.new(['', ';', '&&', "\n", '|']).freeze
        FILTER_PROGRAMS = /\A(?:head|tail|sort|uniq|wc|cut|nl|grep)\z/
        PRINT_PROGRAMS = /\A(?:cat|head|tail|nl|sed|grep|rg)\z/

        SOURCE_PRINT_OPTIONS = {
          'cat' => { flags: /\A-[AbeEnstTv]+\z/, values: [] },
          'head' => { flags: /\A(?:-\d+|-[qv]|-[nc]\d+|--(?:lines|bytes)=\d+)\z/, values: %w[-n -c] },
          'tail' => { flags: /\A(?:-\d+|-[qv]|-[nc]\+?\d+|--(?:lines|bytes)=\+?\d+)\z/, values: %w[-n -c] },
          'nl' => { flags: /\A-b[ant]\z/, values: %w[-b -d -f -h -i -l -n -s -v -w] },
          'grep' => { flags: /\A(?:-[nEHhivwxFobcsq]+|-[ABC]\d+)\z/, values: %w[-A -B -C] },
          'rg' => { flags: /\A(?:-[nHhivwxFocqs]+|-[ABC]\d+)\z/, values: %w[-A -B -C] },
          'sort' => { flags: /\A-[bdfgimnruVz]+\z/, values: %w[-k -t] },
          'uniq' => { flags: /\A-[cdui]+\z/, values: %w[-f -s -w] },
          'wc' => { flags: /\A-[clmwL]+\z/, values: [] },
          'cut' => { flags: /\A-s\z/, values: %w[-b -c -d -f] }
        }.freeze

        class << self
          def prints_only_source?(command)
            prints_only?(command, false)
          end
          alias prints_only_source prints_only_source?

          def read_only_inspection?(command)
            prints_only?(command, true)
          end
          alias is_read_only_inspection read_only_inspection?

          private

          def prints_only?(command, inspection)
            return false if /\.env\b/.match?(command)

            state = { prints: false, previous_end: 0 }
            located = Part2Bridge.call_part2(:Analysis, :CommandPosition, :located_command_segments, command) { [] }
            located.each { |loc| return false unless validate_located_segment?(command, loc, inspection, state) }
            state[:prints] && /\A[\s;]*\z/.match?(command[state[:previous_end]..].to_s)
          end

          def validate_located_segment?(command, loc, inspection, state)
            return false unless segment_boundaries_ok?(command, loc, state[:previous_end])

            state[:previous_end] = Support.lookup(loc, :end)
            seg = Support.lookup(loc, :segment)
            args = literal_segment_args(Support.lookup(seg, :program), Support.lookup(seg, :args))
            !args.nil? && classify_segment?(seg, loc, args, inspection, state)
          end

          def segment_boundaries_ok?(command, loc, prev_end)
            seg = Support.lookup(loc, :segment)
            return false unless located_span_present?(loc, seg) && Array(Support.lookup(loc, :assignments)).empty?

            ALLOWED_SEPARATORS.include?(Support.lookup(loc, :separator).to_s) &&
              Support.lookup(loc, :terminator) != '&' &&
              raw_slice_ok?(command, prev_end, loc, Support.lookup(seg, :program).to_s)
          end

          def located_span_present?(loc, seg)
            !seg.nil? && !Support.lookup(loc, :start).nil? && !Support.lookup(loc, :end).nil? &&
              !Support.lookup(loc, :programOffset).nil?
          end

          def raw_slice_ok?(command, prev_end, loc, prog)
            start_at = Support.lookup(loc, :start)
            prog_at = Support.lookup(loc, :programOffset)
            /\A[\s;&|]*\z/.match?(command[prev_end...start_at].to_s) &&
              command[start_at...prog_at].to_s.strip.empty? &&
              command[prog_at, prog.length] == prog
          end

          def literal_segment_args(program, raw_args)
            SourcePrintFileArgs.literal_segment_args(program, raw_args)
          end

          def classify_segment?(seg, loc, args, inspection, state)
            prog = Support.lookup(seg, :program).to_s
            sep = Support.lookup(loc, :separator).to_s
            piped = sep == '|' || Support.lookup(loc, :terminator) == '|'
            return valid_cd?(args, piped) if prog == 'cd'
            return valid_label?(prog, args, piped) if %w[echo printf].include?(prog)
            return accept_inspection?(prog, args, state) if inspection_segment?(inspection, prog, sep)

            validate_print_or_filter?(prog, args, sep == '|', state)
          end

          def inspection_segment?(inspection, prog, sep)
            inspection && INSPECTION_PROGRAMS.include?(prog) && sep != '|'
          end

          def valid_cd?(args, piped)
            !piped && args.length == 1 && !args[0].start_with?('-')
          end

          def valid_label?(prog, args, piped)
            return false if piped || args.empty?
            return true unless prog == 'printf'

            !args[0].start_with?('-') && !args[0].gsub(/%%|%s/, '').include?('%')
          end

          def accept_inspection?(prog, args, state)
            return false if prog == 'find' && args.any? { |arg| FIND_NOT_INSPECTION.match?(arg) }

            state[:prints] = true
          end

          def validate_print_or_filter?(prog, args, filter, state)
            return false unless (filter ? FILTER_PROGRAMS : PRINT_PROGRAMS).match?(prog)

            files = SourcePrintFileArgs.parse(prog, args)
            return false if files.nil?
            return files.empty? if filter

            source_files_only?(files) ? (state[:prints] = true) : false
          end

          def source_files_only?(files)
            !files.empty? && files.all? { |file| !file.start_with?('-') && SOURCE_FILE_RE.match?(file) }
          end
        end
      end

      # Parses file operands from safe printing/filtering commands.
      module SourcePrintFileArgs
        module_function

        def literal_segment_args(program, raw_args)
          label = %w[echo printf].include?(program)
          Array(raw_args).each_with_object([]) do |word, out|
            next if !label && word == '2>/dev/null'

            lit = source_read_literal(word)
            return nil if lit.nil?

            out << lit
          end
        end

        def source_read_literal(word)
          return nil if /[$`]/.match?(word)
          return word[1...-1] if /\A'[^']*'\z/.match?(word)
          return word[1...-1].gsub(/\\(["\\])/, '\1') if /\A"(?:[^"\\]|\\.)*"\z/.match?(word)

          %r{\A[a-zA-Z0-9_./:@%+,=-]+\z}.match?(word) ? word : nil
        end

        def parse(program, args)
          if program == 'sed'
            return args[0] == '-n' && /\A\d+(?:,\d+)?p\z/.match?(args[1].to_s) ? args[2..] : nil
          end

          options = SourcePrintClassifier::SOURCE_PRINT_OPTIONS[program]
          options ? scan_operands(program, args, options) : nil
        end

        def scan_operands(program, args, options)
          search = %w[grep rg].include?(program)
          state = { files: [], pattern: search && args.include?('-e'), ended: false, idx: 0 }
          while state[:idx] < args.length
            return nil unless consume_arg?(args, options, search, state)

            state[:idx] += 1
          end
          search && !state[:pattern] ? nil : state[:files]
        end

        def consume_arg?(args, options, search, state)
          arg = args[state[:idx]]
          return consume_option?(arg, args, options, search, state) if !state[:ended] && arg.start_with?('-')

          if search && !state[:pattern]
            state[:pattern] = true
          else
            state[:files] << arg
          end
          true
        end

        def consume_option?(arg, args, options, search, state)
          return state[:ended] = true if arg == '--'
          return consume_value_option?(args, state, pattern: true) if search && arg == '-e'
          return consume_value_option?(args, state) if options[:values].include?(arg)

          options[:flags].match?(arg)
        end

        def consume_value_option?(args, state, pattern: false)
          state[:idx] += 1
          return false if args[state[:idx]].nil?

          state[:pattern] = true if pattern
          true
        end
      end
    end
  end
end
