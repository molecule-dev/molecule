# frozen_string_literal: true

require_relative 'constants'
require_relative 'lexer'

module Molecule
  module Core
    module AiTools
      module Analysis
        module CommandPosition
          # Wrapper option parsing (duration, loops, node script, package runners, shells).
          module Wrappers
            DURATION_PARTS_RE = /\A(\d+(?:\.\d+)?)([smhd]?)\z/
            SHELL_C_FLAG_RE = /\A-[A-Za-z]*c[A-Za-z]*\z/

            module_function

            def duration_seconds(word)
              return nil unless word.is_a?(String) && Constants::DURATION.match?(word)

              match = DURATION_PARTS_RE.match(word)
              return nil unless match

              unit = match[2].empty? ? 's' : match[2]
              seconds = match[1].to_f * Constants::DURATION_UNITS.fetch(unit, 1)
              return nil unless seconds.finite?

              seconds == seconds.to_i ? seconds.to_i : seconds
            end

            def loops_opened(words)
              opened = 0
              words.each do |word|
                if Constants::LOOP_OPENERS.include?(word)
                  opened += 1
                  break if %w[for select].include?(word)
                elsif word != '!' && !Constants::COMPOUND_OPENERS.include?(word)
                  break
                end
              end
              opened
            end

            def node_script_runner(word)
              Constants::PLAYWRIGHT_CLI.match?(WordLexer.unquoted(word)) ? 'playwright' : nil
            end

            def node_script_index(words, from)
              pos = from
              Constants::MAX_WRAPPERS.times do
                break if pos >= words.length

                word = words[pos].to_s
                return pos unless word.start_with?('-')

                flag = WordLexer.unquoted(word)
                return pos + 1 < words.length ? pos + 1 : nil if flag == '--'

                pos += flag.include?('=') || !Constants::NODE_VALUE_FLAGS.include?(flag) ? 1 : 2
              end
              nil
            end

            def flag_words(words, from, wrapper)
              with_value = Constants::WRAPPER_VALUE_FLAGS.fetch(wrapper, [])
              count = 0
              while from + count < words.length && words[from + count].to_s.start_with?('-')
                flag = words[from + count].to_s
                count += !flag.include?('=') && with_value.include?(flag) ? 2 : 1
              end
              count
            end

            def package_runner_options(words, from, key)
              with_value = Constants::PACKAGE_RUNNER_VALUE_FLAGS.fetch(key, [])
              call_flags = Constants::PACKAGE_RUNNER_CALL_FLAGS.fetch(key, [])
              count = 0
              while from + count < words.length
                step = step_runner_option(words, from + count, with_value, call_flags)
                return { count: count + step[:delta], nested: step[:nested] } if step[:done]

                count += step[:delta]
              end
              { count: count, nested: nil }
            end

            def step_runner_option(words, idx, with_value, call_flags)
              word = words[idx].to_s
              return { done: true, delta: 0, nested: nil } unless word.start_with?('-')
              return { done: true, delta: 1, nested: nil } if word == '--'
              return { done: false, delta: 1 } if word.include?('=')

              flag = WordLexer.unquoted(word)
              if call_flags.include?(flag)
                val = words[idx + 1]
                return { done: true, delta: 2, nested: val.nil? ? nil : WordLexer.unquoted(val) }
              end
              { done: false, delta: with_value.include?(flag) ? 2 : 1 }
            end

            def nested_command(words, from)
              (from...words.length).each do |idx|
                word = words[idx].to_s
                return nil unless word.start_with?('-')
                next unless SHELL_C_FLAG_RE.match?(word) || word == '--command'

                next_word = words[idx + 1]
                return next_word.nil? ? nil : WordLexer.unquoted(next_word)
              end
              nil
            end
          end

          # Walks wrapper prefixes to locate command position, environment bindings, and timeouts.
          module CommandStartWalker
            module_function

            def command_start(words)
              state = { at: 0, nested: nil, timeout_seconds: nil, program: nil,
                        bound: [], env_insert: nil, env_reset: false }
              Constants::MAX_WRAPPERS.times do
                break if state[:at] >= words.length
                return state if step_wrapper(words, state) == :stop
              end
              state
            end

            def step_wrapper(words, state)
              word = words[state[:at]].to_s
              return consume_env_assignment(word, state) if Constants::ENV_ASSIGNMENT.match?(word)

              name = WordLexer.program_name(word)
              return consume_compound_opener(state) if compound_keyword?(word, name, state)

              WrapperDispatch.dispatch(words, name, state)
            end

            def consume_env_assignment(word, state)
              state[:bound] << word
              state[:at] += 1
              state[:env_insert] = state[:at] unless state[:env_insert].nil?
              :continue
            end

            def compound_keyword?(word, name, state)
              name == '!' || (word == name && Constants::COMPOUND_OPENERS.include?(name) && state[:bound].empty?)
            end

            def consume_compound_opener(state)
              state[:at] += 1
              state[:env_insert] = state[:at]
              :continue
            end
          end

          # Dispatches shell, package-runner, node, env, and timeout wrapper tokens.
          module WrapperDispatch
            module_function

            def dispatch(words, name, state)
              return consume_shell(words, name, state) if Constants::SHELLS.include?(name)
              return consume_package_runner(words, name, state) if Constants::PACKAGE_RUNNERS.include?(name)
              return consume_package_head(words, name, state) if package_head_subcommand?(words, name, state)
              return consume_yarn_playwright(state) if yarn_playwright?(words, name, state)
              return consume_node(words, state) if Constants::NODE.include?(name)

              consume_launcher(words, name, state)
            end

            def consume_shell(words, name, state)
              nested = Wrappers.nested_command(words, state[:at] + 1)
              return stop_nested(state, nested) if nested

              state[:at] += 1 + Wrappers.flag_words(words, state[:at] + 1, name)
              :continue
            end

            def consume_package_runner(words, name, state)
              runner = Wrappers.package_runner_options(words, state[:at] + 1, name)
              return stop_nested(state, runner[:nested]) if runner[:nested]

              state[:at] += 1 + runner[:count]
              :continue
            end

            def package_head_subcommand?(words, name, state)
              Constants::PACKAGE_RUNNER_HEADS.include?(name) &&
                Constants::PACKAGE_RUNNER_SUBCOMMANDS.include?(WordLexer.unquoted(words[state[:at] + 1].to_s))
            end

            def consume_package_head(words, name, state)
              subcommand = WordLexer.unquoted(words[state[:at] + 1].to_s)
              runner = Wrappers.package_runner_options(words, state[:at] + 2, "#{name} #{subcommand}")
              return stop_nested(state, runner[:nested]) if runner[:nested]

              state[:at] += 2 + runner[:count]
              :continue
            end

            def stop_nested(state, nested)
              state[:nested] = nested
              :stop
            end

            def yarn_playwright?(words, name, state)
              name == 'yarn' && WordLexer.unquoted(words[state[:at] + 1].to_s) == 'playwright'
            end

            def consume_yarn_playwright(state)
              state[:at] += 1
              :continue
            end

            def consume_node(words, state)
              script = Wrappers.node_script_index(words, state[:at] + 1)
              runner = script.nil? ? nil : Wrappers.node_script_runner(words[script].to_s)
              if runner
                state[:at] = script
                state[:program] = runner
              end
              :stop
            end

            def consume_launcher(words, name, state)
              return :stop unless Constants::LAUNCHERS.include?(name)

              from = state[:at]
              state[:at] += 1 + Wrappers.flag_words(words, from + 1, name)
              apply_env_wrapper(words, name, from, state)
              apply_timeout_wrapper(words, name, state)
              :continue
            end

            def apply_env_wrapper(words, name, from, state)
              if name == 'env'
                state[:env_insert] = state[:at]
                flags = words[(from + 1)...state[:at]].to_a
                state[:env_reset] = true if flags.intersect?(%w[-i --ignore-environment])
              end
              state[:bound].clear if state[:env_reset]
            end

            def apply_timeout_wrapper(words, name, state)
              return unless name == 'timeout' && Constants::DURATION.match?(words[state[:at]].to_s)

              state[:timeout_seconds] = Wrappers.duration_seconds(words[state[:at]].to_s)
              state[:at] += 1
            end
          end
        end
      end
    end
  end
end
