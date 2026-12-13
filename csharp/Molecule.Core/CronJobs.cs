using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Molecule.Core.Delegates;

namespace Molecule.Core;

public sealed class CronJobs(string? timezone = null, TimeProvider? time = null, ILogSink? log = null) : ICronProvider, IDisposable
{
  readonly TimeProvider clock = time ?? TimeProvider.System;
  readonly Lock gate = new();
  readonly Dictionary<string, Job> jobs = [];
  readonly List<string> order = [];

  sealed class Job(string name, string cron, Func<Task> handler, JsonObject options, NodeCronSchedule schedule, TimeZoneInfo zone)
  {
    public string Name = name, Id = Guid.NewGuid().ToString(), Status = "active", Cron = cron;
    public Func<Task> Handler = handler;
    public int Runs, Running;
    public bool Limit => options["maxRuns"] is { } max && Runs >= max.GetValue<int>();
    public bool NoOverlap => options["noOverlap"]?.GetValue<bool>() == true;
    public DateTimeOffset? Start = ParseDate(options["startDate"]), End = ParseDate(options["endDate"]), Last, Next;
    static DateTimeOffset? ParseDate(JsonNode? n)
    {
      if (n == null) return null;
      if (n.GetValueKind() == JsonValueKind.Number && double.IsFinite(n.GetValue<double>()))
        return DateTimeOffset.FromUnixTimeMilliseconds((long)n.GetValue<double>());
      return DateTimeOffset.TryParse(n.ToString(), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var dt) ? dt : null;
    }
    public DateTimeOffset? Upcoming(DateTimeOffset now) => schedule.GetNextOccurrence(now, zone);
    public ITimer? Timer;
    public void Stop(string status) { Status = status; Next = null; Timer?.Dispose(); Timer = null; }
    public JsonElement Describe()
    {
      JsonObject doc = new() { ["id"] = Id, ["name"] = Name, ["cron"] = Cron, ["status"] = Status, ["runCount"] = Runs };
      if (Last != null) doc["lastRun"] = WireFormat.Iso(Last.Value);
      if (Next != null) doc["nextRun"] = WireFormat.Iso(Next.Value);
      return JsonSerializer.SerializeToElement(doc);
    }
  }

  Job Find(string id) => jobs.TryGetValue(id, out var job) ? job : throw new InvalidOperationException("Cron job not found: " + id);

  public async Task<string> Schedule(string name, string cron, Func<Task> handler, JsonElement? options = null)
  {
    var opts = options?.Deserialize<JsonObject>() ?? new();
    if (!NodeCronSchedule.TryParse(cron, out var schedule))
      throw new ArgumentException($"Invalid cron expression for job '{name}': \"{cron}\". Expected 5 or 6 space-separated fields (e.g. '0 3 * * *' or '*/10 * * * * *').");
    var tz = opts["timezone"]?.ToString() ?? timezone;
    var zone = string.IsNullOrEmpty(tz) ? TimeZoneInfo.Local : TimeZoneInfo.FindSystemTimeZoneById(tz);
    var job = new Job(name, cron, handler, opts, schedule!, zone);
    lock (gate) Arm(job);
    if (opts["runOnInit"]?.GetValue<bool>() == true) await Execute(job, false);
    lock (gate) { jobs.Add(job.Id, job); order.Add(job.Id); }
    return job.Id;
  }

