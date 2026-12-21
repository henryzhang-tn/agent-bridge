import 'dart:async';
import 'package:flutter/material.dart' hide Badge;
import 'task.dart';
import 'inbox_message.dart';
import 'inbox.dart' show listOf;

class AccessView extends StatefulWidget {
  const AccessView({super.key, required this.call});
  final Call call;
  @override
  State<AccessView> createState() => _AccessViewState();
}

class _AccessViewState extends State<AccessView> {
  List<Json>? sources;
  Json? hub;
  final search = TextEditingController();
  String? platform;
  String category = '全部';
  bool listing = false, operating = false;
  int revision = 0;
  String? problem, hubProblem;
  Timer? timer;

  @override
  void initState() {
    super.initState();
    _load();
    _device('hubStatus');
    timer = Timer.periodic(const Duration(seconds: 3), (_) {
      if (!operating && hub?['running'] == true) _device('hubStatus');
    });
  }

  @override
  void dispose() {
    timer?.cancel();
    search.dispose();
    super.dispose();
  }

  Future<void> _load({Json? source, bool? enable, String? deleteId}) async {
    if (listing) return;
    setState(() => listing = true);
    try {
      if (deleteId != null) {
        await widget.call('deleteArchive', {'id': deleteId, 'confirmed': true});
        if (!mounted) return;
        setState(() => sources = sources?.where((item) => item['id'] != deleteId).toList());
      } else if (source != null) {
        await widget.call('authorize', {'id': source['id'], 'enabled': enable == true});
      }
      if (!mounted) return;
      final data = await widget.call('sources');
      if (mounted) {
        setState(() {
          sources = listOf(data['sources']);
          if (!sources!.any((item) => item['platform'] == platform)) platform = null;
          problem = null;
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() => problem = deleteId == null ? '读取或修改授权失败，请刷新后再试。' : '无法确认存档删除结果，请刷新核对。');
      }
    } finally {
      if (mounted) setState(() => listing = false);
    }
  }

  Future<void> _preview(Json source) async {
    // Never prefetch bodies. Discard this one result when its dialog closes.
    late final preview = Future<dynamic>.sync(() => widget.call('previewSource', {'id': source['id']}));
    await showDialog<void>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: const Text('本机预览'),
        scrollable: true,
        content: SizedBox(
          width: 480,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              const Text('仅显示脱敏片段。查看或关闭预览不会修改授权，也不会向设备发送内容。', style: secondary),
              const SizedBox(height: 16),
              FutureBuilder<dynamic>(
                future: preview,
                builder: (context, result) {
                  if (result.hasError) return const Text('暂时无法预览，请刷新列表后重试。', style: TextStyle(color: red));
                  if (result.connectionState != ConnectionState.done) return const LinearProgressIndicator();
                  final data = result.data;
                  final text = data?['text'] as String? ?? '';
                  return Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(data?['platform'] ?? source['platform'] ?? '', style: secondary),
                      const SizedBox(height: 4),
                      Text(data?['title'] ?? source['title'] ?? '未命名会话', style: heading),
                      const SizedBox(height: 10),
                      Container(
                        width: double.infinity,
                        padding: const EdgeInsets.all(14),
                        decoration: BoxDecoration(color: canvas, borderRadius: BorderRadius.circular(10)),
                        child: Text(
                          text.trim().isEmpty ? '暂无可预览内容' : String.fromCharCodes(text.runes.take(800)),
                          style: const TextStyle(fontSize: 14, height: 1.65, color: ink),
                        ),
                      ),
                    ],
                  );
                },
              ),
            ],
          ),
        ),
        actions: [FilledButton(onPressed: () => Navigator.pop(dialog), child: const Text('关闭预览'))],
      ),
    );
  }

  Future<void> _delete(Json item) async {
    if (item['archived'] != true || listing) return;
    final confirm = await showDialog<bool>(
      context: context,
      builder: (dialog) => AlertDialog(
        title: const Text('彻底删除本机存档？'),
        scrollable: true,
        content: SizedBox(
          width: 400,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(item['title'] ?? '未命名会话', style: heading),
              const SizedBox(height: 10),
              const Text('本机会永久删除这份只读快照并停止共享，删除后无法恢复。当前仍在使用的原聊天会保留。'),
            ],
          ),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(dialog, false), child: const Text('取消')),
          FilledButton(
            onPressed: () => Navigator.pop(dialog, true),
            style: FilledButton.styleFrom(backgroundColor: red),
            child: const Text('确认彻底删除'),
          ),
        ],
      ),
    );
    if (mounted && confirm == true) await _load(deleteId: item['id']);
  }

  Widget _filters(List<Json> all) {
    final options =
        all
            .map((s) => s['platform'])
            .whereType<String>()
            .where((v) => v.isNotEmpty && v != '本机存档')
            .toSet()
            .toList()
          ..sort();
    return Column(
      children: [
        TextField(
          controller: search,
          onChanged: (_) => setState(() {}),
          decoration: InputDecoration(
            prefixIcon: const Icon(Icons.search, size: 19),
            hintText: '搜索标题或平台',
            suffixIcon: search.text.isEmpty
                ? null
                : IconButton(
                    tooltip: '清空搜索',
                    icon: const Icon(Icons.close, size: 16),
                    onPressed: () => setState(search.clear),
                  ),
            isDense: true,
            filled: true,
            fillColor: canvas,
            border: OutlineInputBorder(borderRadius: BorderRadius.circular(9), borderSide: BorderSide.none),
          ),
        ),
        const SizedBox(height: 10),
        Row(
          children: [
            Expanded(
              child: DropdownButtonHideUnderline(
                child: DropdownButton<String>(
                  key: const ValueKey('source-platform'),
                  isExpanded: true,
                  isDense: true,
                  value: options.contains(platform) ? platform : '',
                  style: heading.copyWith(fontSize: 13),
                  icon: const Icon(Icons.expand_more_rounded, size: 18, color: muted),
                  items: [
                    const DropdownMenuItem(value: '', child: Text('全部来源')),
                    for (final value in options)
                      DropdownMenuItem(
                        value: value,
                        child: Text(value, maxLines: 1, overflow: TextOverflow.ellipsis),
                      ),
                  ],
                  onChanged: (value) => setState(() {
                    platform = value == '' ? null : value;
                    if (platform != null && category == '本机存档') category = '全部';
                  }),
                ),
              ),
            ),
            const SizedBox(width: 12),
            for (final label in ['全部', '已选', '本机存档'])
              TextButton(
                onPressed: () => setState(() {
                  category = label;
                  if (category == '本机存档') platform = null;
                }),
                style: TextButton.styleFrom(
                  foregroundColor: category == label ? teal : muted,
                  backgroundColor: category == label ? tint : null,
                  shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
                  minimumSize: const Size(0, 31),
                  tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                ),
                child: Text(label, style: const TextStyle(fontSize: 13)),
              ),
          ],
        ),
      ],
    );
  }

  Widget _entry(Json item) {
    final archived = item['archived'] == true;
    final previewable = item['previewable'] == true;
    return Row(
      children: [
        Expanded(
          child: CheckboxListTile(
            key: ValueKey<String>(item['id']),
            contentPadding: const EdgeInsets.symmetric(horizontal: 2, vertical: 4),
            controlAffinity: ListTileControlAffinity.leading,
            value: item['enabled'] == true,
            onChanged: listing || item['disabled'] == true
                ? null
                : (value) => _load(source: item, enable: value),
            title: Text(
              item['title'] ?? '未命名会话',
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(fontSize: 14, fontWeight: FontWeight.w500),
            ),
            subtitle: Text(
              [
                if (archived && item['platform'] != '本机存档') '本机存档',
                item['platform'],
                item['reason'],
              ].whereType<String>().where((v) => v.isNotEmpty).join(' · '),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: secondary,
            ),
          ),
        ),
        if (previewable)
          TextButton.icon(
            key: ValueKey('preview-${item["id"]}'),
            onPressed: listing ? null : () => _preview(item),
            icon: const Icon(Icons.visibility_outlined, size: 16),
            label: const Text('本机预览', style: TextStyle(fontSize: 12)),
          ),
        if (archived)
          IconButton(
            key: ValueKey('delete-${item["id"]}'),
            tooltip: '彻底删除本机存档',
            onPressed: listing ? null : () => _delete(item),
            icon: const Icon(Icons.delete_outline_rounded, color: muted, size: 19),
          ),
      ],
    );
  }

  Future<void> _device(String op, [String? id]) async {
    if (operating) return;
    final update = op != 'hubStatus';
    if (update) {
      final (title, body) = switch (op) {
        'hubStart' => (
          '开启手机配对？',
          '请仅在可信局域网使用。配对设备可查看勾选的会话、手机新建的聊天及对应的用量，也可向 Bot 发送消息。终端不共享，设备无法修改授权。新配对码 3 分钟内有效，设备授权最长 8 小时。',
        ),
        'hubRevoke' => ('撤销设备授权？', '此设备将断开连接，重新访问需要再次配对。'),
        _ => ('停止手机访问？', '所有已配对设备都会断开，当前配对码也会失效。'),
      };
      final ok = await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          title: Text(title),
          content: Text(body),
          actions: [
            TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
            FilledButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(
                op == 'hubStart'
                    ? '确认开启'
                    : op == 'hubStop'
                    ? '确认停止'
                    : '确认撤销',
              ),
            ),
          ],
        ),
      );
      if (ok != true || !mounted) return;
      setState(() => operating = true);
    }
    final stamp = ++revision;
    try {
      final data = await widget.call(op, {'id': ?id});
      if (mounted && stamp == revision) {
        setState(() {
          hub = data;
          hubProblem = null;
        });
      }
    } catch (_) {
      if (mounted && stamp == revision) setState(() => hubProblem = '无法确认设备状态，请检查局域网和本机服务后刷新。');
    } finally {
      if (mounted && update) setState(() => operating = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final all = sources ?? [];
    final query = search.text.trim().toLowerCase();
    final shown = all
        .where(
          (s) =>
              (platform == null || platform == s['platform']) &&
              (category != '已选' || s['enabled'] == true) &&
              (category != '本机存档' || s['archived'] == true) &&
              '${s["platform"]} ${s["title"]}'.toLowerCase().contains(query),
        )
        .toList();
    final count = all.where((s) => s['enabled'] == true).length;
    return ColoredBox(
      color: canvas,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(
            flex: 6,
            child: Material(
              color: Colors.white,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(20, 18, 16, 10),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Row(
                          children: [
                            const Expanded(child: Text('会话授权', style: heading)),
                            Badge('已选 $count', muted),
                            IconButton(
                              tooltip: '刷新会话',
                              onPressed: listing ? null : () => _load(),
                              icon: const Icon(Icons.refresh, size: 19),
                            ),
                          ],
                        ),
                        const Text('预览仅在本机显示。勾选后才会共享给配对设备，取消勾选即可停止共享。', style: secondary),
                        const SizedBox(height: 12),
                        _filters(all),
                        if (problem != null) Text(problem!, style: secondary.copyWith(color: red)),
                      ],
                    ),
                  ),
                  if (listing) const LinearProgressIndicator(minHeight: 2),
                  Expanded(
                    child: shown.isEmpty
                        ? Center(child: Text(listing ? '正在读取可用会话…' : '暂无匹配的会话', style: secondary))
                        : ListView.separated(
                            padding: const EdgeInsets.symmetric(horizontal: 14),
                            itemCount: shown.length,
                            separatorBuilder: (_, _) => const Divider(height: 1),
                            itemBuilder: (_, i) => _entry(shown[i]),
                          ),
                  ),
                ],
              ),
            ),
          ),
          const VerticalDivider(width: 1),
          Expanded(
            flex: 5,
            child: ListView(
              padding: const EdgeInsets.all(20),
              children: [
                _devices(),
                const Divider(height: 36),
                const Text('向本机任务提问', style: heading),
                const SizedBox(height: 8),
                const Text(
                  '勾选运行中的 Bridge 任务后，可以向支持实时输入的 Codex 或 Z Code 提问。普通模式下，每个 Z Code 任务最多可接收两次提问。原生历史会话只供回看。',
                  style: secondary,
                ),
                const SizedBox(height: 18),
                const Text('独立聊天 Bot', style: heading),
                const SizedBox(height: 8),
                const SelectableText(
                  '独立文本 Bot 与本机 Agent 分开运行，无法操作本机任务。在桌面启动环境中配置 AGENT_BRIDGE_CHAT_BOTS，重新打开面板后即可在「新建对话」选择。请勿将密钥粘贴到聊天消息。',
                  style: secondary,
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _devices() {
    final d = hub ?? <String, dynamic>{};
    final active = d['running'] == true;
    final devices = listOf(d['devices']);
    final expiry = d['expiresAt'] as int?;
    final valid = d['code'] != null && expiry != null && expiry > DateTime.now().millisecondsSinceEpoch;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            const Expanded(child: Text('手机配对', style: heading)),
            Badge(
              hub == null || hubProblem != null
                  ? '待确认'
                  : active
                  ? '已开启'
                  : '未开启',
              active ? teal : muted,
            ),
            IconButton(
              onPressed: operating ? null : () => _device('hubStatus'),
              tooltip: '刷新设备',
              icon: const Icon(Icons.refresh, size: 19),
            ),
          ],
        ),
        if (hubProblem != null) Text(hubProblem!, style: secondary.copyWith(color: red)),
        const Text('已配对设备可查看勾选的会话和手机新建的聊天，可向 Bot 发送消息。终端不共享。', style: secondary),
        const SizedBox(height: 8),
        const Text('在同一可信局域网内，用手机浏览器访问下方地址并输入一次性配对码。', style: secondary),
        const SizedBox(height: 12),
        if (active && hubProblem == null) ...[
          SelectableText(
            d['url'] ?? '',
            style: const TextStyle(fontFamily: mono, color: teal, fontSize: 14),
          ),
          const SizedBox(height: 10),
          if (valid) ...[
            SelectableText(
              d['code'],
              style: const TextStyle(
                fontSize: 23,
                color: ink,
                letterSpacing: 2,
                fontWeight: FontWeight.w600,
                fontFamily: mono,
              ),
            ),
            Text('有效至 ${clockText(expiry)}，请勿转发。', style: secondary),
          ] else
            const Text('配对码已使用或过期，可生成新码。', style: secondary),
          const SizedBox(height: 12),
          if (d['selfSigned'] == true)
            const Text('本机使用自签名证书。请先核对 SHA-256 指纹，无法确认时请勿连接。', style: TextStyle(fontSize: 12, color: muted)),
          SelectableText(d['fingerprint'] ?? '', style: secondary.copyWith(fontFamily: mono)),
          const SizedBox(height: 14),
        ],
        Wrap(
          spacing: 6,
          children: [
            FilledButton.icon(
              onPressed: operating || hub == null ? null : () => _device('hubStart'),
              icon: const Icon(Icons.phonelink_rounded, size: 18),
              label: Text(active ? '生成新码' : '开启手机配对'),
            ),
            if (active)
              TextButton(onPressed: operating ? null : () => _device('hubStop'), child: const Text('停止访问')),
          ],
        ),
        if (active) ...[
          const SizedBox(height: 18),
          Text('已配对设备  ${devices.length}', style: heading),
          for (final device in devices)
            ListTile(
              contentPadding: EdgeInsets.zero,
              title: Text(device['name'] ?? '未命名设备', maxLines: 1, overflow: TextOverflow.ellipsis),
              subtitle: Text(
                '最近活动 ${clockText(device["lastSeen"])}   到期 ${clockText(device["expiresAt"])}',
                style: secondary,
              ),
              trailing: TextButton(
                onPressed: operating ? null : () => _device('hubRevoke', device['id']),
                child: const Text('撤销'),
              ),
            ),
        ],
      ],
    );
  }
}
