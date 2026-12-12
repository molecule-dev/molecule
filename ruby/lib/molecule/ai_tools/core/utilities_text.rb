# frozen_string_literal: true

require 'json'
require_relative 'part2_bridge'
require_relative 'utilities_constants'
require_relative 'utilities_redaction'

module Molecule
  module Core
    module AiTools
      # HTML outlining and line windowing helpers.
      module UtilitiesHtmlAndLines
        MAX_HTML_OUTLINE_LINE_CHARS = 200

        class << self
          def slice_lines(content, window = nil)
            raw_off = Support.numeric_value(Support.lookup(window, :offset))
            raw_lim = Support.numeric_value(Support.lookup(window, :limit))
            has_off = !raw_off.nil? && !raw_off.zero?
            has_lim = !raw_lim.nil? && raw_lim.positive?
            return nil unless has_off || has_lim

            build_line_slice(content.split("\n", -1), raw_off, raw_lim, has_off, has_lim)
          end

          def serialized_chars(text)
            JSON.generate(text).length - 2
          end

          def lines_within_serialized(content, chars)
            used = 0
            lines = 0
            content.split("\n", -1).each do |line|
              used += serialized_chars(line) + 2
              break if used > chars && lines.positive?

              lines += 1
            end
            [1, lines].max
          end

          def looks_like_html?(text)
            /\A\s*(?:<!doctype\s+html|<html[\s>])/i.match?(text.to_s)
          end
          alias looks_like_html looks_like_html?

          def html_outline(text, label = 'document')
            looks_like_html?(text) ? HtmlOutliner.new(text, label).build : nil
          end

          private

          def build_line_slice(all, raw_off, raw_lim, has_off, has_lim)
            total = all.length
            offset = compute_offset(total, raw_off, has_off)
            limit = has_lim ? raw_lim.truncate : total - offset + 1
            picked = all[(offset - 1), limit] || []
            { text: picked.join("\n"), offset:, lines: picked.length, totalLines: total,
              truncated: offset > 1 || offset - 1 + picked.length < total }
          end

          def compute_offset(total, raw_off, has_off)
            return 1 unless has_off
            return [1, total + raw_off.truncate + 1].max if raw_off.negative?

            [raw_off.truncate, total].min
          end
        end

        # Line-based HTML document outliner.
        class HtmlOutliner
          def initialize(text, label)
            @text = text
            @label = label
            @lines = text.split("\n", -1)
            @out = []
            @skipped = 0
            @skipped_chars = 0
            @truncated = false
          end

          def build
            @lines.each_with_index { |line, idx| break unless process_line?(line, idx) }
            flush_skipped
            "#{header_text}\n\n#{@out.join("\n")}"
          end

          private

          def process_line?(line, idx)
            trimmed = line.strip
            return record_skipped?(line) unless trimmed.start_with?('<')

            if @out.length >= UtilitiesConstants::MAX_HTML_OUTLINE_LINES
              @truncated = true
              return false
            end
            emit_tag_line(trimmed, idx + 1)
            true
          end

          def record_skipped?(line)
            @skipped += 1
            @skipped_chars += line.length + 1
            true
          end

          def emit_tag_line(trimmed, line_num)
            flush_skipped
            lim = MAX_HTML_OUTLINE_LINE_CHARS
            shown = trimmed.length > lim ? "#{trimmed[0, lim]}… (#{trimmed.length} chars on this line)" : trimmed
            @out << "#{line_num.to_s.rjust(6)}  #{shown}"
          end

          def flush_skipped
            return if @skipped.zero?

            noun = @skipped == 1 ? 'line' : 'lines'
            @out << "        … #{@skipped} more #{noun} (#{format_size(@skipped_chars)}) …"
            @skipped = 0
            @skipped_chars = 0
          end

          def format_size(chars)
            return "#{(chars / 1024.0).round} KB" if chars >= 1024

            "#{chars} char#{'s' unless chars == 1}"
          end

          def header_text
            cap = @truncated ? " (Outline capped at #{UtilitiesConstants::MAX_HTML_OUTLINE_LINES} lines.)" : ''
            "OUTLINE of #{@label} — #{format_size(@text.length)}, #{@lines.length} lines. " \
              'Its tags and the tags that open each section, one line each; ' \
              "tag bodies (CSS, JS, text) are not shown.#{cap}"
          end
        end
      end

      # Truncation and failure-block extraction helpers.
      module UtilitiesTruncation
        FAILURE_BLOCK_HEADER = /^\s*\d+\)\s+(?:\[[^\]\n]*\]\s*›\s*)?(?=[^\n]*›)(.+?)\s*─*\s*$/
        TALLY_RE = /^\s*\d+ (?:failed|passed|flaky|skipped|did not run|interrupted)\b[^\n]{0,40}$/

        class << self
          def truncate(str, max_length)
            str.length <= max_length ? str : "#{str[0, max_length]}\n\n... (truncated)"
          end

          def truncate_middle(str, max_length)
            return str if str.length <= max_length

            body = truncate_middle_body(str, [max_length / 2, max_length - 200].max)
            with_run_tally(str, body)
          end

          def failure_blocks(str)
            FailureBlockExtractor.extract(str)
          end

          private

          def with_run_tally(original, cut)
            lost = original.scan(TALLY_RE).map(&:strip).reject { |line| cut.include?(line) }
            lost.empty? ? cut : "#{cut}\n[run tally] #{lost.join(' · ')}"
          end

          def truncate_middle_body(str, max_length)
            notice_reserve = 140
            failures = failure_blocks(str)
            return str[0, max_length] if max_length <= notice_reserve && failures.empty?

            budget = [0, max_length - notice_reserve].max
            failures.empty? ? format_plain_middle(str, budget) : format_failure_middle(str, failures, budget)
          end

          def format_failure_middle(str, failures, budget)
            head = [400, budget / 10].min
            tail = [600, budget / 10].min
            kept, detailed = pack_failure_blocks(failures, budget - head - tail)
            marker = failure_truncation_marker(failures.length, failures.length - detailed)
            "#{str[0, head]}#{marker}#{kept.join("\n")}\n\n#{str[-tail..]}"
          end

          def failure_truncation_marker(total, left)
            suffix = left.positive? ? ", #{left} with details omitted" : ''
            "\n\n... [middle truncated — progress lines left out; all #{total} failure blocks named#{suffix}] ...\n\n"
          end

          def pack_failure_blocks(failures, base_room)
            names = failures.map { |blk| blk.split("\n", 2).first.to_s }
            state = { room: [0, base_room - names.join("\n").length - failures.length].max, detailed: 0 }
            kept = failures.each_with_index.map { |blk, idx| pack_one_block(blk, names[idx], state) }
            [kept, state[:detailed]]
          end

          def pack_one_block(block, name, state)
            details = fit_block_details(block, state[:room])
            return name if details.empty?

            state[:detailed] += 1
            state[:room] -= details.length
            "#{name}\n#{details}"
          end

          def fit_block_details(block, room)
            sep = block.index("\n")
            body = sep ? block[(sep + 1)..].rstrip : ''
            return '' if body.empty? || room < 200

            Part2Bridge.call_part2(:Analysis, :FailureText, :bounded_failure_text, body, [1500, room].min) do
              Part2Fallbacks.bounded_failure_text(body, [1500, room].min)
            end
          end

          def format_plain_middle(str, budget)
            head_len = (budget * 0.4).floor
            tail_len = budget - head_len
            omitted = str.length - head_len - tail_len
            "#{str[0, head_len]}\n\n... [middle truncated — #{omitted} chars omitted; the head AND the tail " \
              "are shown, a failing command's error is usually near the end] ...\n\n" \
              "#{str[str.length - tail_len, tail_len]}"
          end
        end
      end

      # Extracts and retry-merges numbered Playwright failure blocks from log text.
      module FailureBlockExtractor
        FAILURE_BLOCK_HEADER = UtilitiesTruncation::FAILURE_BLOCK_HEADER

        module_function

        def extract(str)
          cleaned = UtilitiesRedaction.strip_control_chars(str.gsub(%r{\e\[[0-?]*[ -/]*[@-~]}, ''))
          merge_retry_blocks(extract_raw_blocks(cleaned.split("\n", -1)))
        end

        def extract_raw_blocks(lines)
          blocks = []
          current = nil
          lines.each { |line| current = step_block_line(blocks, current, line) }
          blocks << current.join("\n").rstrip if current
          blocks
        end

        def step_block_line(blocks, current, line)
          if FAILURE_BLOCK_HEADER.match?(line)
            blocks << current.join("\n").rstrip if current
            return [line]
          end
          return nil unless current
          return close_block(blocks, current) if /^\s*\d+ (?:passed|failed|flaky|skipped|did not run)\b/.match?(line)

          current << line
        end

        def close_block(blocks, current)
          blocks << current.join("\n").rstrip
          nil
        end

        def merge_retry_blocks(blocks)
          merged = []
          tests = {}
          blocks.each { |block| append_or_merge_retry(merged, tests, block) }
          merged
        end

        def append_or_merge_retry(merged, tests, block)
          nl = block.index("\n")
          identity = (nl ? block[0...nl] : block).sub(/^\s*\d+\)\s*/, '').sub(/[\s─]+\z/, '')
          prev = tests[identity]
          if prev && nl && /\A\s*Retry #\d+\b/.match?(block[(nl + 1)..])
            merged[prev] += block[nl..]
          else
            tests[identity] = merged.length
            merged << block
          end
        end
      end

      # Post-write parse check command builders and sibling-module notes.
      module ParseCheckHelpers
        TYPESCRIPT_CONFIG = %r{\A(?:ts|js)config(?:\.[^/\\]+)?\.json\z}
        SAME_MODULE_PROBE = [
          "try{const x=['.ts','.tsx','.js','.jsx'];",
          "const ext=(f)=>f.slice(f.lastIndexOf('.'));const stem=(f)=>f.slice(0,f.lastIndexOf('.'));",
          "const i=p.lastIndexOf('/');const b=p.slice(i+1);if(x.includes(ext(b))){",
          "const s=require('fs').readdirSync(i<0?'.':p.slice(0,i)||'/')",
          '.filter((f)=>f!==b&&x.includes(ext(f))&&stem(f)===stem(b)).sort();',
          "if(s.length)console.log('#{UtilitiesConstants::SAME_MODULE_MARK}'+JSON.stringify(s))}}catch(_error){}"
        ].join.freeze

        module_function

        def parse_same_module_others(stdout)
          mark = UtilitiesConstants::SAME_MODULE_MARK
          line = stdout.to_s.split("\n", -1).find { |txt| txt.start_with?(mark) }
          return nil unless line

          parsed = JSON.parse(line.delete_prefix(mark))
          parsed.is_a?(Array) && !parsed.empty? && parsed.all?(String) ? parsed : nil
        rescue JSON::ParserError
          nil
        end

        def format_same_module_note(path, others)
          name = path.split('/').last.to_s
          stem = name[0...(name.rindex('.') || name.length)]
          listed = others.map { |other| "`#{other}`" }.join(' and ')
          verb = others.length == 1 ? 'answers' : 'answer'
          return mixed_ext_note(listed, verb, stem) unless [name, *others].all? { |f| /\.tsx?\z/.match?(f) }

          ts_tsx_note(name, listed, verb, stem)
        end

        def mixed_ext_note(listed, verb, stem)
          "#{listed} in this folder also #{verb} the import `./#{stem}.js`, and the type-checker and " \
            'the bundler can load different ones of these files. Keep one and delete the others.'
        end

        def ts_tsx_note(name, listed, verb, stem)
          loaded = "#{stem}.ts"
          if name == loaded
            return "#{listed} in this folder also #{verb} the import `./#{stem}.js`. TypeScript and Vite load " \
                   "this file (`#{loaded}`), so #{listed} never runs, but it is still type-checked and " \
                   "shipped. If this file replaces it, delete #{listed}."
          end
          "`#{loaded}` in this folder also answers the import `./#{stem}.js`, and TypeScript and Vite " \
            "load `#{loaded}`, so the code in this file never runs. Put it in `#{loaded}`, or " \
            "delete `#{loaded}` if this file replaces it."
        end

        def json_parse_cmd(quoted)
          "node -e \"JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))\" #{quoted}"
        end

        def tsconfig_parse_cmd(quoted)
          'node -e "const p=process.argv[1];const src=require(\'fs\').readFileSync(p,\'utf8\');' \
            'const ts=require(\'typescript\');const r=ts.parseConfigFileTextToJson(p,src);' \
            'if(r.error){const d=r.error;const at=d.start||0;const before=src.slice(0,at);' \
            'const nl=String.fromCharCode(10);const lines=src.split(nl);' \
            'const line=before.split(nl).length;const col=at-before.lastIndexOf(nl);' \
            'const shown=(lines[line-1]||\'\').slice(0,240);' \
            'console.error(line+\':\'+col+\': \'+ts.flattenDiagnosticMessageText(d.messageText,\' \')' \
            "+nl+shown+nl+' '.repeat(Math.min(col-1,240))+'^');process.exit(1)}\" #{quoted}"
        end

        def esbuild_parse_cmd(quoted)
          'node -e "const p=process.argv[1];const src=require(\'fs\').readFileSync(p,\'utf8\');' \
            "#{SAME_MODULE_PROBE}" \
            'try{require(\'esbuild\').transformSync(src,{loader:p.endsWith(\'x\')?\'tsx\':\'ts\',' \
            'logLevel:\'silent\'})}catch(e){const m=(e.errors||[])[0];if(!m||!m.location)throw e;' \
            'const l=m.location;console.error(l.line+\':\'+(l.column+1)+\': \'+m.text+' \
            'String.fromCharCode(10)+l.lineText.slice(0,240)+String.fromCharCode(10)+' \
            "' '.repeat(Math.min(l.column,240))+'^');process.exit(1)}\" #{quoted}"
        end
      end

      # Post-write parse checks, same-module sibling detection, fuzzy replace, and fused-line detection.
      module UtilitiesParseAndEdit
        class << self
          def whitespace_tolerant_replace(content, old_string, new_string)
            file_lines = content.split("\n", -1)
            norm_old = old_string.split("\n", -1).map { |line| norm_line(line) }
            return nil if norm_old.empty? || norm_old.all?(&:empty?)

            start = find_unique_fuzzy_match(file_lines, norm_old)
            return nil unless start

            [*file_lines[0...start], new_string, *file_lines[(start + norm_old.length)..]].join("\n")
          end

          def same_module_note(path, stdout)
            others = ParseCheckHelpers.parse_same_module_others(stdout)
            others ? ParseCheckHelpers.format_same_module_note(path, others) : nil
          end

          def parse_check_command(path)
            return nil unless UtilitiesConstants::PARSE_CHECKABLE.match?(path)

            quoted = UtilitiesRedaction.shell_quote(path)
            return "node --check #{quoted}" if /\.(m?js|cjs)\z/.match?(path)

            base = path.split('/').last.to_s
            return ParseCheckHelpers.tsconfig_parse_cmd(quoted) if ParseCheckHelpers::TYPESCRIPT_CONFIG.match?(base)
            return ParseCheckHelpers.json_parse_cmd(quoted) if path.end_with?('.json')

            ParseCheckHelpers.esbuild_parse_cmd(quoted)
          end

          def parse_check_problem(result)
            return nil if Support.fetch_opt(result, :exit_code, :exitCode).to_i.zero?

            stderr = Support.lookup(result, :stderr).to_s
            text = (stderr.empty? ? Support.lookup(result, :stdout).to_s : stderr).strip
            return nil if text.empty? || (/Cannot find module|not found/i.match?(text) && !text.include?('SyntaxError'))

            text[0, 1200]
          end

          def fused_line(content, new_string)
            pos = -1
            while (pos = content.index(new_string, pos + 1))
              nxt = content[pos + new_string.length]
              next if nxt.nil? || nxt == "\n"

              return extract_fused_line(content, pos, pos + new_string.length)
            end
            nil
          end

          private

          def norm_line(line)
            line.gsub(/\s*([,;:{}()\[\]=<>.])\s*/, '\1').gsub(/\s+/, ' ').strip
          end

          def find_unique_fuzzy_match(file_lines, norm_old)
            matches = []
            (0..(file_lines.length - norm_old.length)).each do |idx|
              next unless norm_old.each_with_index.all? { |exp, off| norm_line(file_lines[idx + off]) == exp }

              matches << idx
              return nil if matches.length > 1
            end
            matches.length == 1 ? matches[0] : nil
          end

          def extract_fused_line(content, pos, ends_at)
            line_start = (content.rindex("\n", pos) || -1) + 1
            line_end = content.index("\n", ends_at)
            { line: content[0...line_start].split("\n", -1).length,
              text: line_end ? content[line_start...line_end] : content[line_start..] }
          end
        end
      end
    end
  end
end
