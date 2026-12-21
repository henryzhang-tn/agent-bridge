import 'dart:math' as math;
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart' hide Badge;
import 'task.dart';

const _webFont = kIsWeb ? 'Noto Sans SC' : null;
const _small = TextStyle(fontFamily: _webFont, fontSize: 12, color: muted, height: 1.5);
const _title = TextStyle(fontFamily: _webFont, fontSize: 15, color: ink, fontWeight: FontWeight.w600);
const _labels = {
  'totalTokens': '实报合计',
  'inputTokens': '输入',
  'outputTokens': '输出',
  'cacheReadTokens': '缓存读取',
  'cacheWriteTokens': '缓存写入',
  'reasoningTokens': '推理',
};
const _groups = {'goals': '目标', 'tasks': '任务', 'agents': 'Agent', 'workers': '运行时', 'modes': '协作模式'};

String _number(num? n) =>
    n == null ? '未知' : n.toString().replaceAllMapped(RegExp(r'(\d)(?=(\d{3})+$)'), (m) => '${m[1]},');
String _duration(int? ms) {
  if (ms == null) return '未知';
  if (ms < 1000) return '$ms 毫秒';
  if (ms < 60000) return '${(ms / 1000).toStringAsFixed(2)} 秒';
  return '${ms ~/ 60000} 分 ${ms ~/ 1000 % 60} 秒';
}

String _mode(dynamic value) => switch (value) {
  'hybrid' => '混合协作',
  'standard' => '集中调度',
  _ => '模式未知',
};
String _name(Json row, String group) => switch (group) {
  'modes' => _mode(row['mode']),
  'workers' => row['worker'],
  'agents' => [row['participantId'], row['worker']].nonNulls.toSet().join(' · '),
  'tasks' => row['taskId'] ?? '独立任务',
  _ => row['goalId'],
};
int _attempts(Json row) => math.max(row['jobs'] ?? 0, row['expectedJobs'] ?? 0);
String _coverage(Json row, String field) {
  final count = _attempts(row);
  if (count == 0) return '暂无执行记录';
  final full = row['coverage']?[field] ?? 0;
  final partial = row['partialCoverage']?[field] ?? 0;
  return partial > 0 ? '完整 $full/$count 次 · 部分 $partial 次' : '覆盖 $full/$count 次';
}

class UsageView extends StatefulWidget {
  const UsageView({super.key, required this.data});
  final Json? data;

  @override
  State<UsageView> createState() => _UsageViewState();
}

class _UsageViewState extends State<UsageView> {
  String group = 'goals';