  void Arm(Job job)
  {
    var now = clock.GetUtcNow();
    job.Next = job.Upcoming(now);
    if (job.Next == null) return;
    job.Timer ??= clock.CreateTimer(_ => Tick(job), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
    var delay = job.Next.Value - now;
    if (delay < TimeSpan.Zero) delay = TimeSpan.Zero;
    job.Timer.Change(delay.TotalDays > 1 ? TimeSpan.FromDays(1) : delay, Timeout.InfiniteTimeSpan);
  }

  void Tick(Job job)
  {
    lock (gate)
    {
      if (job.Status != "active") return;
      bool due = job.Next <= clock.GetUtcNow();
      Arm(job);
      if (!due) return;
    }
    _ = Execute(job, false);
  }

  async Task Execute(Job job, bool manual)
  {
    lock (gate)
    {
      var now = clock.GetUtcNow();
      if (!manual)
      {
        if (job.Status != "active" || job.Limit || job.NoOverlap && job.Running > 0 || job.Start > now) return;
        if (job.End < now) { job.Stop("completed"); return; }
      }
      else if (job.Limit) throw new InvalidOperationException($"Cron job {job.Id} reached its execution limit.");
      job.Running++; job.Runs++; job.Last = now;
    }
    try { await job.Handler(); }
    catch (Exception e) when (!manual) { (log ?? new ConsoleLogger()).Write(Severity.Error, "Cron job handler threw — job stays scheduled for its next tick", new Dictionary<string, object> { { "error", e }, { "jobId", job.Id }, { "name", job.Name } }); }
    finally { lock (gate) { job.Running--; if (job.Limit) job.Stop("completed"); } }
  }

  public Task Cancel(string jobId) { lock (gate) { Find(jobId).Stop("cancelled"); jobs.Remove(jobId); order.Remove(jobId); } return Task.CompletedTask; }
  public Task Pause(string jobId) { lock (gate) Find(jobId).Stop("paused"); return Task.CompletedTask; }
  public Task Resume(string jobId)
  {
    lock (gate) { var job = Find(jobId); if (job.Limit) job.Stop("completed"); else { job.Status = "active"; Arm(job); } }
    return Task.CompletedTask;
  }
  public Task RunNow(string jobId) { Job job; lock (gate) job = Find(jobId); return Execute(job, true); }
  public Task<JsonElement[]> List() { lock (gate) return Task.FromResult(order.Select(id => jobs[id].Describe()).ToArray()); }
  public Task Close() { Dispose(); return Task.CompletedTask; }
  public void Dispose() { lock (gate) { foreach (var job in jobs.Values) job.Stop("cancelled"); jobs.Clear(); order.Clear(); } }

  private sealed class NodeCronSchedule
  {
    private static readonly Regex AllowedChars = new(@"\A[a-zA-Z0-9\-*/,#? ]+\z", RegexOptions.Compiled);
    private static readonly Regex RangePattern = new(@"\A(\d+)-(\d+)(?:/(\d+))?\z", RegexOptions.Compiled);
    private static readonly Regex DigitsOnly = new(@"\A\d+\z", RegexOptions.Compiled);
    private static readonly Regex DayOfMonthW = new(@"\A(\d{1,2}|L)W\z", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex DayOfMonthOffset = new(@"\AL-(\d{1,2})\z", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex LastWeekday = new(@"\A([0-7])L\z", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex NthWeekday = new(@"\A([0-7])#([1-5])\z", RegexOptions.Compiled);

    private static readonly string[] FullMonths = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
    private static readonly string[] ShortMonths = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    private static readonly string[] FullWeekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
    private static readonly string[] ShortWeekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    private static readonly int[] MaxDaysInMonth = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    private static readonly (int Min, int Max, string Range)[] FieldBounds =
    [
      (0, 59, "0-59"),
      (0, 59, "0-59"),
      (0, 23, "0-23"),
      (1, 31, "1-31"),
      (1, 12, "1-12"),
      (0, 6, "0-6"),
    ];

    private readonly int[] seconds;
    private readonly int[] minutes;
    private readonly int[] hours;
    private readonly HashSet<int> months;
    private readonly HashSet<int> domNumbers;
    private readonly bool domLast;
    private readonly List<int> domOffsets;
    private readonly List<int> domWeekdays;
    private readonly bool domLastWeekday;
    private readonly HashSet<int> dowNumbers;
    private readonly HashSet<int> dowLast;
    private readonly List<(int Weekday, int Nth)> dowNth;

    private NodeCronSchedule(
      int[] seconds, int[] minutes, int[] hours, HashSet<int> months,
      HashSet<int> domNumbers, bool domLast, List<int> domOffsets, List<int> domWeekdays, bool domLastWeekday,
      HashSet<int> dowNumbers, HashSet<int> dowLast, List<(int Weekday, int Nth)> dowNth)
    {
      this.seconds = seconds;
      this.minutes = minutes;
      this.hours = hours;
      this.months = months;
      this.domNumbers = domNumbers;
      this.domLast = domLast;
      this.domOffsets = domOffsets;
      this.domWeekdays = domWeekdays;
      this.domLastWeekday = domLastWeekday;
      this.dowNumbers = dowNumbers;
      this.dowLast = dowLast;
      this.dowNth = dowNth;
    }

    private static string ResolveNickname(string expression) => expression.Trim().ToLowerInvariant() switch
    {
      "@yearly" or "@annually" => "0 0 1 1 *",
      "@monthly" => "0 0 1 * *",
      "@weekly" => "0 0 * * 0",
      "@daily" or "@midnight" => "0 0 * * *",
      "@hourly" => "0 * * * *",
      _ => expression
    };

    private static string ReplaceNames(string field, string[] full, string[] shortNames, int offset)
    {
      for (int i = 0; i < full.Length; i++)
        field = Regex.Replace(field, full[i], (i + offset).ToString(CultureInfo.InvariantCulture), RegexOptions.IgnoreCase);
      for (int i = 0; i < shortNames.Length; i++)
        field = Regex.Replace(field, shortNames[i], (i + offset).ToString(CultureInfo.InvariantCulture), RegexOptions.IgnoreCase);
      return field;
    }

    private static string ExpandField(string field, (int Min, int Max, string Range) bounds)
    {
      var tokens = field.Split(',');
      for (int i = 0; i < tokens.Length; i++)
      {
        var token = tokens[i].Trim();
        var starIdx = token.IndexOf('*');
        if (starIdx >= 0) token = string.Concat(token.AsSpan(0, starIdx), bounds.Range, token.AsSpan(starIdx + 1));
        var m = RangePattern.Match(token);
        if (m.Success)
        {
          int step = 1;
          if (!int.TryParse(m.Groups[1].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var first) ||
              !int.TryParse(m.Groups[2].Value, NumberStyles.None, CultureInfo.InvariantCulture, out var last) ||
              (m.Groups[3].Success && !int.TryParse(m.Groups[3].Value, NumberStyles.None, CultureInfo.InvariantCulture, out step)) ||
              step < 1)
          {
            tokens[i] = token;
            continue;
          }
          List<string> nums = [];
          if (first <= last)
          {
            for (int v = first; v <= last; v += step)
              nums.Add(v.ToString(CultureInfo.InvariantCulture));
          }
          else
          {
            int size = bounds.Max - bounds.Min + 1;
            int span = ((last - first) % size + size) % size;
            for (int off = 0; off <= span; off += step)
            {
              int v = first + off;
              if (v > bounds.Max) v -= size;
              nums.Add(v.ToString(CultureInfo.InvariantCulture));
            }
          }
          tokens[i] = string.Join(',', nums);
        }
        else
        {
          tokens[i] = token;
        }
      }
      return string.Join(',', tokens);
    }

    private static bool TryParseNumericField(string expanded, int min, int max, out int[] sorted)
    {
      HashSet<int> set = [];
      foreach (var raw in expanded.Split(','))
      {
        var token = raw.Trim();
        if (!DigitsOnly.IsMatch(token) || !int.TryParse(token, NumberStyles.None, CultureInfo.InvariantCulture, out var val) || val < min || val > max)
        {
          sorted = [];
          return false;
        }
        set.Add(val);
      }
      sorted = [.. set.Order()];
      return sorted.Length > 0;
    }

    public static bool TryParse(string expression, out NodeCronSchedule? schedule)
    {
      schedule = null;
      if (string.IsNullOrWhiteSpace(expression)) return false;
      var resolved = ResolveNickname(expression);
      if (!AllowedChars.IsMatch(resolved)) return false;
      var raw = Regex.Replace(resolved.Trim(), @"\s{2,}", " ").Split(' ');
      if (raw.Length is not (5 or 6)) return false;
      var fields = raw.Length == 5 ? new[] { "0", raw[0], raw[1], raw[2], raw[3], raw[4] } : raw;
      var rawDom = fields[3];

      // Validate raw W modifier usage in day-of-month
      foreach (var rawTok in rawDom.Split(','))
      {
        var t = rawTok.Trim();
        if (t.Contains('w', StringComparison.OrdinalIgnoreCase) && !DayOfMonthW.IsMatch(t)) return false;
      }

      if (fields[3] == "?") fields[3] = "*";
      if (fields[5] == "?") fields[5] = "*";
      fields[4] = ReplaceNames(fields[4], FullMonths, ShortMonths, 1);
      fields[5] = ReplaceNames(fields[5], FullWeekdays, ShortWeekdays, 0);

      for (int i = 0; i < 6; i++)
        fields[i] = ExpandField(fields[i], FieldBounds[i]);

      if (!TryParseNumericField(fields[0], 0, 59, out var sec)) return false;
      if (!TryParseNumericField(fields[1], 0, 59, out var min)) return false;
      if (!TryParseNumericField(fields[2], 0, 23, out var hr)) return false;
      if (!TryParseNumericField(fields[4], 1, 12, out var monArr)) return false;
      var monSet = new HashSet<int>(monArr);

      // Parse day-of-month
      HashSet<int> domNumbers = [];
      bool domLast = false, domLastWeekday = false, domHasSpecial = false;
      List<int> domOffsets = [], domWeekdays = [];
      foreach (var rawTok in fields[3].Split(','))
      {
        var token = rawTok.Trim();
        if (string.Equals(token, "L", StringComparison.OrdinalIgnoreCase))
        {
          domLast = true;
          domHasSpecial = true;
          continue;
        }
        var wm = DayOfMonthW.Match(token);
        if (wm.Success)
        {
          domHasSpecial = true;
          if (string.Equals(wm.Groups[1].Value, "L", StringComparison.OrdinalIgnoreCase))
          {
            domLastWeekday = true;
          }
          else
          {
            var target = int.Parse(wm.Groups[1].Value, CultureInfo.InvariantCulture);
            if (target is < 1 or > 31) return false;
            domWeekdays.Add(target);
          }
          continue;
        }
        var om = DayOfMonthOffset.Match(token);
        if (om.Success)
        {
          var off = int.Parse(om.Groups[1].Value, CultureInfo.InvariantCulture);
          if (off is < 1 or > 30) return false;
          domOffsets.Add(off);
          domHasSpecial = true;
          continue;
        }
        if (!DigitsOnly.IsMatch(token) || !int.TryParse(token, NumberStyles.None, CultureInfo.InvariantCulture, out var d) || d is < 1 or > 31)
          return false;
        domNumbers.Add(d);
      }

      // Check impossible day-of-month for given months (matching node-cron 4.6)
      if (!domHasSpecial && !monSet.Any(m => domNumbers.Any(d => d <= MaxDaysInMonth[m])))
        return false;

      // Parse day-of-week
      HashSet<int> dowNumbers = [];
      HashSet<int> dowLast = [];
      List<(int Weekday, int Nth)> dowNth = [];
      foreach (var rawTok in fields[5].Split(','))
      {
        var token = rawTok.Trim();
        var nm = NthWeekday.Match(token);
        if (nm.Success)
        {
          var w = int.Parse(nm.Groups[1].Value, CultureInfo.InvariantCulture) % 7;
          var nth = int.Parse(nm.Groups[2].Value, CultureInfo.InvariantCulture);
          dowNth.Add((w, nth));
          continue;
        }
        var lm = LastWeekday.Match(token);
        if (lm.Success)
        {
          var w = int.Parse(lm.Groups[1].Value, CultureInfo.InvariantCulture) % 7;
          dowLast.Add(w);
          continue;
        }
        if (!DigitsOnly.IsMatch(token) || !int.TryParse(token, NumberStyles.None, CultureInfo.InvariantCulture, out var wd) || wd is < 0 or > 7)
          return false;
        dowNumbers.Add(wd % 7);
      }

      schedule = new NodeCronSchedule(sec, min, hr, monSet, domNumbers, domLast, domOffsets, domWeekdays, domLastWeekday, dowNumbers, dowLast, dowNth);
      return true;
    }

    private static int NearestWeekday(int year, int month, int target)
    {
      var last = DateTime.DaysInMonth(year, month);
      if (target < 1 || target > last) return -1;
      var dow = (int)new DateOnly(year, month, target).DayOfWeek;
      if (dow == 6) return target == 1 ? target + 2 : target - 1;
      if (dow == 0) return target == last ? target - 2 : target + 1;
      return target;
    }

    private bool MatchesDayOfMonth(int year, int month, int day)
    {
      if (domNumbers.Contains(day)) return true;
      var last = DateTime.DaysInMonth(year, month);
      if (domLast && day == last) return true;
      if (domLastWeekday && NearestWeekday(year, month, last) == day) return true;
      foreach (var target in domWeekdays)
        if (NearestWeekday(year, month, target) == day) return true;
      foreach (var off in domOffsets)
        if (last - off >= 1 && last - off == day) return true;
      return false;
    }

    private bool MatchesDayOfWeek(int year, int month, int day)
    {
      var date = new DateOnly(year, month, day);
      var wd = (int)date.DayOfWeek;
      if (dowNumbers.Contains(wd)) return true;
      if (dowLast.Contains(wd) && date.AddDays(7).Month != month) return true;
      var occ = (day - 1) / 7 + 1;
      foreach (var (w, nth) in dowNth)
        if (w == wd && occ == nth) return true;
      return false;
    }

    public DateTimeOffset? GetNextOccurrence(DateTimeOffset baseDate, TimeZoneInfo zone)
    {
      var baseUtc = DateTimeOffset.FromUnixTimeSeconds(baseDate.ToUnixTimeSeconds());
      var localBase = TimeZoneInfo.ConvertTime(baseUtc, zone);
      var date = new DateOnly(localBase.Year, localBase.Month, localBase.Day);
      int baseSecondOfDay = localBase.Hour * 3600 + localBase.Minute * 60 + localBase.Second;
      const int maxDays = 366 * 100;
      for (int i = 0; i < maxDays; i++)
      {
        if (months.Contains(date.Month) && MatchesDayOfMonth(date.Year, date.Month, date.Day) && MatchesDayOfWeek(date.Year, date.Month, date.Day))
        {
          foreach (var hour in hours)
          {
            if (i == 0 && hour < localBase.Hour) continue;
            foreach (var minute in minutes)
            {
              foreach (var second in seconds)
              {
                if (i == 0 && hour * 3600 + minute * 60 + second <= baseSecondOfDay) continue;
                var local = new DateTime(date.Year, date.Month, date.Day, hour, minute, second, DateTimeKind.Unspecified);
                if (zone.IsInvalidTime(local)) continue;
                if (zone.IsAmbiguousTime(local))
                {
                  foreach (var offset in zone.GetAmbiguousTimeOffsets(local).OrderByDescending(o => o))
                  {
                    var candidate = new DateTimeOffset(local, offset).ToUniversalTime();
                    if (candidate > baseUtc) return candidate;
                  }
                }
                else
                {
                  var candidate = new DateTimeOffset(TimeZoneInfo.ConvertTimeToUtc(local, zone), TimeSpan.Zero);
                  if (candidate > baseUtc) return candidate;
                }
              }
            }
          }
        }
        date = date.AddDays(1);
      }
      return null;
    }
  }
}
