package dev.molecule;

import java.time.Instant;
import java.time.temporal.ChronoUnit;

/** SM-2 schedules use elapsed 24-hour days independent of local calendar changes. */
public final class SpacedRepetition {
  private SpacedRepetition() {}

  public static final double DEFAULT_EASE_FACTOR = 2.5;
  public static final double MIN_EASE_FACTOR = 1.3;

  public record State(
      double easeFactor, long intervalDays, int repetitions, int lapses, Instant nextReview) {}

  public static State initialSm2State() {
    return initialSm2State(Instant.now());
  }

  public static State initialSm2State(Instant now) {
    return new State(DEFAULT_EASE_FACTOR, 0, 0, 0, now.truncatedTo(ChronoUnit.MILLIS));
  }

  public static State reviewSm2(State state, int grade) {
    return reviewSm2(state, grade, Instant.now());
  }

  public static State reviewSm2(State state, int grade, Instant now) {
    if (grade < 0 || grade > 5) throw new IllegalArgumentException("Expected a grade from 0 to 5");
    int gap = 5 - grade;
    double ease = Math.max(MIN_EASE_FACTOR, state.easeFactor() + (0.1 - gap * (0.08 + gap * 0.02)));
    int repetitions = grade < 3 ? 0 : state.repetitions() + 1;
    long days =
        switch (repetitions) {
          case 0, 1 -> 1;
          case 2 -> 6;
          default -> Math.round(state.intervalDays() * ease);
        };
    return new State(
        ease,
        days,
        repetitions,
        state.lapses() + (grade < 3 ? 1 : 0),
        now.truncatedTo(ChronoUnit.MILLIS).plus(days, ChronoUnit.DAYS));
  }
}