  @override
  Widget build(BuildContext context) {
    final data = widget.data ?? const <String, dynamic>{};
    final Json total = data['total'] ?? <String, dynamic>{};
    final rows = List<Json>.from(data[group] ?? []);
    final chats = List<Json>.from(data['chats'] ?? []);
    final showTasks = chats.isEmpty || _attempts(total) > 0 || (data['goals'] as List?)?.isNotEmpty == true;
    final narrow = MediaQuery.sizeOf(context).width < 500;
    return ListView.builder(
      padding: EdgeInsets.fromLTRB(narrow ? 12 : 22, 16, narrow ? 12 : 22, 32),
      itemCount: showTasks ? 1 + math.max(1, rows.length) : 1,
      itemBuilder: (context, i) {
        if (i > 0) {
          return rows.isEmpty
              ? const Padding(
                  padding: EdgeInsets.all(16),
                  child: Text('暂无该维度的执行记录', style: _small),
                )
              : _Detail(row: rows[i - 1], group: group);
        }
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Wrap(
              alignment: WrapAlignment.spaceBetween,
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                const Text(
                  'Token 用量与效率',
                  style: TextStyle(
                    fontFamily: _webFont,
                    fontSize: 20,
                    fontWeight: FontWeight.w700,
                    color: ink,
                  ),
                ),
                TextButton.icon(
                  onPressed: () => _explain(context),
                  icon: const Icon(Icons.info_outline, size: 16),
                  label: const Text('统计口径'),
                ),
              ],
            ),
            if (chats.isNotEmpty) ...[
              const SizedBox(height: 10),
              _ChatUsage(chats: chats),
              const SizedBox(height: 20),
              if (showTasks) const Text('任务用量', style: _title),
            ],
            if (showTasks) ...[
              const Text('仅统计执行 Agent。主 Agent 用量不可见，整体消耗未知。', style: _small),
              const SizedBox(height: 14),
              _Surface(child: _Metrics(row: total)),
              const SizedBox(height: 20),
              _Comparison(
                pairs: List<Json>.from(data['comparisons'] ?? []),
                goals: List<Json>.from(data['goals'] ?? []),
              ),
              const SizedBox(height: 20),
              Wrap(
                spacing: 14,
                runSpacing: 6,
                alignment: WrapAlignment.spaceBetween,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  const Text('用量明细', style: _title),
                  Wrap(
                    spacing: 2,
                    runSpacing: 4,
                    children: [
                      for (final entry in _groups.entries)
                        TextButton(
                          style: TextButton.styleFrom(
                            minimumSize: const Size(0, 31),
                            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(7)),
                            foregroundColor: group == entry.key ? teal : muted,
                            backgroundColor: group == entry.key ? tint : null,
                            textStyle: const TextStyle(
                              fontFamily: _webFont,
                              fontSize: 12,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                          onPressed: () => setState(() => group = entry.key),
                          child: Text(entry.value),
                        ),
                    ],
                  ),
                ],
              ),
              const SizedBox(height: 10),
              const Divider(height: 1, color: line),
            ],
          ],
        );
      },
    );
  }

  void _explain(BuildContext context) => showDialog<void>(
    context: context,
    builder: (context) => AlertDialog(
      title: const Text('统计口径'),
      content: const SizedBox(
        width: 490,
        child: SingleChildScrollView(
          child: Text(
            '实报与覆盖\n独立聊天只统计有上报的请求，和任务用量分别汇总。任务覆盖次数指完整记录，运行中的快照和中断时的部分记录单独标明。未知不按零计，部分运行时结束后才上报。主 Agent 用量不可见，总量和费用均无法确定。\n\n'
            '缓存、推理与续接\n优先使用运行时上报的总量。Codex 和 Z Code 可按输入与输出补算，Z Code 可能按输入增量统计。Claude 的输入不含缓存，补算时另计缓存读取和写入。请勿将缓存或推理重复加到合计中。\n'
            '同一执行记录只计一次，实际重试分别统计。Codex 和 Z Code 原生续接按会话累计值的差额统计，缺少前值时标为未知。\n\n'
            '消息估算\n每条已观察到的消息正文按 UTF-8 字节数除以 4 后向上取整，只计一次。估算不含完整上下文、再次转述或模型回复，误差随语言和分词器变化，无法给出固定误差范围。估算值不加入实报。\n\n'
            '模式对比\n按相同目标、起始代码、输入、权限、验收要求和模型配置配对，以集中调度为基线。耗时从创建目标算到最终验收，包含等待、重试和返工。变化率为差值除以基线，基线为零时不计算比例。只有两边均通过验收且执行用量完整，才比较执行 Agent 的 Token。单组结果仅说明本次差异。',
            style: TextStyle(fontFamily: _webFont, height: 1.65, fontSize: 13),
          ),
        ),
      ),
      actions: [TextButton(onPressed: () => Navigator.pop(context), child: const Text('关闭'))],
    ),
  );
}

class _ChatUsage extends StatelessWidget {
  const _ChatUsage({required this.chats});
  final List<Json> chats;

