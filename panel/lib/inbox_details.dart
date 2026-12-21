part of 'inbox.dart';

class _PeerMessage extends StatelessWidget {
  const _PeerMessage({
    required this.sender,
    required this.target,
    required this.body,
    required this.delivery,
    required this.time,
  });
  final String sender, target, body, delivery, time;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.only(bottom: 4),
    child: Material(
      color: Colors.transparent,
      child: ExpansionTile(
        shape: const Border(),
        collapsedShape: const Border(),
        dense: true,
        visualDensity: VisualDensity.compact,
        tilePadding: const EdgeInsets.symmetric(horizontal: 4),
        collapsedIconColor: muted,
        iconColor: teal,
        minTileHeight: 38,
        title: Row(
          children: [
            const Icon(Icons.swap_horiz_rounded, size: 16, color: muted),
            const SizedBox(width: 7),
            Expanded(
              child: Text(
                '协作 · $sender → $target',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: secondary,
              ),
            ),
            const SizedBox(width: 6),
            Text(
              [time, delivery].where((s) => s.isNotEmpty).join(' · '),
              style: secondary.copyWith(fontSize: 11),
            ),
          ],
        ),
        expandedAlignment: Alignment.centerLeft,
        childrenPadding: const EdgeInsets.fromLTRB(11, 1, 16, 12),
        children: [
          Container(
            padding: const EdgeInsets.only(left: 14),
            decoration: const BoxDecoration(
              border: Border(left: BorderSide(color: line, width: 2)),
            ),
            child: SelectableText(body, style: const TextStyle(height: 1.6, fontSize: 14)),
          ),
        ],
      ),
    ),
  );
}

String _taskName(Json task) => _str(task['taskId'], _str(task['id'], '任务'));
String _taskUsage(Json task) => task['tokens'] is num ? '${task["tokens"]} Token' : '用量未知';

class _TaskStrip extends StatelessWidget {
  const _TaskStrip(this.tasks);
  final List<Json> tasks;
  @override
  Widget build(BuildContext context) {
    final current = tasks.where(_live).firstOrNull ?? tasks.last;
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12),
      child: InkWell(
        onTap: () => showModalBottomSheet<void>(
          context: context,
          useSafeArea: true,
          isScrollControlled: true,
          builder: (_) => FractionallySizedBox(
            heightFactor: .77,
            child: ListView(
              padding: const EdgeInsets.all(18),
              children: [
                const Text('任务进度', style: heading),
                for (final task in tasks) _TaskDetail(task),
              ],
            ),
          ),
        ),
        borderRadius: BorderRadius.circular(10),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 8),
          child: Row(
            children: [
              const Icon(Icons.layers_outlined, size: 16, color: muted),
              const SizedBox(width: 6),
              Expanded(
                child: Text(
                  '${tasks.length} 个任务  ·  ${_taskName(current)}  ·  ${phaseName(_str(current["phase"]))}',
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: secondary,
                ),
              ),
              const SizedBox(width: 6),
              Text(_taskUsage(current), style: secondary),
              const Icon(Icons.expand_less_rounded, color: muted, size: 17),
            ],
          ),
        ),
      ),
    );
  }
}

class _TaskDetail extends StatelessWidget {
  const _TaskDetail(this.task);
  final Json task;
  @override
  Widget build(BuildContext context) {
    final files = _names(task['artifacts']);
    final events = listOf(task['events']);
    final (status, color) = _status(task['status']);
    return ExpansionTile(
      tilePadding: EdgeInsets.zero,
      childrenPadding: const EdgeInsets.only(bottom: 12),
      title: Text(_taskName(task), style: heading),
      subtitle: Text(
        '${_str(task["participant"], _str(task["worker"]))}  ·  $status  ·  ${_taskUsage(task)}',
        style: secondary.copyWith(color: color),
      ),
      expandedCrossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Text('验收  ·  ${_status(task["review"]).$1}', style: secondary),
        if (files.isNotEmpty) ...[
          const SizedBox(height: 12),
          const Text('变更文件', style: heading),
          for (final file in files)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: SelectableText(file, style: secondary.copyWith(fontFamily: mono)),
            ),
        ],
        if (events.isNotEmpty) ...[
          const SizedBox(height: 12),
          const Text('运行进度', style: heading),
          for (final e in events.reversed)
            Padding(
              padding: const EdgeInsets.only(top: 6),
              child: Text(
                '${clockText(e["at"])}  ${phaseName(_str(e["phase"]))}   完成 ${e["completed"] ?? "—"} · 失败 ${e["failed"] ?? "—"}',
                style: secondary,
              ),
            ),
        ],
      ],
    );
  }
}

class _Details extends StatelessWidget {
  const _Details(this.c, this.bots, {required this.close});
  final Json c;
  final List<Json> bots;
  final VoidCallback close;
  @override
  Widget build(BuildContext context) {
    final members = bots.where((b) => _names(c['bots']).contains(b['id']));
    final tasks = listOf(c['tasks']);
    return ListView(
      padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 14),
      children: [
        Row(
          children: [
            const Expanded(child: Text('会话详情', style: heading)),
            IconButton(tooltip: '关闭详情', onPressed: close, icon: const Icon(Icons.close_rounded, size: 19)),
          ],
        ),
        const Divider(height: 22),
        SelectableText(_title(c), style: heading),
        const SizedBox(height: 6),
        Text(
          '${_str(c["platform"])}  ·  ${c["status"] == "readonly"
              ? "只读"
              : c["mode"] == "hybrid"
              ? "混合协作"
              : "集中调度"}',
          style: secondary,
        ),
        if (_str(c['reason']).isNotEmpty) Text(_str(c['reason']), style: secondary),
        if (c['autoPeer'] == true) Text('群内互问已使用 ${c["rounds"] ?? 0}/2 轮。', style: secondary),
        if (members.isNotEmpty) ...[
          const SizedBox(height: 22),
          const Text('参与 Bot', style: heading),
          for (final bot in members)
            ListTile(
              contentPadding: EdgeInsets.zero,
              leading: AgentAvatar(_str(bot['platform']), size: 30),
              title: Text(_botName(bot), style: const TextStyle(fontSize: 14)),
              subtitle: Text(
                [_str(bot['endpoint']), _str(bot['reason'])].where((s) => s.isNotEmpty).join('\n'),
                style: secondary,
              ),
            ),
        ],
        const Divider(height: 24),
        const Text('任务与用量', style: heading),
        if (tasks.isEmpty)
          const Padding(
            padding: EdgeInsets.only(top: 8),
            child: Text('没有关联的任务记录', style: secondary),
          ),
        for (final task in tasks) _TaskDetail(task),
      ],
    );
  }
}
