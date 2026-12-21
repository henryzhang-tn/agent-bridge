import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'task.dart';

const secondary = TextStyle(color: muted, fontSize: 12, height: 1.45);
const heading = TextStyle(color: ink, fontWeight: FontWeight.w600, fontSize: 15);

String clockText(dynamic at, {bool day = false, bool timeOnly = false}) {
  if (at is int && (at <= 0 || at >= 8640000000000000)) return '';
  final stamp = at is int ? DateTime.fromMillisecondsSinceEpoch(at) : DateTime.tryParse('$at')?.toLocal();
  if (stamp == null) return '';
  final today = DateTime.now();
  final date = DateUtils.isSameDay(today, stamp)
      ? '今天'
      : DateUtils.isSameDay(today.subtract(const Duration(days: 1)), stamp)
      ? '昨天'
      : '${stamp.year == today.year ? '' : '${stamp.year}/'}${stamp.month}/${stamp.day}';
  if (day || (!timeOnly && date != '今天')) return date;
  return '${stamp.hour.toString().padLeft(2, '0')}:${stamp.minute.toString().padLeft(2, '0')}';
}

class AgentAvatar extends StatelessWidget {
  const AgentAvatar(this.name, {this.size = 36, this.group = false, this.active = false, super.key});
  final String name;
  final double size;
  final bool group, active;

  @override
  Widget build(BuildContext context) {
    final icon = group
        ? Icons.group_outlined
        : switch (name.toLowerCase().replaceAll(' ', '')) {
            'codex' => Icons.terminal_rounded,
            'claude' || 'claudecode' => Icons.sunny,
            'zcode' => Icons.bolt_rounded,
            'deepseek' => Icons.waves_rounded,
            'hermes' => Icons.air_rounded,
            'antigravity' => Icons.change_history_rounded,
            '本机存档' => Icons.inventory_2_outlined,
            _ => Icons.smart_toy_outlined,
          };
    return Stack(
      children: [
        Container(
          width: size,
          height: size,
          decoration: BoxDecoration(borderRadius: BorderRadius.circular(size * 0.32), color: neutral),
          child: Icon(icon, size: size * 0.56, color: const Color(0xff505554)),
        ),
        if (active)
          Positioned(
            bottom: 0,
            right: 0,
            child: Container(
              width: 11,
              height: 11,
              decoration: BoxDecoration(
                color: teal,
                shape: BoxShape.circle,
                border: Border.all(color: Colors.white, width: 2),
              ),
            ),
          ),
      ],
    );
  }
}

class ChatBubble extends StatelessWidget {
  const ChatBubble({
    super.key,
    required this.mine,
    required this.sender,
    required this.platform,
    required this.body,
    required this.time,
    this.annotation = '',
    this.extra,
    this.quote,
  });
  final bool mine;
  final String sender, platform, body, time, annotation;
  final Widget? extra;
  final ValueChanged<String>? quote;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, box) {
      final compact = box.maxWidth < 500;
      return Padding(
        padding: EdgeInsets.only(bottom: extra == null ? 14 : 7),
        child: Row(
          mainAxisAlignment: mine ? MainAxisAlignment.end : MainAxisAlignment.start,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            if (!mine && !compact) ...[AgentAvatar(platform, size: 31), const SizedBox(width: 10)],
            Flexible(
              child: ConstrainedBox(
                constraints: BoxConstraints(maxWidth: box.maxWidth * (compact ? 0.95 : 0.85)),
                child: Column(
                  crossAxisAlignment: mine ? CrossAxisAlignment.end : CrossAxisAlignment.start,
                  children: [
                    Row(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        if (compact && !mine) ...[AgentAvatar(platform, size: 20), const SizedBox(width: 6)],
                        Flexible(
                          child: Text(
                            sender,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(color: ink, fontSize: 12, fontWeight: FontWeight.w600),
                          ),
                        ),
                        if (time.isNotEmpty) ...[const SizedBox(width: 8), Text(time, style: secondary)],
                      ],
                    ),
                    const SizedBox(height: 6),
                    Container(
                      decoration: BoxDecoration(
                        color: mine ? const Color(0xffdfede9) : Colors.white,
                        borderRadius: BorderRadius.only(
                          topLeft: Radius.circular(mine ? 17 : 4),
                          topRight: Radius.circular(mine ? 4 : 17),
                          bottomLeft: const Radius.circular(17),
                          bottomRight: const Radius.circular(17),
                        ),
                        border: mine ? null : Border.all(color: line),
                      ),
                      padding: const EdgeInsets.symmetric(vertical: 11, horizontal: 15),
                      child: _MessageText(body, quote),
                    ),
                    if (annotation.isNotEmpty)
                      Padding(
                        padding: const EdgeInsets.only(top: 5),
                        child: Text(annotation, style: secondary),
                      ),
                    ?extra,
                  ],
                ),
              ),
            ),
          ],
        ),
      );
    },
  );
}