  @override
  Widget build(BuildContext context) {
    var requests = 0, reported = 0;
    int? total;
    for (final chat in chats) {
      requests += chat['requests'] as int;
      if (chat['totalTokens'] != null && chat['reported'] > 0) {
        reported += chat['reported'] as int;
        total = (total ?? 0) + (chat['totalTokens'] as int);
      }
    }
    return _Surface(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Wrap(
            alignment: WrapAlignment.spaceBetween,
            spacing: 12,
            runSpacing: 6,
            children: [
              const Text('独立聊天用量', style: _title),
              Badge('覆盖 $reported/$requests 次请求', muted),
            ],
          ),
          const SizedBox(height: 8),
          Text(
            '实报合计  ${_number(total)} Token',
            style: const TextStyle(
              fontFamily: _webFont,
              color: ink,
              fontSize: 17,
              fontWeight: FontWeight.w600,
            ),
          ),
          const Text('独立聊天单独统计，不计入任务用量和模式对比。', style: _small),
          ExpansionTile(
            shape: const Border(),
            collapsedShape: const Border(),
            tilePadding: EdgeInsets.zero,
            title: Text('查看 ${chats.length} 个会话', style: _small.copyWith(color: teal)),
            children: [
              for (final chat in chats)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 6),
                  child: SizedBox(
                    width: double.infinity,
                    child: Wrap(
                      alignment: WrapAlignment.spaceBetween,
                      spacing: 12,
                      runSpacing: 4,
                      children: [
                        Tooltip(
                          message: chat['title'],
                          child: Text(
                            chat['title'],
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: _small.copyWith(color: ink),
                          ),
                        ),
                        Text(
                          '${_number(chat['totalTokens'])} Token   ·   覆盖 ${chat['reported']}/${chat['requests']} 次',
                          style: _small,
                        ),
                      ],
                    ),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

class _Surface extends StatelessWidget {
  const _Surface({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) => Container(
    decoration: BoxDecoration(
      border: Border.all(color: line),
      borderRadius: BorderRadius.circular(12),
      color: Colors.white,
    ),
    padding: const EdgeInsets.all(16),
    child: child,
  );
}

class _Metrics extends StatelessWidget {
  const _Metrics({required this.row});
  final Json row;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, constraints) {
      final columns = constraints.maxWidth >= 700
          ? 6
          : constraints.maxWidth >= 360
          ? 3
          : 2;

      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Wrap(
            runSpacing: 12,
            children: [
              for (final metric in _labels.entries)
                SizedBox(
                  width: constraints.maxWidth / columns,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(metric.value, style: _small),
                      Padding(
                        padding: const EdgeInsets.only(top: 3, bottom: 4, right: 8),
                        child: FittedBox(
                          fit: BoxFit.scaleDown,
                          child: Text(
                            _number(row[metric.key]),
                            style: TextStyle(
                              fontFamily: _webFont,
                              fontSize: 20,
                              fontWeight: FontWeight.w600,
                              fontFeatures: const [FontFeature.tabularFigures()],
                              color: row[metric.key] == null
                                  ? muted
                                  : metric.key == 'totalTokens'
                                  ? teal
                                  : ink,
                            ),
                          ),
                        ),
                      ),
                      Text(_coverage(row, metric.key), style: _small),
                    ],
                  ),
                ),
            ],
          ),
          const Divider(height: 26, color: line),
          Wrap(
            spacing: 15,
            runSpacing: 5,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: [
              Text('协作消息  ${_number(row['messages'])} 条', style: _small.copyWith(color: ink)),
              Text('${_number(row['characters'])} 字符', style: _small),
              Text(
                '正文估算  ${_number(row['estimatedMessageTokens'])} Token',
                style: _small.copyWith(color: ink),
              ),
              Text(_coverage(row, 'estimatedMessageTokens'), style: _small),
            ],
          ),
          const SizedBox(height: 5),
          const Text('按每条正文的 UTF-8 字节数 ÷ 4 向上取整。估算误差随语言和模型变化，未计入实报。', style: _small),
        ],
      );
    },
  );
}

