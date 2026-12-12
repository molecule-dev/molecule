import 'dart:math' as math;
import 'dart:ui' show SemanticsValidationResult;

import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

// The upstream scorer rejects any four-character substring of a common
// password. Deduplicate these windows once instead of rescanning each word.
const _commonWindows = <String>{
  r'1111',
  r'1231',
  r'1234',
  r'1q2w',
  r'1qaz',
  r'2312',
  r'2345',
  r'2w3e',
  r'2wsx',
  r'3123',
  r'3456',
  r'3e4r',
  r'4567',
  r'5678',
  r'6789',
  r'7890',
  r'@ssw',
  r'abc1',
  r'acce',
  r'aceb',
  r'admi',
  r'adow',
  r'aggi',
  r'agon',
  r'amil',
  r'amsu',
  r'an23',
  r'anan',
  r'andr',
  r'ange',
  r'anie',
  r'appl',
  r'arle',
  r'arli',
  r'arse',
  r'arwa',
  r'asdf',
  r'aseb',
  r'assi',
  r'assw',
  r'aste',
  r'atev',
  r'atma',
  r'ator',
  r'atth',
  r'autu',
  r'aylo',
  r'az2w',
  r'azws',
  r'ball',
  r'bana',
  r'base',
  r'batm',
  r'bc12',
  r'book',
  r'bust',
  r'c123',
  r'ccer',
  r'cces',
  r'cebo',
  r'cess',
  r'chae',
  r'char',
  r'chee',
  r'chel',
  r'choc',
  r'ckey',
  r'cola',
  r'come',
  r'comp',
  r'cook',
  r'corv',
  r'craf',
  r'cvbn',
  r'dan2',
  r'dani',
  r'dfgh',
  r'dmin',
  r'dona',
  r'drag',
  r'drea',
  r'drew',
  r'easd',
  r'ebal',
  r'eboo',
  r'ecra',
  r'edom',
  r'eedo',
  r'eese',
  r'elco',
  r'ello',
  r'else',
  r'emon',
  r'enal',
  r'enni',
  r'eorg',
  r'eppe',
  r'erma',
  r'erne',
  r'erpo',
  r'erra',
  r'erty',
  r'essi',
  r'etme',
  r'ette',
  r'ever',
  r'eyou',
  r'face',
  r'fami',
  r'ferr',
  r'fghj',
  r'flow',
  r'foot',
  r'fort',
  r'free',
  r'geor',
  r'gger',
  r'ggie',
  r'ghjk',
  r'goog',
  r'hado',
  r'hael',
  r'harl',
  r'hate',
  r'hees',
  r'hell',
  r'hels',
  r'hine',
  r'hjkl',
  r'hock',
  r'hoco',
  r'homa',
  r'horn',
  r'icha',
  r'ifer',
  r'igge',
  r'ille',
  r'ilov',
  r'ince',
  r'inec',
  r'inis',
  r'inte',
  r'istr',
  r'iver',
  r'jenn',
  r'jess',
  r'jord',
  r'josh',
  r'kemo',
  r'kill',
  r'late',
  r'lcom',
  r'letm',
  r'live',
  r'ller',
  r'llo1',
  r'llow',
  r'lo12',
  r'logi',
  r'love',
  r'lowe',
  r'lowo',
  r'lsea',
  r'magg',
  r'mast',
  r'matt',
  r'mein',
  r'mich',
  r'mily',
  r'mine',
  r'mini',
  r'mmer',
  r'monk',
  r'mput',
  r'msun',
  r'must',
  r'nald',
  r'nana',
  r'nces',
  r'ndre',
  r'necr',
  r'niel',
  r'nife',
  r'nist',
  r'nite',
  r'nkey',
  r'nnif',
  r'noop',
  r'nshi',
  r'nter',
  r'o123',
  r'occe',
  r'ocke',
  r'ocol',
  r'ogin',
  r'ogle',
  r'okem',
  r'okie',
  r'olat',
  r'omas',
  r'ome1',
  r'ompu',
  r'onal',
  r'onke',
  r'oogl',
  r'ooki',
  r'oopy',
  r'ootb',
  r'oran',
  r'orda',
  r'orge',
  r'orld',
  r'orny',
  r'orsc',
  r'ortn',
  r'orve',
  r'oshu',
  r'otba',
  r'ovey',
  r'ower',
  r'owor',
  r'p@ss',
  r'pass',
  r'pepp',
  r'perm',
  r'poke',
  r'pool',
  r'pors',
  r'pper',
  r'pple',
  r'prin',
  r'pute',
  r'q2w3',
  r'qaz2',
  r'qazw',
  r'qwea',
  r'qwer',
  r'raft',
  r'rago',
  r'rang',
  r'rari',
  r'rato',
  r'rdan',
  r'reed',
  r'rinc',
  r'ring',
  r'rley',
  r'rlie',
  r'rman',
  r'rnet',
  r'root',
  r'rpoo',
  r'rrar',
  r'rsch',
  r'rsen',
  r'rtni',
  r'rty1',
  r'rtyu',
  r'rust',
  r'rvet',
  r'rwar',
  r'sams',
  r'sche',
  r'sdfg',
  r'seba',
  r'sena',
  r'sexy',
  r'shad',
  r'shin',
  r'shua',
  r'sica',
  r'sion',
  r'snoo',
  r'socc',
  r'spri',
  r'ssic',
  r'ssio',
  r'ssw0',
  r'sswo',
  r'stan',
  r'star',
  r'ster',
  r'stno',
  r'stra',
  r'summ',
  r'sung',
  r'suns',
  r'supe',
  r'sw0r',
  r'swor',
  r'tang',
  r'tarw',
  r'tayl',
  r'tbal',
  r'tern',
  r'teve',
  r'thew',
  r'thom',
  r'tigg',
  r'tman',
  r'tmei',
  r'tnit',
  r'tno1',
  r'trat',
  r'trus',
  r'tthe',
  r'tumn',
  r'ty12',
  r'tyui',
  r'uiop',
  r'umme',
  r'unsh',
  r'uper',
  r'usta',
  r'uste',
  r'ustn',
  r'uter',
  r'utum',
  r'vbnm',
  r'verp',
  r'vett',
  r'veyo',
  r'w0rd',
  r'w3e4',
  r'wars',
  r'weas',
  r'welc',
  r'wert',
  r'what',
  r'wint',
  r'word',
  r'worl',
  r'xcvb',
  r'y123',
  r'ylor',
  r'yuio',
  r'z2ws',
  r'zwsx',
  r'zxcv',
};
typedef PasswordScore = ({
  int score,
  double entropyBits,
  Map<String, bool> checklist,
});
PasswordScore scorePassword(String password) {
  final folded = password.toLowerCase();
  final common = Iterable.generate(
    math.max(0, folded.length - 3),
    (i) => folded.substring(i, i + 4),
  ).any(_commonWindows.contains);
  final upper = RegExp('[A-Z]').hasMatch(password),
      lower = RegExp('[a-z]').hasMatch(password),
      digit = RegExp('[0-9]').hasMatch(password),
      symbol = RegExp('[^a-zA-Z0-9]').hasMatch(password);
  final pool =
      (upper ? 26 : 0) +
      (lower ? 26 : 0) +
      (digit ? 10 : 0) +
      (symbol ? 32 : 0);
  final bits = password.length * math.log(math.max(1, pool)) / math.ln2;
  var score = const [28, 36, 60, 80].where((n) => bits >= n).length;
  if (common) score = math.min(score, 1);
  if (password.length < 6 || (common && password.length <= 8)) score = 0;
  return (
    score: score,
    entropyBits: bits,
    checklist: Map<String, bool>.unmodifiable({
      'length': password.length >= 12,
      'upper': upper,
      'lower': lower,
      'digit': digit,
      'symbol': symbol,
      'noCommon': !common,
    }),
  );
}

