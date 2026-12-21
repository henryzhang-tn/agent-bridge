import 'dart:math';
import 'package:flutter/material.dart' hide Badge;
import 'inbox_message.dart';
import 'task.dart';

part 'inbox_actions.dart';
part 'inbox_details.dart';

List<Json> listOf(dynamic value) => value is List ? value.whereType<Json>().toList() : [];
List<String> _names(dynamic value) => value is List ? value.whereType<String>().toList() : [];
String _str(dynamic value, [String fallback = '']) =>
    value is String && value.trim().isNotEmpty ? value : fallback;
String _title(Json c) => _str(c['title'], _str(c['platform'], '未命名会话'));
String _botName(Json bot) => _str(bot['name'], _str(bot['platform'], 'Bot'));
bool _group(Json c) => _names(c['bots']).length > 1;
bool _live(Json c) => const {'running', 'active', 'streaming', 'queued'}.contains(c['status']);

(String, Color) _status(dynamic value) => switch (value) {
  'active' || 'running' || 'streaming' => ('运行中', teal),
  'connected' || 'online' => ('在线', teal),
  'demo' => ('演示', muted),
  'sent' => ('已发送', teal),
  'sending' => ('发送中', muted),
  'expired' => ('已过期', muted),
  'uncertain' => ('送达未确认', red),
  'interrupted' => ('已中断', red),
  'integrated' => ('已集成', teal),
  'orphaned' => ('已失联', red),
  'delivered' => ('已送达', teal),
  'idle' || 'ready' => ('空闲', muted),
  'queued' || 'pending' => ('排队中', muted),
  'ready_for_review' => ('待验收', muted),
  'blocked' || 'needs_attention' => ('待处理', muted),
  'failed' || 'rejected' => ('失败', red),
  'timeout' || 'timed_out' => ('超时', red),
  'accepted' => ('已验收', teal),
  'cancelled' => ('已取消', muted),
  'completed' || 'ended' || 'done' => ('已完成', muted),
  'readonly' || 'read_only' || 'history' => ('只读', muted),
  _ => (_str(value, '未知'), muted),
};

void _notice(BuildContext context, String text) {
  ScaffoldMessenger.of(context)
    ..hideCurrentSnackBar()
    ..showSnackBar(SnackBar(content: Text(text), duration: const Duration(milliseconds: 1500)));
}

class InboxView extends StatefulWidget {
  const InboxView({
    super.key,
    required this.data,
    required this.call,
    required this.refresh,
    required this.mobile,
    required this.access,
    required this.enabled,
    required this.onDetail,
  });
  final Json data;
  final Call call;
  final Future<void> Function() refresh;
  final bool mobile, enabled;
  final VoidCallback access;
  final ValueChanged<bool> onDetail;
  @override
  State<InboxView> createState() => _InboxViewState();
}

class _InboxViewState extends State<InboxView> {
  String? selected;
  final search = TextEditingController();
  String filter = '全部';
  final drafts = <String, String>{};
  final targets = <String, String>{};
  bool info = false;

  @override
  void dispose() {
    search.dispose();
    super.dispose();
  }

  void _select(String? id) {
    setState(() {
      selected = id;
      info = false;
    });
    widget.onDetail(id != null);
  }

  Future<void> _create(List<Json> bots, [String? quote]) async {
    final params = await showDialog<Json>(
      context: context,
      builder: (_) => _NewChat(bots: bots, quote: quote, demo: widget.data['demo'] == true),
    );
    if (!mounted || params == null) return;
    try {
      final answer = await widget.call('createChat', params);
      await widget.refresh();
      if (mounted) {
        search.clear();
        filter = '全部';
        if (quote != null) {
          var end = min(quote.length, 1596);
          if (end > 0 && (quote.codeUnitAt(end - 1) & 0xfc00) == 0xd800) end--;
          drafts[answer['id']] = '> ${quote.substring(0, end)}\n\n';
          if (end < quote.length) _notice(context, '长引文已截短，可在发送前修改草稿。');
        }
        _select(answer['id']);
      }
    } catch (_) {
      if (mounted) _notice(context, '未能创建对话，请核对所选 Bot 的权限和运行状态。');
    }
  }