class _Detail extends StatelessWidget {
  const _Detail({required this.row, required this.group});
  final Json row;
  final String group;

  @override
  Widget build(BuildContext context) {
    final title = _name(row, group);
    final subtitle = ['agents', 'tasks'].contains(group)
        ? (row['goalId'] ?? '独立任务')
        : group == 'goals'
        ? _mode(row['mode'])
        : null;
    return ExpansionTile(
      key: PageStorageKey((group, row['goalId'], title)),
      tilePadding: const EdgeInsets.symmetric(horizontal: 8),
      childrenPadding: const EdgeInsets.fromLTRB(12, 8, 12, 16),
      shape: const Border(bottom: BorderSide(color: line)),
      collapsedShape: const Border(bottom: BorderSide(color: line)),
      title: Wrap(
        alignment: WrapAlignment.spaceBetween,
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: 16,
        runSpacing: 4,
        children: [
          Tooltip(
            message: title,
            child: Text(
              title,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(
                fontFamily: _webFont,
                color: ink,
                fontWeight: FontWeight.w600,
                fontSize: 13,
              ),
            ),
          ),
          Wrap(
            spacing: 14,
            children: [
              Text('${_number(row['totalTokens'])} Token', style: _small.copyWith(color: ink)),
              Text(_coverage(row, 'totalTokens'), style: _small),
            ],
          ),
        ],
      ),
      subtitle: subtitle == null
          ? null
          : Text(subtitle, style: _small, maxLines: 1, overflow: TextOverflow.ellipsis),
      children: [_Metrics(row: row)],
    );
  }
}

class _Comparison extends StatefulWidget {
  const _Comparison({required this.pairs, required this.goals});
  final List<Json> pairs, goals;

  @override
  State<_Comparison> createState() => _ComparisonState();
}

class _ComparisonState extends State<_Comparison> {
  String? selection;

  String _key(Json pair) => '${pair['standard']?['goalId'] ?? '—'}  /  ${pair['hybrid']?['goalId'] ?? '—'}';

