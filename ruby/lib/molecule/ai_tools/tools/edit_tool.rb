# frozen_string_literal: true

require_relative '../backends/local'
require_relative '../core/edit_excerpt'
require_relative '../core/part2_bridge'
require_relative '../core/utilities'
require_relative 'package_guards'

module Molecule
  module Core
    module AiTools
      module ToolsInternal
        # Diagnoses why an `edit_file` replacement did not match the file (import blocks,
        # distinctive-line divergence, whitespace-only mismatches, non-unique hits).
        module EditMatchDiagnostics
          IMPORT_BLOCK_RE = /\A(?:\s*import\b[^;]*?\bfrom\s+(['"])([^'"]+)\1;?)+\s*\z/

          class << self
            def diagnose_not_found(path, content, old_string)
              return literal_newline_hint(path) if old_string.include?('\\n')

              norm_old = normalize_ws(old_string)
              return ambiguous_ws_hint(path) if !norm_old.empty? && normalize_ws(content).include?(norm_old)

              file_lines = content.split("\n", -1)
              import_msg = import_block_message(path, old_string, file_lines)
              return import_msg if import_msg

              anchor_or_missing_message(path, old_string, file_lines)
            end

            def multi_match_message(path, content, old_string, count)
              lines = []
              at = content.index(old_string)
              while at && lines.length < 10
                lines << content[0...at].split("\n", -1).length
                at = content.index(old_string, at + 1)
              end
              more = count > lines.length ? ', …' : ''
              "old_string found #{count} times in #{path} (starting at lines #{lines.join(', ')}#{more}) — " \
                'must be unique. Include more surrounding context from the one you mean, or set replace_all: true ' \
                'on this replacement to change every occurrence.'
            end

            private

            def normalize_ws(str)
              str.gsub(/\s+/, ' ').strip
            end

            def literal_newline_hint(path)
              "old_string not found in #{path} (hint: old_string contains literal \"\\n\" — " \
                'use actual newlines in JSON strings, not escaped \\n)'
            end

            def ambiguous_ws_hint(path)
              "old_string not found in #{path} — a match exists but whitespace/indentation differs and is not " \
                'unique enough to apply automatically. Re-read the file and copy the exact text (tabs vs spaces, ' \
                'trailing spaces, blank lines must match), or include more surrounding context.'
            end

            def import_block_message(path, old_string, file_lines)
              imported = IMPORT_BLOCK_RE.match(old_string)&.[](2)
              return nil unless imported

              at = file_lines.index { |l| l.include?("'#{imported}'") || l.include?("\"#{imported}\"") }
              return nil unless at

              start = at
              start -= 1 while start.positive? && !/\A\s*import\b/.match?(file_lines[start])
              block = format_numbered(file_lines, start, at + 1)
              "old_string not found in #{path}: it is an import block, and the linter's import sort decides its " \
                "order, so do not rebuild it. The file's import from '#{imported}' reads:\n#{block}\n" \
                'Edit one line of it, or add your import as a new line and let the linter sort it.'
            end
          end

          # Find a unique nearby anchor and explain where the replacement diverged.
          module AnchorDiagnostics
            private

            def anchor_or_missing_message(path, old_string, file_lines)
              distinctive = distinctive_lines_of(old_string)
              old_lines = old_string.split("\n", -1)
              best, first_unique = find_best_anchor(distinctive, old_lines, file_lines)
              return show_divergence(path, file_lines, old_lines, best) if best
              return show_snippet(path, file_lines, first_unique) unless first_unique.nil?

              fallback_or_absent_message(path, old_string, distinctive, file_lines)
            end

            def distinctive_lines_of(old_string)
              old_string.split("\n", -1).map(&:strip).select { |l| l.length >= 8 }.uniq.sort_by { |l| -l.length }
            end

            def find_best_anchor(distinctive, old_lines, file_lines)
              best = nil
              first_unique = nil
              distinctive.each do |anchor|
                hit = unique_anchor_line(file_lines, anchor)
                next unless hit

                first_unique ||= hit
                cand = align_anchor(hit, anchor, old_lines, file_lines)
                best = [best, cand].compact.max_by { |candidate| candidate[:k] }
              end
              [best, first_unique]
            end

            def unique_anchor_line(file_lines, anchor)
              hits = file_lines.each_index.select { |idx| file_lines[idx].include?(anchor) }
              hits.first if hits.length == 1
            end

            def align_anchor(hit_idx, anchor, old_lines, file_lines)
              anchor_offset = old_lines.index { |l| l.strip == anchor }
              return nil unless anchor_offset

              base = hit_idx - anchor_offset
              return nil if base.negative?

              matched = 0
              matched += 1 while matched < old_lines.length && file_lines[base + matched] == old_lines[matched]
              matched.positive? && matched < old_lines.length ? { base:, k: matched } : nil
            end

            def show_divergence(path, file_lines, old_lines, best)
              base = best[:base]
              idx = best[:k]
              expected = old_lines[idx]
              actual = file_lines[base + idx] || '(end of file)'
              difference = line_difference(expected, actual, idx, base)
              file_line = base + idx
              snippet = format_numbered(file_lines, [0, file_line - 2].max, file_line + 6)
              "old_string not found in #{path} — it matches the file through line #{base + idx}, " \
                "then diverges at your line #{idx + 1} of #{old_lines.length}#{difference}" \
                "The file's ACTUAL content near your target (copy the exact text from here):\n#{snippet}"
            end

            def line_difference(expected, actual, idx, base)
              ws_only = expected.gsub(/\s/, '') == actual.gsub(/\s/, '')
              hint = divergence_hint(expected, actual, ws_only)
              "#{hint}.\nYour old_string line #{idx + 1}: #{ws_only ? visible_ws(expected) : expected}\n" \
                "The file's line #{base + idx + 1}: #{ws_only ? visible_ws(actual) : actual}\n"
            end

            def divergence_hint(expected, actual, ws_only)
              return ' (whitespace only — · is a space, ⇥ a tab)' if ws_only

              col = 0
              col += 1 while col < expected.length && col < actual.length && expected[col] == actual[col]
              col.positive? ? " (first character difference at column #{col + 1})" : ''
            end

            def visible_ws(line)
              line.gsub(' ', '·').gsub("\t", '⇥')
            end

            def show_snippet(path, file_lines, idx)
              snippet = format_numbered(file_lines, [0, idx - 3].max, idx + 8)
              "old_string not found in #{path}. The file's ACTUAL content near your target " \
                "(copy the exact text from here):\n#{snippet}"
            end

            def fallback_or_absent_message(path, old_string, distinctive, file_lines)
              first_line = old_string.split("\n", -1).find { |l| !l.strip.empty? }&.strip
              if first_line
                idx = file_lines.index { |l| l.include?(first_line) }
                return show_snippet(path, file_lines, idx) if idx
              end
              absent_or_generic_message(path, distinctive, file_lines)
            end

            def absent_or_generic_message(path, distinctive, file_lines)
              present = distinctive.any? { |anchor| file_lines.any? { |l| l.include?(anchor) } }
              if present
                "old_string not found in #{path}. Parts of it ARE in the file but no single line is distinctive " \
                  'enough to locate the target. read_file the region you mean and copy old_string verbatim from ' \
                  'what it returns — including indentation — or include more surrounding context to make it unique.'
              else
                "old_string not found in #{path} — and NONE of its lines appear anywhere in that file, so this is " \
                  'not a whitespace problem. Either the edit was already applied, or this is the wrong file. ' \
                  'read_file it and look before trying again; do not retry the same old_string.'
              end
            end

            def format_numbered(file_lines, start_idx, end_idx)
              slice = file_lines[start_idx...end_idx] || []
              slice.each_with_index.map { |line, i| "#{start_idx + i + 1}: #{line}" }.join("\n")
            end
          end

          extend AnchorDiagnostics
        end

        # Formats post-edit notes (`skippedNote`, `alreadyNote`, `fusedNote`, `newlineNote`).
        module EditPostWriteNotes
          class << self
            def boundary_only(old_text, new_text)
              old_body = old_text.sub(/\r?\n\z/, '')
              return :removed if !new_text.empty? && old_body != old_text && new_text == old_body
              return :added if !old_text.end_with?("\n") && new_text == "#{old_text}\n"

              nil
            end

            def skipped_note(skipped)
              return nil if skipped.empty?

              skipped.map { |entry| format_skipped_line(entry[:position], entry[:shape]) }.join("\n")
            end

            def already_note(already_applied)
              return nil unless already_applied.positive?

              verb = already_applied == 1 ? 'was' : 'were'
              pron = already_applied == 1 ? 'it' : 'them'
              "#{already_applied} of these edits #{verb} already in the file " \
                "(its new_string is there and its old_string is not) — nothing to do for #{pron}."
            end

            def unchanged_note(replacements, already_note_str)
              return already_note_str if already_note_str

              identical = replacements.count do |rep|
                old_s = Support.lookup(rep, :old_string)
                old_s.is_a?(String) && old_s == Support.lookup(rep, :new_string)
              end
              return 'Nothing changed: the file is exactly as it was.' unless identical.positive?

              subj = identical == 1 ? 'the replacement’s new_string is' : "#{identical} replacements’ new_string are"
              "Nothing changed: #{subj} identical to old_string, so the file is exactly as it was. " \
                'Write the text you want in new_string.'
            end

            def dropped_and_syntax_fields(path, replacements, skipped, final_content, syntax)
              dropped = collect_dropped_newlines(replacements, skipped)
              located = dropped.filter_map { |rep| Utilities.fused_line(final_content, rep[:new_string]) }
              fused_note = build_fused_note(path, dropped, located, syntax[:syntaxError])
              return build_fused_fields(fused_note, syntax) if fused_note

              build_non_fused_fields(dropped, located, syntax)
            end

            private

            def format_skipped_line(position, shape)
              "replacement #{position} was skipped, nothing was changed for it: " \
                "its new_string is its old_string #{skipped_newline_detail(shape)}"
            end

            def skipped_newline_detail(shape)
              if shape == :removed
                return 'minus the trailing newline, so the only thing it changes is the line break between that text ' \
                       'and the line after it — applying it would run the two lines together. To join two lines on ' \
                       'purpose, include the next line in old_string.'
              end

              'plus a trailing newline, so the only thing it changes is the line break after that text — ' \
                'applying it would move the rest of that line down. To split a line on purpose, include the text ' \
                'that follows it in old_string.'
            end

            def collect_dropped_newlines(replacements, skipped)
              refused = skipped.to_set { |entry| entry[:position] }
              replacements.each_with_index.filter_map do |rep, idx|
                pos = idx + 1
                next if refused.include?(pos)

                old_s = Support.lookup(rep, :old_string)
                new_s = Support.lookup(rep, :new_string)
                next unless removed_newline?(old_s, new_s)

                { position: pos, new_string: new_s }
              end
            end

            def removed_newline?(old_text, new_text)
              old_text.is_a?(String) && old_text.end_with?("\n") &&
                new_text.is_a?(String) && !new_text.empty? && !new_text.end_with?("\n")
            end

            def build_fused_note(path, dropped, located, syntax_error)
              return nil unless syntax_error && !located.empty?

              fused = located.first(3)
              omitted = located.length - fused.length
              shown = fused.map { |line| format_joined_line(line) }.join("\n")
              extra = "\n  (#{omitted} more joined line(s) — read_file #{path})" if omitted.positive?
              'A replacement removed a line break. Check whether the join was intended; the parser diagnostic ' \
                "below may have another cause.\nJoined by #{replacement_positions(dropped)}:\n" \
                "#{shown}#{extra}\n#{syntax_error}"
            end

            def replacement_positions(dropped)
              positions = dropped.map { |item| item[:position] }.join(', ')
              "#{dropped.one? ? 'replacement' : 'replacements'} #{positions}"
            end

            def format_joined_line(line)
              content = line[:text]
              "  #{line[:line]}: #{content.length > 200 ? "#{content[0, 200]}…" : content}"
            end

            def build_fused_fields(fused_note, syntax)
              out = { syntaxError: fused_note }
              out[:sameModuleNote] = syntax[:sameModuleNote] if syntax[:sameModuleNote]
              out
            end

            def build_non_fused_fields(dropped, located, syntax)
              out = syntax.dup
              if !dropped.empty? && !located.empty?
                lead = dropped.length == 1 ? 'A replacement' : "#{dropped.length} replacements"
                out[:newlineNote] = "#{lead} removed the line break after the replaced text (old_string ended with " \
                                    'a newline, new_string does not), so the next line now continues on the same ' \
                                    'line. Check the excerpt; add the newline back if that was not intended.'
              end
              out
            end
          end
        end

        # Executes `edit_file` atomically with batch diagnostics, boundary guards, and excerpts.
        class EditFileRunner
          def initialize(ctx, input)
            @ctx = ctx
            @input = input
            @already_applied = 0
            @skipped = []
            @failures = []
            @spans = []
          end

          def execute
            err = pre_resolve_error
            return { error: err } if err

            @path = @ctx.resolve_write(Support.lookup(@input, :path))
            @replacements = extract_replacements
            return missing_replacements_error if @replacements.nil? || @replacements.empty?

            run_edit
          end

          private

          def pre_resolve_error
            UtilitiesPaths.empty_call_error(@input, 'edit_file') ||
              UtilitiesPaths.path_arg_error(Support.lookup(@input, :path), 'edit_file') ||
              mixed_format_error
          end

          def mixed_format_error
            reps = Support.lookup(@input, :replacements)
            has_batch = reps.is_a?(Array) && !reps.empty?
            has_top = Support.present_key?(@input, :old_string) || Support.present_key?(@input, :new_string)
            return nil unless has_batch && has_top

            raw_old = Support.lookup(@input, :old_string)
            head = raw_old.is_a?(String) ? raw_old.split("\n", -1).first.to_s.strip[0, 80] : ''
            lead = head.empty? ? '' : " (the top-level edit starts \"#{head}\")"
            "Nothing changed: edit_file received both edit formats#{lead}. Put EVERY edit, including the top-level " \
              'old_string/new_string pair, in replacements, in the intended order — or send only the top-level ' \
              'pair with no replacements array. Never mix the two.'
          end

          def extract_replacements
            reps = Support.lookup(@input, :replacements)
            return reps if reps.is_a?(Array) && !reps.empty?

            old_s = Support.lookup(@input, :old_string)
            new_s = Support.lookup(@input, :new_string)
            return nil unless old_s.is_a?(String) && new_s.is_a?(String)

            [{ old_string: old_s, new_string: new_s, replace_all: Support.lookup(@input, :replace_all) }]
          end

          def missing_replacements_error
            { error: 'No replacements provided. Use { replacements: [{ old_string, new_string }] } or ' \
                     '{ old_string, new_string }.' }
          end

          def run_edit
            before = @ctx.read_before_write(@path)
            return { error: before[:error] } if before[:error]

            loaded = load_content(before)
            return loaded if loaded.is_a?(Hash)

            @old_content = loaded
            @content = loaded
            apply_all_replacements
            finalize_edit
          rescue StandardError => e
            { error: "Failed to edit #{@path}: #{e.message}" }
          end

          def load_content(before)
            raw = if before.key?(:content) && !before[:content].nil?
                    before[:content]
                  else
                    Backends::BackendAdapter.read_file(
                      @ctx.backend, @path
                    )
                  end
            return raw if raw.is_a?(String) && !raw.empty?

            verdict = @ctx.classify_empty_read(@path, 'edit_file')
            verdict.key?(:error) ? verdict : verdict[:content]
          end

          # Applies the validated batch in memory before any write occurs.
          module ReplacementMatching
            private

            def apply_all_replacements
              @replacements.each_with_index { |rep, idx| apply_one_replacement(rep, idx + 1) }
            end

            def apply_one_replacement(rep, position)
              old_s = Support.lookup(rep, :old_string)
              new_s = Support.lookup(rep, :new_string)
              return record_invalid_rep(position, old_s, new_s) unless valid_rep?(old_s, new_s)
              return if blocked_by_redaction_mask?(position, old_s, new_s)

              count = @content.split(old_s, -1).length - 1
              return handle_zero_matches(position, old_s, new_s) if count.zero?

              apply_matched_replacement(rep, position, old_s, new_s, count)
            end

            def valid_rep?(old_s, new_s)
              old_s.is_a?(String) && !old_s.empty? && new_s.is_a?(String)
            end

            def record_invalid_rep(position, old_s, new_s)
              old_desc = old_s == '' ? 'empty' : js_type(old_s)
              @failures << {
                index: position, start: old_s.is_a?(String) ? start_of(old_s) : '',
                message: 'each replacement needs a non-empty string old_string and a string new_string ' \
                         "(got old_string: #{old_desc}, new_string: #{js_type(new_s)}). " \
                         'To delete text, pass new_string: "".'
              }
            end

            def js_type(val)
              return 'undefined' if val.nil?
              return 'string' if val.is_a?(String)
              return 'number' if val.is_a?(Numeric)
              return 'boolean' if [true, false].include?(val)

              'object'
            end

            def blocked_by_redaction_mask?(position, old_s, new_s)
              return false unless @ctx.redact_secrets? && Support.lookup(@input,
                                                                         :intentional_redaction_placeholder) != true

              mask = UtilitiesRedaction.added_redaction_mask(new_s, old_s)
              return false if mask.nil?

              @failures << { index: position, start: start_of(old_s),
                             message: @ctx.redaction_mask_error(@path, mask) }
              true
            end

            def handle_zero_matches(position, old_s, new_s)
              if already_in_file?(old_s, new_s)
                @already_applied += 1
                return
              end
              return if apply_fuzzy_match?(old_s, new_s)

              @failures << { index: position, start: start_of(old_s),
                             message: EditMatchDiagnostics.diagnose_not_found(@path, @content, old_s) }
            end

            def already_in_file?(old_s, new_s)
              new_s != old_s && new_s.strip.length >= 20 && (@content.split(new_s, -1).length - 1) == 1
            end

            def apply_fuzzy_match?(old_s, new_s)
              return false if old_s.include?('\\n')

              fuzzy = Utilities.whitespace_tolerant_replace(@content, old_s, new_s)
              return false if fuzzy.nil?

              @spans = EditExcerpt.add_change_span(@spans, @content, fuzzy)
              @content = fuzzy
              true
            end

            def apply_matched_replacement(rep, position, old_s, new_s, count)
              replace_all = Support.fetch_bool_opt(rep, :replace_all, :replaceAll, false) == true
              return apply_replace_all(old_s, new_s) if count > 1 && replace_all
              return record_multi_match(position, old_s, count) if count > 1

              apply_unique_replacement(position, old_s, new_s)
            end

            def apply_replace_all(old_s, new_s)
              replaced = @content.split(old_s, -1).join(new_s)
              @spans = EditExcerpt.add_change_span(@spans, @content, replaced)
              @content = replaced
            end

            def record_multi_match(position, old_s, count)
              @failures << { index: position, start: start_of(old_s),
                             message: EditMatchDiagnostics.multi_match_message(@path, @content, old_s, count) }
            end

            def apply_unique_replacement(position, old_s, new_s)
              at = @content.index(old_s)
              boundary = EditPostWriteNotes.boundary_only(old_s, new_s)
              after = @content[at + old_s.length]
              if !boundary.nil? && !after.nil? && after != "\n"
                @skipped << { position:, shape: boundary }
                return
              end
              spliced = "#{@content[0...at]}#{new_s}#{@content[(at + old_s.length)..]}"
              @spans = EditExcerpt.add_change_span(@spans, @content, spliced)
              @content = spliced
            end
          end

          include ReplacementMatching

          # Commits the batch and describes the final file and its syntax check.
          module ReplacementResults
            private

            def finalize_edit
              unless @failures.empty?
                return { error: PackageGuards.batch_failure_error(@path, @replacements.length, @failures) }
              end

              skipped_note = EditPostWriteNotes.skipped_note(@skipped)
              already_note = EditPostWriteNotes.already_note(@already_applied)
              return unchanged_response(skipped_note, already_note) if @content == @old_content

              write_and_respond(skipped_note, already_note)
            end

            def unchanged_response(skipped_note, already_note)
              note = EditPostWriteNotes.unchanged_note(@replacements, already_note)
              res = { path: @path, ok: true, replacementsApplied: 0,
                      alreadyApplied: @already_applied, note: skipped_note || note }
              res[:skippedNote] = skipped_note if skipped_note
              res
            end

            def write_and_respond(skipped_note, already_note)
              @ctx.on_file_diff&.call({ path: @path, oldContent: @old_content, newContent: @content })
              checked = @ctx.write_and_check(@path, @content)
              @ctx.call_after_write(@path)
              @ctx.on_file_change&.call({ type: 'modified', path: @path })
              final = reread_if_formatted
              build_applied_response(final, checked, skipped_note, already_note)
            end

            def reread_if_formatted
              return @content unless @ctx.on_after_write

              reread = safe_reread
              return @content unless reread.is_a?(String) && !reread.empty? && reread != @content

              whole = EditExcerpt.changed_span(@old_content, reread)
              @spans = whole ? [whole] : []
              reread
            end

            def safe_reread
              Backends::BackendAdapter.read_file(@ctx.backend, @path)
            rescue StandardError
              nil
            end

            def build_applied_response(final, checked, skipped_note, already_note)
              syntax = @ctx.syntax_error_after_write(@path, checked)
              notes = EditPostWriteNotes.dropped_and_syntax_fields(@path, @replacements, @skipped, final, syntax)
              res = { path: @path, ok: true,
                      replacementsApplied: @replacements.length - @already_applied - @skipped.length,
                      **notes, totalLines: EditExcerpt.count_lines(final) }
              attach_optional_fields(res, final, skipped_note, already_note)
            end

            def attach_optional_fields(res, final, skipped_note, already_note)
              res[:skippedNote] = skipped_note if skipped_note
              if @already_applied.positive?
                res[:alreadyApplied] = @already_applied
                res[:note] = already_note
              end
              excerpt = EditExcerpt.render_edit_excerpt(final, @spans)
              res[:excerpt] = @ctx.sanitize_file_content(excerpt, @path) unless excerpt.empty?
              res
            end

            def start_of(text)
              text.split("\n", -1).first.to_s.strip[0, 80]
            end
          end

          include ReplacementResults
        end

        # Entrypoint for `edit_file`.
        module EditTool
          class << self
            def edit_file(ctx, input)
              EditFileRunner.new(ctx, input).execute
            end
          end
        end
      end
    end
  end
end