/// Display local text only. No HTML, network assets or automatic link handlers.
class _MessageText extends StatefulWidget {
  const _MessageText(this.body, this.quote);
  final ValueChanged<String>? quote;
  final String body;
  @override
  State<_MessageText> createState() => _MessageTextState();
}

class _MessageTextState extends State<_MessageText> {
  bool full = false;
  String? selection;
  static final _inline = RegExp(r'`([^`\n]+)`|\*\*([^*\n]+)\*\*');
  static final _heading = RegExp(r'^#{1,4}\s+');

  Widget _paragraph(String input) {
    final text = input.trim();
    final title = _heading.hasMatch(text);
    final content = title ? text.replaceFirst(_heading, '') : text;
    final spans = <TextSpan>[];
    var start = 0;
    for (final token in _inline.allMatches(content)) {
      spans.add(TextSpan(text: content.substring(start, token.start)));
      spans.add(
        TextSpan(
          text: token[1] ?? token[2],
          style: token[1] != null
              ? const TextStyle(fontFamily: mono, fontSize: 13, backgroundColor: neutral)
              : const TextStyle(fontWeight: FontWeight.w700),
        ),
      );
      start = token.end;
    }
    spans.add(TextSpan(text: content.substring(start)));
    return Text.rich(
      TextSpan(children: spans),
      style: TextStyle(
        color: ink,
        height: 1.65,
        fontSize: title ? 16 : 15,
        fontWeight: title ? FontWeight.w600 : FontWeight.w400,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final collapse = widget.body.length > 3200;
    final body = collapse && !full
        ? '${String.fromCharCodes(widget.body.runes.take(3200)).trimRight()}…'
        : widget.body;
    final segments = body.split('```');
    final children = <Widget>[];
    for (final (index, part) in segments.indexed) {
      if (index.isOdd) {
        final first = part.indexOf('\n');
        final tagged = first >= 0 && RegExp(r'^[\w.+#-]{0,24}$').hasMatch(part.substring(0, first).trim());
        children.add(
          _CodeBlock(
            tagged ? part.substring(0, first).trim() : '',
            (tagged ? part.substring(first + 1) : part).trimRight(),
          ),
        );
      } else {
        for (final section in part.split(RegExp(r'\n\s*\n|\n(?=#{1,4}\s)'))) {
          if (section.trim().isEmpty) continue;
          if (children.isNotEmpty) children.add(const SizedBox(height: 10));
          children.add(_paragraph(section));
        }
      }
    }
    if (collapse) {
      children.add(
        TextButton(onPressed: () => setState(() => full = !full), child: Text(full ? '收起长文' : '展开全文')),
      );
    }
    return SelectionArea(
      onSelectionChanged: (value) => selection = value?.plainText,
      contextMenuBuilder: (context, region) {
        final excerpt = selection;
        return AdaptiveTextSelectionToolbar.buttonItems(
          anchors: region.contextMenuAnchors,
          buttonItems: [
            ...region.contextMenuButtonItems,
            if (widget.quote != null && excerpt != null && excerpt.trim().isNotEmpty)
              ContextMenuButtonItem(
                label: '引用选段',
                onPressed: () {
                  region.hideToolbar();
                  widget.quote?.call(excerpt);
                },
              ),
          ],
        );
      },
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        children: children,
      ),
    );
  }
}

class _CodeBlock extends StatelessWidget {
  const _CodeBlock(this.language, this.code);
  final String language, code;
  @override
  Widget build(BuildContext context) => Container(
    padding: const EdgeInsets.fromLTRB(12, 0, 8, 12),
    margin: const EdgeInsets.only(top: 7),
    decoration: BoxDecoration(
      color: canvas,
      border: Border.all(color: line),
      borderRadius: BorderRadius.circular(10),
    ),
    child: Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Text(
                language.isEmpty ? '代码' : language,
                style: const TextStyle(color: muted, fontFamily: mono, fontSize: 12),
                overflow: TextOverflow.ellipsis,
              ),
            ),
            IconButton(
              tooltip: '复制代码',
              icon: const Icon(Icons.copy_rounded, size: 15, color: muted),
              onPressed: () async {
                try {
                  await Clipboard.setData(ClipboardData(text: code));
                  if (context.mounted) {
                    ScaffoldMessenger.of(context).showSnackBar(const SnackBar(content: Text('已复制代码')));
                  }
                } on Object {
                  if (context.mounted) {
                    ScaffoldMessenger.of(
                      context,
                    ).showSnackBar(const SnackBar(content: Text('无法访问剪贴板，请手动复制')));
                  }
                }
              },
            ),
          ],
        ),
        SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Text(
            code,
            softWrap: false,
            style: const TextStyle(fontFamily: mono, fontSize: 13, height: 1.55, color: ink),
          ),
        ),
      ],
    ),
  );
}
