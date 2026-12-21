part of 'inbox.dart';

class _NewChat extends StatefulWidget {
  const _NewChat({required this.bots, required this.demo, this.quote});
  final List<Json> bots;
  final bool demo;
  final String? quote;
  @override
  State<_NewChat> createState() => _NewChatState();
}

class _NewChatState extends State<_NewChat> {
  final title = TextEditingController();
  final chosen = <String>{};
  bool hybrid = false;
  @override
  void dispose() {
    title.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final selected = widget.bots.where((b) => chosen.contains(b['id'])).toList();
    final group = _str(selected.firstOrNull?['group']);
    final multiple = selected.length > 1;
    final fallback = selected.map(_botName).join('、');
    return AlertDialog(
      insetPadding: const EdgeInsets.all(14),
      scrollable: true,
      title: Text(widget.quote != null ? '引用到新对话' : '新建对话'),
      content: SizedBox(
        width: 440,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            if (widget.quote != null) ...[
              const Text('引文只会放入草稿，发送前可以修改。', style: secondary),
              const SizedBox(height: 8),
              Container(
                padding: const EdgeInsets.all(10),
                color: canvas,
                child: Text(widget.quote!, maxLines: 4, overflow: TextOverflow.ellipsis),
              ),
              const SizedBox(height: 10),
            ],
            TextField(
              controller: title,
              maxLength: 60,
              decoration: const InputDecoration(
                hintText: '对话名称（可选）',
                counterText: '',
                filled: true,
                fillColor: canvas,
                border: OutlineInputBorder(borderSide: BorderSide.none),
              ),
            ),
            const SizedBox(height: 14),
            Text(
              widget.bots.isEmpty
                  ? '请在电脑「设备与授权」勾选可提问的 Codex 或 Z Code 运行任务，或在电脑配置独立文本 Bot。'
                  : '选一个 Bot 单聊，或选择同组的多个 Bot 建群。',
              style: secondary,
            ),
            const SizedBox(height: 8),
            for (final bot in widget.bots)
              Builder(
                builder: (_) {
                  final incompatible =
                      chosen.isNotEmpty &&
                      !chosen.contains(bot['id']) &&
                      (group.isEmpty || bot['group'] != group);
                  return CheckboxListTile(
                    contentPadding: EdgeInsets.zero,
                    controlAffinity: ListTileControlAffinity.leading,
                    title: Text(_botName(bot), maxLines: 2, overflow: TextOverflow.ellipsis),
                    subtitle: Text(
                      incompatible
                          ? '仅可选择同一组内的 Bot'
                          : bot['canSend'] == true
                          ? [
                              if (!widget.demo) (bot['kind'] == 'task' ? '本机运行任务' : '独立文本 Bot'),
                              _str(bot['endpoint'], _str(bot['platform'])),
                            ].join(' · ')
                          : _str(bot['reason'], '当前不可用'),
                      style: secondary,
                      maxLines: 2,
                      overflow: TextOverflow.ellipsis,
                    ),
                    value: chosen.contains(bot['id']),
                    onChanged:
                        incompatible ||
                            bot['canSend'] != true ||
                            (chosen.length >= 12 && !chosen.contains(bot['id']))
                        ? null
                        : (checked) => setState(() {
                            if (checked == true) {
                              chosen.add(bot['id']);
                            } else {
                              chosen.remove(bot['id']);
                            }
                          }),
                  );
                },
              ),
            if (chosen.length >= 12) const Text('已选满 12 个 Bot', style: secondary),
            if (multiple && group != 'text') const Text('运行中 Bot 的互问权限仍由原目标控制。', style: secondary),
            if (multiple && group == 'text')
              SwitchListTile(
                contentPadding: EdgeInsets.zero,
                value: hybrid,
                onChanged: (value) => setState(() => hybrid = value),
                title: const Text('群内互问'),
                subtitle: const Text('仅本群可直接问答，最多 2 轮。', style: secondary),
              ),
            if (widget.demo) const Text('演示数据，不调用模型。', style: secondary),
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
        FilledButton(
          onPressed: chosen.isEmpty
              ? null
              : () => Navigator.pop(context, <String, dynamic>{
                  'title': title.text.trim().isEmpty
                      ? String.fromCharCodes(fallback.runes.take(60))
                      : title.text.trim(),
                  'bots': chosen.toList(),
                  'hybrid': multiple && group == 'text' && hybrid,
                  'confirmed': true,
                }),
          child: Text(multiple ? '创建群聊' : '创建单聊'),
        ),
      ],
    );
  }
}