  @override
  Widget build(BuildContext context) {
    final all = listOf(widget.data['conversations']).where((c) => _str(c['id']).isNotEmpty).toList()
      ..sort((a, b) => (b['updatedAt'] ?? 0).compareTo(a['updatedAt'] ?? 0));
    final bots = listOf(widget.data['bots']).where((b) => _str(b['id']).isNotEmpty).toList();
    return LayoutBuilder(
      builder: (context, bounds) {
        final compact = bounds.maxWidth < 750;
        final current =
            all.where((c) => c['id'] == selected).firstOrNull ?? (compact ? null : all.firstOrNull);
        if (!compact && current != null) selected = current['id'];
        final listing = _list(all, bots, current, compact);
        if (compact && selected == null) return listing;
        if (compact && current == null) {
          return Center(
            child: TextButton.icon(
              onPressed: () => _select(null),
              icon: const Icon(Icons.arrow_back),
              label: const Text('此会话已不可用，返回列表'),
            ),
          );
        }
        final detail = current == null
            ? _empty()
            : _conversation(current, bots, compact, bounds.maxWidth >= 1130);
        if (compact) {
          return PopScope(
            canPop: false,
            onPopInvokedWithResult: (pop, _) {
              if (!pop) _select(null);
            },
            child: detail,
          );
        }
        return Row(
          children: [
            SizedBox(width: (bounds.maxWidth * 0.29).clamp(276, 350), child: listing),
            const VerticalDivider(width: 1),
            Expanded(child: detail),
            if (current != null && info && bounds.maxWidth >= 1130) ...[
              const VerticalDivider(width: 1),
              SizedBox(width: 300, child: _Details(current, bots, close: () => setState(() => info = false))),
            ],
          ],
        );
      },
    );
  }

