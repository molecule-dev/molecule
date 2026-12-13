import 'package:material_ui/material_ui.dart' hide Card;
import 'package:molecule_core/molecule_core.dart';
import 'package:url_launcher/url_launcher.dart';

import 'badges.dart';
import 'controls.dart' show Card;
import 'grids.dart';

class Address {
  const Address({
    this.line1,
    this.line2,
    this.city,
    this.state,
    this.postalCode,
    this.country,
  });
  final String? line1, line2, city, state, postalCode, country;
  List<String> get lines {
    List<String> present(List<String?> parts) =>
        parts.whereType<String>().where((s) => s.isNotEmpty).toList();
    final region = present([city, state]).join(', ');
    return present([
      line1,
      line2,
      present([region, postalCode]).join(' '),
      country,
    ]);
  }
}

class _ContactLink extends StatelessWidget {
  const _ContactLink(this.value, this.open, {this.mail = false});
  final String value;
  final bool mail;
  final ValueChanged<Uri>? open;
  @override
  Widget build(BuildContext context) => Semantics(
    link: true,
    child: TextButton(
      onPressed: () async {
        final uri = Uri(scheme: mail ? 'mailto' : 'tel', path: value);
        if (open != null) {
          open!(uri);
          return;
        }
        try {
          if (await launchUrl(uri)) return;
        } on Exception {
          // The OS may have no handler for this scheme.
        }
        if (context.mounted)
          ScaffoldMessenger.maybeOf(context)?.showSnackBar(
            SnackBar(
              content: Text(
                t(
                  'contact.openFailed',
                  defaultValue: 'Could not open this link.',
                ),
              ),
            ),
          );
      },
      child: Text(value),
    ),
  );
}

class AddressDisplay extends StatelessWidget {
  const AddressDisplay({
    super.key,
    required this.address,
    this.name,
    this.phone,
    this.leading,
    this.actions,
    this.inline = false,
    this.open,
  });
  final Address address;
  final Widget? name, leading, actions;
  final String? phone;
  final bool inline;
  final ValueChanged<Uri>? open;
  @override
  Widget build(BuildContext context) {
    final gap = MoleculeTheme.of(context).smallGap,
        style = Theme.of(context).textTheme;
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: gap,
      children: [
        ?leading,
        Expanded(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: gap,
            children: [
              if (name != null)
                DefaultTextStyle.merge(style: style.titleSmall, child: name!),
              Text(
                address.lines.join(inline ? ', ' : '\n'),
                style: style.bodySmall,
              ),
              if (phone?.isNotEmpty ?? false) _ContactLink(phone!, open),
            ],
          ),
        ),
        ?actions,
      ],
    );
  }
}

enum ContactLayout { card, row, compact }

class ContactFields {
  const ContactFields({
    required this.name,
    this.email,
    this.phone,
    this.role,
    this.avatar,
    this.address,
    this.company,
  });
  final String name;
  final String? email, phone;
  final ImageProvider? avatar;
  final Widget? role, address, company;
}

class ContactDisplay extends StatelessWidget {
  const ContactDisplay({
    super.key,
    required this.contact,
    this.layout = ContactLayout.card,
    this.actions,
    this.onTap,
    this.open,
  });
  final ContactFields contact;
  final ContactLayout layout;
  final Widget? actions;
  final VoidCallback? onTap;
  final ValueChanged<Uri>? open;
  @override
  Widget build(BuildContext context) {
    final c = contact,
        tokens = MoleculeTheme.of(context),
        styles = Theme.of(context).textTheme;
    final compact = layout == ContactLayout.compact,
        card = layout == ContactLayout.card;
    final avatar = AvatarPerson(
      c.name,
      image: c.avatar,
    ).build(context, compact ? AvatarSize.small : AvatarSize.medium);
    Widget detail(IconData icon, Widget child) => Row(
      spacing: tokens.smallGap,
      children: [
        Icon(icon),
        Expanded(
          child: Align(
            alignment: AlignmentDirectional.centerStart,
            child: child,
          ),
        ),
      ],
    );
    final body = Column(
      mainAxisSize: MainAxisSize.min,
      spacing: tokens.smallGap,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: tokens.smallGap,
          children: [
            Text(
              c.name,
              style: compact ? styles.titleSmall : styles.titleMedium,
            ),
            ?c.role,
          ],
        ),
        ?c.company,
        if (!compact) ...[
          if (c.email?.isNotEmpty ?? false)
            detail(
              Icons.email_outlined,
              _ContactLink(c.email!, open, mail: true),
            ),
          if (c.phone?.isNotEmpty ?? false)
            detail(Icons.phone_outlined, _ContactLink(c.phone!, open)),
          if (c.address != null) detail(Icons.home_outlined, c.address!),
        ],
      ],
    );
    final content = card
        ? Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: tokens.gap,
            children: [avatar, body, ?actions],
          )
        : Row(
            spacing: compact ? tokens.smallGap : tokens.gap,
            children: [
              avatar,
              Expanded(child: body),
              ?actions,
            ],
          );
    return onTap == null
        ? content
        : Semantics(
            container: true,
            explicitChildNodes: true,
            label: c.name,
            button: true,
            onTap: onTap,
            child: InkWell(
              excludeFromSemantics: true,
              onTap: onTap,
              child: content,
            ),
          );
  }
}

class DefinitionField {
  const DefinitionField(this.label, this.value, {this.icon});
  final Widget label, value;
  final Widget? icon;
}

class DefinitionList extends StatelessWidget {
  const DefinitionList({super.key, required this.fields, this.columns = 1})
    : assert(columns >= 1 && columns <= 3);
  final List<DefinitionField> fields;
  final int columns;
  @override
  Widget build(BuildContext context) {
    final gap = MoleculeTheme.of(context).smallGap;
    return CardGrid(
      columns: columns,
      children: [
        for (final f in fields)
          Semantics(
            container: true,
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              spacing: gap,
              children: [
                Row(
                  spacing: gap,
                  children: [
                    ?f.icon,
                    Flexible(
                      child: DefaultTextStyle.merge(
                        style: Theme.of(context).textTheme.labelMedium,
                        child: f.label,
                      ),
                    ),
                  ],
                ),
                f.value,
              ],
            ),
          ),
      ],
    );
  }
}

class InfoCard extends StatelessWidget {
  const InfoCard({
    super.key,
    required this.title,
    required this.fields,
    this.columns = 1,
    this.icon,
    this.actions,
  });
  final Widget title;
  final Widget? icon, actions;
  final List<DefinitionField> fields;
  final int columns;
  @override
  Widget build(BuildContext context) {
    final gap = MoleculeTheme.of(context).gap;
    return Card(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        spacing: gap,
        children: [
          Row(
            spacing: gap,
            children: [
              ?icon,
              Expanded(
                child: Semantics(
                  header: true,
                  child: DefaultTextStyle.merge(
                    style: Theme.of(context).textTheme.titleMedium,
                    child: title,
                  ),
                ),
              ),
              ?actions,
            ],
          ),
          DefinitionList(fields: fields, columns: columns),
        ],
      ),
    );
  }
}