class _Composer extends StatefulWidget {
  const _Composer({
    super.key,
    required this.call,
    required this.conversation,
    required this.bots,
    required this.enabled,
    required this.demo,
    required this.refresh,
    required this.draft,
    required this.target,
    required this.change,
    required this.choose,
  });
  final Call call;
  final Json conversation;
  final List<Json> bots;
  final bool enabled, demo;
  final Future<void> Function() refresh;
  final String draft;
  final String? target;
  final ValueChanged<String> change, choose;
  @override
  State<_Composer> createState() => _ComposerState();
}

class _ComposerState extends State<_Composer> {
  late final TextEditingController text = TextEditingController(text: widget.draft)
    ..addListener(() => widget.change(text.text));
  bool busy = false;
  String? _request;
  (String, String, String)? _identity;

  @override
  void dispose() {
    text.dispose();
    super.dispose();
  }

  Future<void> _pick() async {
    final id = await showModalBottomSheet<String>(
      context: context,
      useSafeArea: true,
      builder: (context) => ListView(
        shrinkWrap: true,
        padding: const EdgeInsets.fromLTRB(18, 16, 18, 20),
        children: [
          const Text('点名一个 Bot', style: heading),
          const SizedBox(height: 8),
          for (final bot in widget.bots)
            ListTile(
              leading: AgentAvatar(_str(bot['platform'])),
              enabled: bot['canSend'] == true,
              title: Text(_botName(bot)),
              subtitle: Text(
                bot['canSend'] == true ? _str(bot['endpoint']) : _str(bot['reason'], '不可用'),
                style: secondary,
              ),
              onTap: () => Navigator.pop(context, bot['id']),
            ),
        ],
      ),
    );
    if (id != null && mounted) widget.choose(id);
  }

