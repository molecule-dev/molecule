package dev.molecule;

import com.ibm.icu.lang.UCharacter;
import com.ibm.icu.text.Normalizer2;
import com.ibm.icu.text.UnicodeSet;
import dev.molecule.TextProvenance.*;
import java.util.*;

public final class OverlapAttribution implements Attributor {
  public static final int SHINGLE = 3;
  private static final UnicodeSet WORD = new UnicodeSet("[[:L:][:N:]]").freeze();

  public static List<String> words(String text) {
    String plain =
        Normalizer2.getNFKCInstance()
            .normalize(text)
            .replaceAll("!?\\[([^\\]]*)\\]\\([^)]*\\)", "$1")
            .replaceAll("https?://[^\\s\\p{Z}\\uFEFF]+", " ");
    var parts = new ArrayList<String>();
    var lower = UCharacter.toLowerCase(Locale.ROOT, plain);
    int start = -1;
    for (int i = 0; i < lower.length(); ) {
      int cp = lower.codePointAt(i);
      if (WORD.contains(cp)) {
        if (start < 0) start = i;
      } else if (start >= 0) {
        parts.add(lower.substring(start, i));
        start = -1;
      }
      i += Character.charCount(cp);
    }
    if (start >= 0) parts.add(lower.substring(start));
    return parts;
  }

  public static List<String> shingles(List<String> words) {
    return shingles(words, SHINGLE);
  }

  public static List<String> shingles(List<String> words, int size) {
    if (size < 0) throw new IllegalArgumentException("Expected a nonnegative shingle size");
    var result = new ArrayList<String>();
    for (int i = 0; i <= words.size() - size; i++)
      result.add(String.join(" ", words.subList(i, i + size)));
    return result;
  }

  private record Excerpt(String phrase, Source source) {}

  private static final class Index {
    final Map<String, Set<Source>> ai = new HashMap<>();
    final Set<String> user = new HashSet<>();
    final List<Excerpt> excerpts = new ArrayList<>();

    void add(String text, Source source) {
      var tokens = words(text);
      if (tokens.isEmpty()) return;
      excerpts.add(new Excerpt(" " + String.join(" ", tokens) + " ", source));
      for (String part : shingles(tokens)) {
        if (source == null) user.add(part);
        else ai.computeIfAbsent(part, k -> new HashSet<>()).add(source);
      }
    }

    Index(List<AgentTranscript.Session> sessions) {
      for (int s = 0; s < sessions.size(); s++) {
        var turns = sessions.get(s).turns();
        for (int t = 0; t < turns.size(); t++) {
          var turn = turns.get(t);
          var source = turn.role() == AgentTranscript.Role.assistant ? new Source(s, t) : null;
          add(turn.text(), source);
          if (source != null && turn.files() != null)
            for (var file : turn.files()) add(file.text(), source);
        }
      }
    }
  }

  private Paragraph predict(int index, Input input, Index data) {
    var tokens = words(input.paragraphs().get(index));
    int n = tokens.size();
    var votes = new HashMap<Source, Integer>();
    var ai = new BitSet(n);
    var user = new BitSet(n);
    if (n > 0 && n < SHINGLE) {
      String phrase = " " + String.join(" ", tokens) + " ";
      for (var e : data.excerpts)
        if (e.phrase.contains(phrase)) {
          if (e.source == null) {
            votes.clear();
            break;
          }
          votes.merge(e.source, 1, Integer::sum);
        }
      if (!votes.isEmpty()) ai.set(0, n);
    } else {
      var keys = shingles(tokens);
      for (int i = 0; i < keys.size(); i++) {
        var key = keys.get(i);
        var sources = data.ai.get(key);
        if (sources != null) {
          ai.set(i, i + SHINGLE);
          for (var s : sources) votes.merge(s, 1, Integer::sum);
        }
        if (data.user.contains(key)) user.set(i, i + SHINGLE);
      }
      ai.andNot(user);
    }
    int matched = ai.cardinality();
    double threshold =
        input.options() == null || input.options().minAiShare() == null
            ? .5
            : input.options().minAiShare();
    if (votes.isEmpty() || matched / (double) n < threshold)
      return new Paragraph(index, Origin.human, n, matched, null, null, null);
    var best =
        Collections.max(
            votes.keySet(),
            Comparator.<Source>comparingInt(votes::get)
                .thenComparingInt(Source::session)
                .thenComparingInt(Source::turn));
    var session = input.sessions().get(best.session());
    var turn = session.turns().get(best.turn());
    String prompt = null;
    for (int j = best.turn() - 1; j >= 0; j--) {
      var prior = session.turns().get(j);
      if (prior.role() == AgentTranscript.Role.user) {
        prompt = prior.text();
        break;
      }
    }
    return new Paragraph(
        index,
        Origin.ai,
        n,
        matched,
        prompt,
        turn.model() == null ? session.model() : turn.model(),
        best);
  }

  @Override
  public Attribution attribute(Input input) {
    var data = new Index(input.sessions());
    var prompts = new LinkedHashSet<String>();
    var result = new ArrayList<Paragraph>();
    int total = 0, ai = 0;
    for (int i = 0; i < input.paragraphs().size(); i++) {
      var paragraph = predict(i, input, data);
      result.add(paragraph);
      total += paragraph.words();
      if (paragraph.origin() == Origin.ai) ai += paragraph.words();
      if (paragraph.prompt() != null && !paragraph.prompt().isEmpty())
        prompts.add(paragraph.prompt());
    }
    return new Attribution(
        result, total, ai, total == 0 ? 0 : ai / (double) total, List.copyOf(prompts));
  }
}