  Widget _empty() => Center(
    child: SingleChildScrollView(
      padding: const EdgeInsets.all(20),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            padding: const EdgeInsets.all(16),
            decoration: BoxDecoration(color: tint, borderRadius: BorderRadius.circular(20)),
            child: const Icon(Icons.forum_outlined, size: 31, color: teal),
          ),
          const SizedBox(height: 18),
          const Text('暂无会话', style: heading),
          const SizedBox(height: 7),
          Text(widget.mobile ? '请在桌面端选择要在这里查看的会话。' : '选择允许查看的会话，或从可用 Bot 开始。', style: secondary),
          if (!widget.mobile) ...[
            const SizedBox(height: 16),
            FilledButton.icon(
              onPressed: widget.access,
              icon: const Icon(Icons.add_rounded, size: 18),
              label: const Text('选择会话'),
            ),
          ],
        ],
      ),
    ),
  );

  Widget _list(List<Json> all, List<Json> bots, Json? current, bool compact) {
    final query = search.text.trim().toLowerCase();
    final sections = <String, List<Json>>{};
    for (final c in all) {
      final ids = _names(c['bots']);
      final searchText = [
        _title(c),
        c['platform'],
        ...bots.where((b) => ids.contains(b['id'])).map(_botName),
      ].join(' ').toLowerCase();
      if (!searchText.contains(query) || (filter == '进行中' && !_live(c)) || (filter == '群聊' && !_group(c))) {
        continue;
      }
      final key = _group(c) ? '群聊' : _str(c['platform'], '其他');
      (sections[key] ??= []).add(c);
    }
    final rows = <Object>[
      for (final section in sections.entries) ...[section.key, ...section.value],
    ];
    return Material(
      color: Colors.white,
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(18, 12, 10, 8),
            child: Row(
              children: [
                const Text('会话', style: TextStyle(fontSize: 21, fontWeight: FontWeight.w700)),
                const SizedBox(width: 8),
                Text('${all.length}', style: secondary),
                const Spacer(),
                if (widget.data['demo'] == true) const Badge('演示', muted),
                IconButton(
                  tooltip: '新建对话',
                  onPressed: widget.enabled ? () => _create(bots) : null,
                  icon: const Icon(Icons.edit_square, color: teal, size: 21),
                ),
              ],
            ),
          ),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 15),
            child: TextField(
              controller: search,
              onChanged: (_) => setState(() {}),
              decoration: InputDecoration(
                hintText: '搜索会话、平台或 Bot',
                hintStyle: secondary,
                filled: true,
                fillColor: canvas,
                prefixIcon: const Icon(Icons.search_rounded, color: muted, size: 19),
                suffixIcon: query.isEmpty
                    ? null
                    : IconButton(
                        tooltip: '清空搜索',
                        onPressed: () => setState(search.clear),
                        icon: const Icon(Icons.close, size: 15),
                      ),
                constraints: const BoxConstraints.tightFor(height: 39),
                contentPadding: EdgeInsets.zero,
                border: OutlineInputBorder(
                  borderRadius: BorderRadius.circular(10),
                  borderSide: BorderSide.none,
                ),
              ),
              style: const TextStyle(fontSize: 13),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(15, 12, 12, 4),
            child: Row(
              children: [
                for (final label in ['全部', '进行中', '群聊'])
                  TextButton(
                    onPressed: () => setState(() => filter = label),
                    style: TextButton.styleFrom(
                      minimumSize: const Size(0, 32),
                      padding: const EdgeInsets.symmetric(horizontal: 12),
                      tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                      shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                      foregroundColor: filter == label ? teal : muted,
                      backgroundColor: filter == label ? tint : null,
                    ),
                    child: Text(label, style: const TextStyle(fontSize: 13)),
                  ),
              ],
            ),
          ),
          Expanded(
            child: rows.isEmpty
                ? all.isEmpty
                      ? (compact ? _empty() : const SizedBox.shrink())
                      : const Center(child: Text('没有匹配的会话', style: secondary))
                : ListView.builder(
                    padding: const EdgeInsets.fromLTRB(9, 0, 9, 16),
                    itemCount: rows.length,
                    itemBuilder: (_, i) {
                      final row = rows[i];
                      if (row is String) {
                        return Padding(
                          padding: const EdgeInsets.fromLTRB(10, 15, 10, 6),
                          child: Text(row, style: secondary.copyWith(fontWeight: FontWeight.w600)),
                        );
                      }
                      final c = row as Json;
                      final messages = listOf(c['messages']);
                      final last = messages.lastOrNull;
                      final (status, color) = _status(c['status']);
                      final active = current?['id'] == c['id'];
                      return Material(
                        color: active ? tint : Colors.transparent,
                        borderRadius: BorderRadius.circular(12),
                        child: InkWell(
                          key: ValueKey('conversation-${c["id"]}'),
                          borderRadius: BorderRadius.circular(12),
                          onTap: () => _select(c['id']),
                          child: Padding(
                            padding: const EdgeInsets.all(11),
                            child: Row(
                              children: [
                                AgentAvatar(
                                  _str(c['platform']),
                                  size: compact ? 42 : 37,
                                  group: _group(c),
                                  active: _live(c),
                                ),
                                const SizedBox(width: 11),
                                Expanded(
                                  child: Column(
                                    crossAxisAlignment: CrossAxisAlignment.start,
                                    children: [
                                      Row(
                                        children: [
                                          Expanded(
                                            child: Text(
                                              _title(c),
                                              maxLines: 1,
                                              overflow: TextOverflow.ellipsis,
                                              style: TextStyle(
                                                fontSize: compact ? 15 : 14,
                                                fontWeight: FontWeight.w600,
                                                color: active ? teal : ink,
                                              ),
                                            ),
                                          ),
                                          const SizedBox(width: 8),
                                          Text(
                                            clockText(c['updatedAt']),
                                            style: secondary.copyWith(fontSize: 11),
                                          ),
                                        ],
                                      ),
                                      const SizedBox(height: 5),
                                      Row(
                                        children: [
                                          if (status != '空闲' && status != '演示') ...[
                                            ConstrainedBox(
                                              constraints: const BoxConstraints(maxWidth: 85),
                                              child: Text(
                                                status,
                                                style: secondary.copyWith(color: color),
                                                maxLines: 1,
                                                overflow: TextOverflow.ellipsis,
                                              ),
                                            ),
                                            const SizedBox(width: 7),
                                          ],
                                          Expanded(
                                            child: Text(
                                              _str(
                                                last?['text'],
                                                _str(c['reason'], '还没有消息'),
                                              ).replaceAll('\n', ' '),
                                              style: secondary,
                                              maxLines: 1,
                                              overflow: TextOverflow.ellipsis,
                                            ),
                                          ),
                                        ],
                                      ),
                                    ],
                                  ),
                                ),
                              ],
                            ),
                          ),
                        ),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }

  Future<void> _saveArchive(Json c) async {
    final yes = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        scrollable: true,
        title: const Text('保存到本机？'),
        content: Text(
          '将「${_title(c)}」当前的公开消息和来源以明文保存在此用户的项目专属目录。请先确认消息中没有秘密。'
          '\n\n再次保存会替换这份只读存档，并取消存档的手机共享。后续消息不会自动保存。可在「设备与授权」单独共享或删除存档。',
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('确认保存')),
        ],
      ),
    );
    if (!mounted || yes != true) return;
    try {
      await widget.call('saveArchive', {'id': c['id'], 'version': c['version'], 'confirmed': true});
      await widget.refresh();
      if (mounted) _notice(context, '已保存，可在「本机存档」回看。');
    } catch (_) {
      if (mounted) _notice(context, '未能保存，请检查消息有无更新、本机目录权限或存档大小。');
    }
  }

  Future<void> _disable(Json c) async {
    final yes = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('关闭本群互问？'),
        content: const Text('关闭后仍可点名发消息。恢复互问需要新建群聊。'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('确认关闭')),
        ],
      ),
    );
    if (!mounted || yes != true) return;
    try {
      await widget.call('disablePeer', {'id': c['id']});
      await widget.refresh();
    } catch (_) {
      if (mounted) _notice(context, '关闭失败，请检查会话状态。');
    }
  }

  Widget _conversation(Json c, List<Json> bots, bool compact, bool rail) {
    final id = c['id'] as String;
    final members = bots.where((b) => _names(c['bots']).contains(b['id'])).toList();
    final messages = listOf(c['messages']).reversed.toList();
    final (status, color) = _status(c['status']);
    final subtitle = [
      if (_group(c))
        '${_names(c['bots']).length} 个 Bot'
      else if (_str(c['platform']) != _title(c))
        _str(c['platform']),
      if (c['mode'] == 'hybrid') '混合协作',
      if (compact && widget.data['demo'] == true) '演示',
      if (status != '空闲' && (status != '演示' || widget.data['demo'] != true)) status,
    ];
    final items = listOf(c['tasks']);
    return ColoredBox(
      color: canvas,
      child: Column(
        children: [
          Material(
            color: Colors.white,
            child: Padding(
              padding: EdgeInsets.fromLTRB(compact ? 4 : 22, 11, 12, 11),
              child: Row(
                children: [
                  if (compact)
                    IconButton(
                      onPressed: () => _select(null),
                      tooltip: '返回列表',
                      icon: const Icon(Icons.arrow_back_rounded),
                    ),
                  AgentAvatar(
                    _str(c['platform']),
                    group: _group(c),
                    active: _live(c),
                    size: compact ? 32 : 38,
                  ),
                  const SizedBox(width: 10),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(_title(c), style: heading, maxLines: 1, overflow: TextOverflow.ellipsis),
                        if (subtitle.any((s) => s.isNotEmpty)) ...[
                          const SizedBox(height: 3),
                          Text(
                            subtitle.where((s) => s.isNotEmpty).join('  ·  '),
                            style: secondary.copyWith(color: color == red ? red : muted),
                            maxLines: compact ? 2 : 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ],
                      ],
                    ),
                  ),
                  if (!widget.mobile && c['canArchive'] == true)
                    IconButton(
                      tooltip: '保存到本机',
                      onPressed: widget.enabled ? () => _saveArchive(c) : null,
                      icon: const Icon(Icons.archive_outlined, size: 20, color: muted),
                    ),
                  if (c['autoPeer'] == true)
                    IconButton(
                      tooltip: '关闭互问',
                      onPressed: widget.enabled ? () => _disable(c) : null,
                      icon: const Icon(Icons.speaker_notes_off_outlined, size: 19, color: muted),
                    ),
                  IconButton(
                    tooltip: '会话详情',
                    icon: Icon(Icons.info_outline_rounded, color: info && rail ? teal : muted, size: 21),
                    onPressed: () {
                      if (rail) {
                        setState(() => info = !info);
                        return;
                      }
                      showModalBottomSheet<void>(
                        context: context,
                        isScrollControlled: true,
                        useSafeArea: true,
                        builder: (context) => FractionallySizedBox(
                          heightFactor: .82,
                          child: _Details(c, bots, close: () => Navigator.pop(context)),
                        ),
                      );
                    },
                  ),
                ],
              ),
            ),
          ),
          const Divider(height: 1),
          Expanded(
            child: Align(
              alignment: Alignment.topCenter,
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 820),
                child: messages.isEmpty
                    ? const Center(child: Text('还没有消息', style: secondary))
                    : ListView.builder(
                        key: ValueKey('timeline-$id'),
                        // Short conversations start just below the header. Keep
                        // the viewport lazy and anchored at the end for long histories.
                        shrinkWrap: messages.length <= 12,
                        reverse: true,
                        padding: EdgeInsets.fromLTRB(
                          compact ? 15 : 26,
                          compact ? 14 : 18,
                          compact ? 15 : 26,
                          3,
                        ),
                        itemCount: messages.length,
                        itemBuilder: (_, i) {
                          final m = messages[i];
                          final day = clockText(m['at'], day: true);
                          final showDay =
                              i == messages.length - 1 || day != clockText(messages[i + 1]['at'], day: true);
                          final mine = m['role'] == 'user' && m['from'] != '主 Agent';
                          final bot = bots.where((b) => b['id'] == m['from']).firstOrNull;
                          final sender = mine
                              ? '我'
                              : bot != null
                              ? _botName(bot)
                              : _str(m['from'], _str(c['platform'], 'Agent'));
                          final target = bots.where((b) => b['id'] == m['to']).firstOrNull;
                          final dest = target == null ? _str(m['to']) : _botName(target);
                          final note = [
                            if ((mine || m['from'] == '主 Agent') && dest.isNotEmpty) '发给 $dest',
                            if (_str(m['status']).isNotEmpty && (mine || m['status'] != 'delivered'))
                              _status(m['status']).$1,
                          ].join('  ·  ');
                          final body = _str(m['text'], '（无文字内容）');
                          return Column(
                            key: ValueKey(m['id'] ?? i),
                            children: [
                              if (showDay && day.isNotEmpty)
                                Padding(
                                  padding: const EdgeInsets.only(bottom: 11),
                                  child: Text(day, style: secondary),
                                ),
                              if (m['role'] == 'system')
                                Padding(
                                  padding: const EdgeInsets.only(bottom: 11),
                                  child: Text(body, style: secondary, textAlign: TextAlign.center),
                                )
                              else if (m['role'] == 'peer')
                                _PeerMessage(
                                  sender: sender,
                                  target: dest,
                                  body: body,
                                  time: clockText(m['at'], timeOnly: true),
                                  delivery: _str(m['status']).isEmpty ? '送达未知' : _status(m['status']).$1,
                                )
                              else
                                ChatBubble(
                                  mine: mine,
                                  sender: sender,
                                  platform: _str(bot?['platform'], _str(c['platform'])),
                                  body: body,
                                  time: clockText(m['at'], timeOnly: true),
                                  quote: widget.enabled ? (excerpt) => _create(bots, excerpt) : null,
                                  annotation: note,
                                  extra: mine && c['status'] != 'readonly'
                                      ? null
                                      : TextButton.icon(
                                          icon: const Icon(Icons.format_quote_rounded, size: 15),
                                          label: const Text('引用到新对话', style: TextStyle(fontSize: 11)),
                                          style: TextButton.styleFrom(
                                            foregroundColor: muted,
                                            padding: EdgeInsets.zero,
                                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                                            minimumSize: const Size(0, 30),
                                          ),
                                          onPressed: widget.enabled ? () => _create(bots, body) : null,
                                        ),
                                ),
                            ],
                          );
                        },
                      ),
              ),
            ),
          ),
          if (items.isNotEmpty)
            ConstrainedBox(constraints: const BoxConstraints(maxWidth: 810), child: _TaskStrip(items)),
          _Composer(
            key: ValueKey(id),
            call: widget.call,
            conversation: c,
            bots: members,
            enabled: widget.enabled,
            demo: widget.data['demo'] == true,
            refresh: widget.refresh,
            draft: drafts[id] ?? '',
            target: targets[id],
            change: (value) => drafts[id] = value,
            choose: (value) => setState(() => targets[id] = value),
          ),
        ],
      ),
    );
  }
}