  Future<void> _send(Json bot) async {
    final c = widget.conversation;
    final content = text.text;
    if (busy || content.trim().isEmpty || content.length > 1600) return;
    FocusManager.instance.primaryFocus?.unfocus();
    final version = _str(c['version']);
    setState(() => busy = true);
    try {
      final confirmed = await showDialog<bool>(
        context: context,
        builder: (_) => _ConfirmMessage(
          conversation: c,
          bot: bot,
          members: widget.bots,
          content: content,
          demo: widget.demo,
        ),
      );
      if (!mounted || confirmed != true) return;
      final current = widget.bots.where((b) => b['id'] == bot['id']).firstOrNull;
      if (!widget.enabled ||
          current?['canSend'] != true ||
          current?['endpoint'] != bot['endpoint'] ||
          _str(widget.conversation['version']) != version ||
          text.text != content) {
        _notice(context, '目标或上下文已变化，请重新确认。');
        return;
      }
      final identity = (_str(bot['id']), content, version);
      if (_identity != identity) {
        final random = Random.secure();
        _request = List.generate(16, (_) => random.nextInt(256).toRadixString(16).padLeft(2, '0')).join();
        _identity = identity;
      }
      final result = await widget.call('sendChat', {
        'id': c['id'],
        'to': bot['id'],
        'text': content,
        'requestId': _request,
        'confirmed': true,
        'version': version,
      });
      if (!mounted) return;
      if (result['status'] == 'failed' || result['status'] == 'rejected') {
        _notice(context, '发送未成功，已保留草稿。');
      } else {
        if (text.text == content) text.clear();
        _identity = null;
        if (result['status'] == 'queued') _notice(context, '消息已排队，等待接收。');
      }
      await widget.refresh();
    } catch (_) {
      if (mounted) _notice(context, '未能确认发送结果，已保留草稿。请先检查消息记录。');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final bots = widget.bots;
    final ready = bots.where((b) => b['canSend'] == true);
    final target = widget.target ?? (bots.length == 1 ? bots.first['id'] : null);
    final bot = ready.where((b) => b['id'] == target).firstOrNull;
    if (ready.isEmpty) {
      return Container(
        width: double.infinity,
        color: Colors.white,
        padding: const EdgeInsets.symmetric(horizontal: 18, vertical: 14),
        child: Row(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Icon(Icons.lock_outline_rounded, size: 15, color: muted),
            const SizedBox(width: 8),
            Flexible(
              child: Text(
                _str(widget.conversation['reason'], _str(bots.firstOrNull?['reason'], '只读会话，可引用消息到新对话')),
                style: secondary,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
              ),
            ),
          ],
        ),
      );
    }
    final tight = MediaQuery.sizeOf(context).width < 520;
    return ConstrainedBox(
      constraints: const BoxConstraints(maxWidth: 820),
      child: Container(
        margin: EdgeInsets.fromLTRB(tight ? 10 : 24, 5, tight ? 10 : 24, tight ? 10 : 18),
        padding: const EdgeInsets.fromLTRB(13, 0, 7, 5),
        decoration: BoxDecoration(
          color: Colors.white,
          borderRadius: BorderRadius.circular(17),
          border: Border.all(color: line),
          boxShadow: const [BoxShadow(color: Color(0x07000000), blurRadius: 14, offset: Offset(0, 4))],
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Row(
              children: [
                Expanded(
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: Tooltip(
                      message: '选择接收方',
                      child: TextButton(
                        style: TextButton.styleFrom(
                          padding: EdgeInsets.zero,
                          minimumSize: const Size(0, 36),
                          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                        ),
                        onPressed: bots.length > 1 && !busy ? _pick : null,
                        child: Row(
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            const Icon(Icons.alternate_email_rounded, color: teal, size: 16),
                            const SizedBox(width: 3),
                            Flexible(
                              child: Text(
                                bot == null ? '点名一个 Bot' : _botName(bot),
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(
                                  color: teal,
                                  fontSize: 13,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            if (bots.length > 1) const Icon(Icons.expand_more_rounded, color: teal, size: 16),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
                if (widget.conversation['autoPeer'] == true) const Badge('群内互问', muted),
                const SizedBox(width: 8),
                ValueListenableBuilder(
                  valueListenable: text,
                  builder: (_, value, _) => Text('${value.text.length}/1600', style: secondary),
                ),
                const SizedBox(width: 6),
              ],
            ),
            Row(
              crossAxisAlignment: CrossAxisAlignment.end,
              children: [
                Expanded(
                  child: TextField(
                    key: const ValueKey('message-draft'),
                    controller: text,
                    readOnly: !widget.enabled,
                    maxLines: tight ? 2 : 4,
                    minLines: 1,
                    maxLength: 1600,
                    style: const TextStyle(fontSize: 14.5),
                    decoration: InputDecoration(
                      counterText: '',
                      border: InputBorder.none,
                      hintText: widget.enabled ? '输入消息，发送前确认' : '连接已断开',
                      hintStyle: const TextStyle(fontSize: 14, color: muted),
                    ),
                  ),
                ),
                ValueListenableBuilder(
                  valueListenable: text,
                  builder: (_, value, _) => IconButton.filled(
                    tooltip: '发送消息',
                    icon: const Icon(Icons.arrow_upward_rounded, size: 21),
                    onPressed:
                        !widget.enabled ||
                            busy ||
                            bot == null ||
                            value.text.trim().isEmpty ||
                            value.text.length > 1600
                        ? null
                        : () => _send(bot),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

class _ConfirmMessage extends StatelessWidget {
  const _ConfirmMessage({
    required this.conversation,
    required this.bot,
    required this.members,
    required this.content,
    required this.demo,
  });
  final Json conversation, bot;
  final List<Json> members;
  final String content;
  final bool demo;
  @override
  Widget build(BuildContext context) {
    final history = _str(conversation['contextByBot']?[bot['id']]);
    return AlertDialog(
      insetPadding: const EdgeInsets.all(14),
      title: const Text('确认发送给此 Bot？'),
      scrollable: true,
      content: SizedBox(
        width: 480,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(_botName(bot), style: heading),
            Text(_str(bot['endpoint'], '未提供推理目的地'), style: secondary),
            if (demo)
              const Text('演示模式，不调用模型。', style: secondary)
            else if (bot['kind'] == 'task')
              const Text('发送至已授权的运行中任务。提问会进入该任务的现有上下文，可能追加模型请求。主 Agent 仍需验收。', style: secondary)
            else
              const Text('发送至桌面配置的文本模型，可能产生费用。没有本机工具和文件权限。', style: secondary),
            const SizedBox(height: 16),
            const Text('本次消息', style: heading),
            const SizedBox(height: 6),
            SelectableText(content),
            const SizedBox(height: 16),
            const Text('随消息发送的上下文', style: heading),
            const SizedBox(height: 6),
            if (history.isEmpty)
              Text(bot['group'] == 'text' ? '无附加上下文' : '本条消息将进入当前任务，接收方保留自身任务上下文。', style: secondary)
            else
              SelectableText(history),
            if (conversation['autoPeer'] == true) ...[
              const SizedBox(height: 16),
              const Text(
                '仅本群可互问，最多 2 轮',
                style: TextStyle(fontWeight: FontWeight.w600, color: ink),
              ),
              Text(
                '已使用 ${conversation["rounds"] ?? 0}/2 轮。一次发送最多触发 3 次模型请求，分别由指定 Bot 提问、同伴回复和提问者总结。每次都可能产生用量，请检查所有目的地。',
                style: secondary,
              ),
              for (final b in members) Text('${_botName(b)}  ·  ${_str(b["endpoint"])}', style: secondary),
            ],
          ],
        ),
      ),
      actions: [
        TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
        FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('确认发送')),
      ],
    );
  }
}