  @override
  Widget build(BuildContext context) {
    if (widget.pairs.isEmpty) {
      return const Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text('模式对比', style: _title),
          SizedBox(height: 8),
          Text('暂无可比目标。需要集中调度与混合协作在相同条件下各完成一次验收。', style: _small),
        ],
      );
    }
    final pair =
        widget.pairs.where((p) => _key(p) == selection).firstOrNull ??
        widget.pairs.where((p) => p['status'] == 'paired').firstOrNull ??
        widget.pairs.where((p) => p['status'] == 'partial_usage').firstOrNull ??
        widget.pairs.first;
    final List<Json> runs = [
      if (pair['standard'] != null) pair['standard'],
      if (pair['hybrid'] != null) pair['hybrid'],
    ];
    final status = pair['status'];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Wrap(
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            const Text('模式对比', style: _title),
            if (widget.pairs.length > 1)
              SizedBox(
                width: 300,
                child: DropdownButton<String>(
                  value: _key(pair),
                  isExpanded: true,
                  isDense: true,
                  style: _small.copyWith(color: ink),
                  items: [
                    for (final p in widget.pairs)
                      DropdownMenuItem(
                        value: _key(p),
                        child: Text(_key(p), maxLines: 1, overflow: TextOverflow.ellipsis),
                      ),
                  ],
                  onChanged: (value) => setState(() => selection = value),
                ),
              ),
          ],
        ),
        const SizedBox(height: 5),
        const Text('以集中调度为基线，比较从目标创建到最终验收的耗时及执行 Agent 用量。', style: _small),
        const SizedBox(height: 10),
        _Surface(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Wrap(
                spacing: 8,
                runSpacing: 6,
                children: [
                  if (pair['elapsedMsDelta'] != null)
                    _delta(pair['elapsedMsDelta'], pair['elapsedPct'], time: true),
                  if (pair['workerTokensDelta'] != null)
                    _delta(pair['workerTokensDelta'], pair['workerTokensPct']),
                  if (status != 'paired') Text(_reason(pair, runs.first), style: _small),
                ],
              ),
              const Divider(height: 24, color: line),
              LayoutBuilder(
                builder: (_, size) {
                  final width = runs.length == 2 && size.maxWidth > 580
                      ? (size.maxWidth - 20) / 2
                      : size.maxWidth;
                  return Wrap(
                    spacing: 20,
                    runSpacing: 12,
                    children: [for (final run in runs) SizedBox(width: width, child: _run(run))],
                  );
                },
              ),
            ],
          ),
        ),
      ],
    );
  }

  String _reason(Json pair, Json run) {
    switch (pair['status']) {
      case 'unaccepted':
        return '尚未同时通过验收或时间记录不全，暂不比较。';
      case 'partial_usage':
        return '执行用量不完整，仅比较耗时。';
      case 'unmatched':
        return '缺少配对信息，无法确认执行条件一致。';
    }
    final hybrid = run['mode'] == 'hybrid';
    final missing = hybrid ? '缺少同条件的集中调度基线。' : '缺少同条件的混合协作记录。';
    const fields = {
      'source': '起始代码',
      'input': '任务输入',
      'permissions': '权限',
      'checks': '验收标准',
      'models': '模型配置',
    };
    for (final other in widget.goals) {
      if (other['mode'] != (hybrid ? 'standard' : 'hybrid')) continue;
      final differences = [
        for (final entry in fields.entries)
          if (run['conditions']?[entry.key] != null &&
              other['conditions']?[entry.key] != null &&
              run['conditions'][entry.key] != other['conditions'][entry.key])
            entry.value,
      ];
      if (differences.isNotEmpty) return '$missing与 ${other['goalId']} 的${differences.join('、')}不同。';
    }
    return missing;
  }

  Widget _delta(int value, num? percent, {bool time = false}) {
    final label = time ? '全程耗时' : '执行用量';
    if (value == 0) return Badge('$label相同', muted);
    final decrease = value < 0;
    final amount = time
        ? '${decrease ? "快" : "慢"} ${_duration(value.abs())}'
        : '${decrease ? "少用" : "多用"} ${_number(value.abs())} Token';
    final rate = percent == null ? '基线为零，比例未知' : '${percent.abs()}%';
    return Text(
      '$label  $amount（$rate）',
      style: _title.copyWith(
        color: decrease ? teal : ink,
        fontFeatures: const [FontFeature.tabularFigures()],
      ),
    );
  }

  Widget _run(Json run) {
    final (label, color) = switch (run['quality']) {
      'accepted' => ('通过验收', teal),
      'failed' => ('未通过验收', red),
      _ => ('待验收', muted),
    };
    final name = run['goalId'] as String;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Wrap(
          spacing: 8,
          runSpacing: 3,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(
              _mode(run['mode']),
              style: _small.copyWith(color: ink, fontWeight: FontWeight.w600),
            ),
            Badge(label, color),
          ],
        ),
        const SizedBox(height: 5),
        Tooltip(
          message: name,
          child: Text(name, maxLines: 1, overflow: TextOverflow.ellipsis, style: _small),
        ),
        const SizedBox(height: 4),
        Text(
          '${_duration(run['elapsedMs'])}   ·   ${_number(run['totalTokens'])} Token',
          style: const TextStyle(fontFamily: _webFont, fontSize: 15, fontWeight: FontWeight.w600, color: ink),
        ),
        Text(
          '重试 ${_number(run['retries'])}   ·   返工 ${_number(run['reworks'])}   ·   ${_coverage(run, 'totalTokens')}',
          style: _small,
        ),
        Text(
          '消息 ${_number(run['messages'])} 条   ·   正文估算 ${_number(run['estimatedMessageTokens'])} Token（实报另计）',
          style: _small,
        ),
      ],
    );
  }
}