class PasswordStrengthMeter extends StatefulWidget {
  const PasswordStrengthMeter(
    this.password, {
    super.key,
    this.onScore,
    this.minScore = 2,
    this.showLabel = true,
    this.showChecklist = false,
  }) : assert(minScore >= 0 && minScore <= 4);
  final String password;
  final int minScore;
  final bool showLabel, showChecklist;
  final ValueChanged<int>? onScore;
  @override
  State<PasswordStrengthMeter> createState() => _MeterState();
}

class _MeterState extends State<PasswordStrengthMeter> {
  late PasswordScore result;
  @override
  void initState() {
    super.initState();
    result = scorePassword(widget.password);
    _report();
  }

  void _report() {
    final score = result.score;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && score == result.score) widget.onScore?.call(score);
    });
  }

  @override
  void didUpdateWidget(PasswordStrengthMeter oldWidget) {
    super.didUpdateWidget(oldWidget);
    final previous = result.score;
    if (oldWidget.password != widget.password)
      result = scorePassword(widget.password);
    if (result.score != previous || widget.onScore != oldWidget.onScore)
      _report();
  }

  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final scheme = Theme.of(context).colorScheme;
    final score = result.score;
    final tone = tokens.tone(
      context,
      const ['error', 'error', 'warning', 'info', 'success'][score],
    );
    final label = t(
      'passwordStrengthMeter.label.$score',
      defaultValue: const [
        'Very weak',
        'Weak',
        'Fair',
        'Good',
        'Strong',
      ][score],
    );
    const rules = {
      'length': 'At least 12 characters',
      'upper': 'Contains an uppercase letter',
      'lower': 'Contains a lowercase letter',
      'digit': 'Contains a digit',
      'symbol': 'Contains a symbol',
      'noCommon': 'Not a common password',
    };
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: tokens.smallGap,
      children: [
        Semantics(
          container: true,
          liveRegion: true,
          label: t(
            'passwordStrengthMeter.barLabel',
            defaultValue: 'Password strength',
          ),
          value: t(
            'passwordStrengthMeter.ariaValueText',
            values: {'label': label, 'score': score},
            defaultValue: 'Password strength: {{label}} ({{score}} of 4)',
          ),
          validationResult: score >= widget.minScore
              ? SemanticsValidationResult.valid
              : SemanticsValidationResult.invalid,
          child: Row(
            spacing: tokens.smallGap,
            children: [
              for (var i = 0; i < 5; i++)
                Expanded(
                  child: Container(
                    height: tokens.trackHeight('small'),
                    decoration: BoxDecoration(
                      color: widget.password.isNotEmpty && i <= score
                          ? tone
                          : scheme.surfaceContainerHighest,
                      borderRadius: BorderRadius.circular(tokens.radius),
                    ),
                  ),
                ),
            ],
          ),
        ),
        if (widget.showLabel)
          ExcludeSemantics(
            child: Text(
              label,
              style: Theme.of(context).textTheme.labelLarge
                  ?.copyWith(color: widget.password.isEmpty ? null : tone),
            ),
          ),
        if (widget.showChecklist)
          for (final rule in rules.entries)
            Semantics(
              checked: result.checklist[rule.key],
              child: Row(
                spacing: tokens.smallGap,
                children: [
                  Icon(
                    result.checklist[rule.key]!
                        ? Icons.check_circle
                        : Icons.radio_button_unchecked,
                  ),
                  Expanded(
                    child: Text(
                      t(
                        'passwordStrengthMeter.rule.${rule.key}',
                        defaultValue: rule.value,
                      ),
                    ),
                  ),
                ],
              ),
            ),
      ],
    );
  }
}
