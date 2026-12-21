import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/material.dart';

typedef Json = Map<String, dynamic>;
typedef Call = Future<dynamic> Function(String, [Json]);

class Task {
  final String id, taskId, goalId, worker, participant, model, mode, status, phase, workspace, endpoint;
  final bool sendable;
  final List<Json> events;

  Task(Json data)
    : id = data['id'],
      taskId = data['taskId'],
      goalId = data['goalId'],
      worker = data['worker'],
      participant = data['participant'],
      model = data['model'],
      mode = data['mode'],
      status = data['status'],
      phase = data['phase'],
      workspace = data['workspace'],
      endpoint = data['endpoint'],
      sendable = data['sendable'] == true,
      events = List<Json>.from(data['events']);

  String get title => taskId.isEmpty ? id : taskId;
  String get summary => active && phase.isNotEmpty ? '$agent  ·  ${phaseName(phase)}' : agent;
  String get agent {
    if (participant.isEmpty) return worker;
    if (participant.toLowerCase().replaceAll(' ', '') == worker.toLowerCase()) return participant;
    return '$participant · $worker';
  }

  bool get active => const {'running', 'queued', 'cancelling'}.contains(status);
  bool get blocked => phase == 'blocked' || status == 'needs_attention';

  (String, Color) get badge {
    if (active && blocked) return ('待处理', muted);
    return switch (status) {
      'running' => ('运行中', teal),
      'queued' => ('等待中', muted),
      'ready_for_review' => ('待验收', muted),
      'worker_ended' => ('已结束', muted),
      'completed' || 'accepted' || 'integrated' => ('已完成', muted),
      'cancelling' => ('取消中', muted),
      'cancelled' => ('已取消', muted),
      'needs_attention' => ('待处理', muted),
      'orphaned' => ('失联', red),
      'failed' => ('失败', red),
      'interrupted' => ('中断', red),
      'timed_out' || 'timeout' => ('超时', red),
      _ => (status, muted),
    };
  }
}

// Shared by desktop and Web, including the phone pairing screen.
const ink = Color(0xff202524);
const muted = Color(0xff5f6866);
const line = Color(0xffe1e5e4);
const canvas = Color(0xfff7f8f8);
const neutral = Color(0xffeff1f1);
const teal = Color(0xff266c61);
const tint = Color(0xffe9f2ef);
const red = Color(0xffad383b);
const mono = kIsWeb ? 'Noto Sans SC' : 'Menlo';

String phaseName(String phase) => switch (phase) {
  'starting' => '正在启动',
  'waiting_for_model' => '等待模型',
  'reasoning' => '模型推理',
  'responding' => '生成回复',
  'preparing_tool' => '准备调用工具',
  'tools' => '执行工具',
  'blocked' => '等待人工处理',
  'collecting' => '收集结果',
  'completed' => '执行结束',
  'failed' => '执行失败',
  _ => '暂无进度',
};

class Badge extends StatelessWidget {
  const Badge(this.label, this.color, {super.key});
  final String label;
  final Color color;

  @override
  Widget build(BuildContext context) => Text(
    label,
    style: TextStyle(color: color, fontSize: 12, fontWeight: FontWeight.w500, height: 1.5),
  );
}

class TaskList extends StatefulWidget {
  const TaskList({
    super.key,
    required this.tasks,
    required this.selected,
    required this.shells,
    required this.select,
  });
  final List<Task> tasks;
  final Task selected;
  final Set<String> shells;
  final ValueChanged<Task> select;

  @override
  State<TaskList> createState() => _TaskListState();
}

class _TaskListState extends State<TaskList> {
  String query = '';

  @override
  Widget build(BuildContext context) {
    final tasks = widget.tasks
        .where((t) => '${t.goalId} ${t.title} ${t.agent} ${t.model}'.toLowerCase().contains(query))
        .toList();
    return Material(
      color: Colors.white,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 20, 16, 12),
            child: TextField(
              onChanged: (value) => setState(() => query = value.trim().toLowerCase()),
              style: const TextStyle(fontSize: 13),
              decoration: InputDecoration(
                prefixIcon: const Icon(Icons.search_rounded, size: 18, color: muted),
                hintText: '搜索目标、任务或 Agent',
                hintStyle: const TextStyle(color: muted, fontSize: 12),
                isDense: true,
                filled: true,
                fillColor: canvas,
                constraints: const BoxConstraints.tightFor(height: 38),
                contentPadding: EdgeInsets.zero,
                enabledBorder: OutlineInputBorder(
                  borderSide: BorderSide.none,
                  borderRadius: BorderRadius.circular(8),
                ),
                focusedBorder: OutlineInputBorder(
                  borderSide: const BorderSide(color: teal),
                  borderRadius: BorderRadius.circular(8),
                ),
              ),
            ),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(20, 6, 20, 10),
            child: Row(
              children: [
                Text(
                  '任务  ${tasks.length}',
                  style: const TextStyle(fontSize: 13, fontWeight: FontWeight.w600),
                ),
                const Spacer(),
                Text(
                  '${tasks.where((t) => t.active).length} 运行中',
                  style: const TextStyle(fontSize: 12, color: teal),
                ),
              ],
            ),
          ),
          if (tasks.isEmpty) const Center(child: Text('没有匹配的任务')),
          Expanded(
            child: ListView.builder(
              padding: const EdgeInsets.symmetric(horizontal: 10),
              itemCount: tasks.length,
              itemBuilder: (_, i) {
                final task = tasks[i];
                final selected = task.id == widget.selected.id;
                final (label, color) = task.badge;
                return Padding(
                  padding: const EdgeInsets.only(bottom: 4),
                  child: Material(
                    color: selected ? tint : Colors.transparent,
                    borderRadius: BorderRadius.circular(9),
                    child: InkWell(
                      onTap: () => widget.select(task),
                      borderRadius: BorderRadius.circular(9),
                      child: Padding(
                        padding: const EdgeInsets.all(12),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              children: [
                                Expanded(
                                  child: Text(
                                    task.goalId.isEmpty ? '独立任务' : task.goalId,
                                    overflow: TextOverflow.ellipsis,
                                    style: const TextStyle(fontSize: 12, color: muted),
                                  ),
                                ),
                                if (widget.shells.contains(task.id))
                                  const Padding(
                                    padding: EdgeInsets.only(right: 6),
                                    child: Tooltip(
                                      message: '终端已打开',
                                      child: Icon(Icons.terminal, size: 16, color: teal),
                                    ),
                                  ),
                                Badge(label, color),
                              ],
                            ),
                            const SizedBox(height: 5),
                            Tooltip(
                              message: task.title,
                              child: Text(
                                task.title,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(color: selected ? teal : ink, fontWeight: FontWeight.w600),
                              ),
                            ),
                            const SizedBox(height: 4),
                            Text(
                              task.summary,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(color: muted, fontSize: 12),
                            ),
                          ],
                        ),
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
}

class ActivityLog extends StatelessWidget {
  const ActivityLog(this.task, {super.key});
  final Task task;

  @override
  Widget build(BuildContext context) {
    final (badge, color) = task.badge;
    return Padding(
      padding: const EdgeInsets.fromLTRB(22, 16, 20, 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Flexible(
                child: Tooltip(
                  message: task.title,
                  child: Text(
                    task.title,
                    style: const TextStyle(fontWeight: FontWeight.w700, fontSize: 20),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
              ),
              const SizedBox(width: 10),
              Badge(badge, color),
              const Text('  ·  ', style: TextStyle(color: muted)),
              Badge(task.mode == 'hybrid' ? '混合协作' : '集中调度', muted),
            ],
          ),
          const SizedBox(height: 5),
          Text(
            [task.agent, task.model, phaseName(task.phase)].where((s) => s.isNotEmpty).join('   /   '),
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: const TextStyle(fontSize: 13, color: muted),
          ),
          const SizedBox(height: 6),
          Row(
            children: [
              const Icon(Icons.folder_open_rounded, size: 15, color: muted),
              const SizedBox(width: 6),
              Expanded(
                child: Tooltip(
                  message: task.workspace,
                  child: Text(
                    task.workspace,
                    textDirection: TextDirection.ltr,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(color: muted, fontSize: 12, fontFamily: mono),
                  ),
                ),
              ),
            ],
          ),
          const Padding(padding: EdgeInsets.symmetric(vertical: 12), child: Divider(height: 1)),
          const Row(
            children: [
              Icon(Icons.format_list_bulleted_rounded, size: 17, color: muted),
              SizedBox(width: 7),
              Text('运行日志', style: TextStyle(fontSize: 14, fontWeight: FontWeight.w600)),
              Spacer(),
              Text('最新在前  ·  仅显示阶段和工具计数', style: TextStyle(fontSize: 12, color: muted)),
            ],
          ),
          const SizedBox(height: 8),
          Expanded(
            child: task.events.isEmpty
                ? const Center(
                    child: Text('暂无可用的运行日志', style: TextStyle(fontSize: 13, color: muted)),
                  )
                : ListView.builder(
                    key: ValueKey(task.id),
                    itemCount: task.events.length,
                    itemBuilder: (_, i) {
                      final item = task.events[task.events.length - 1 - i];
                      final at = DateTime.parse(item['at']).toLocal().toString();
                      final issue = item['blocked'] || item['phase'] == 'failed';
                      return SizedBox(
                        height: 28,
                        child: Row(
                          children: [
                            Tooltip(
                              message: at,
                              child: Text(
                                at.substring(11, 19),
                                style: const TextStyle(fontFamily: mono, fontSize: 12, color: muted),
                              ),
                            ),
                            const SizedBox(width: 12),
                            Icon(
                              Icons.circle,
                              size: 7,
                              color: issue
                                  ? red
                                  : i == 0
                                  ? teal
                                  : const Color(0xffbbc1bf),
                            ),
                            const SizedBox(width: 9),
                            Expanded(
                              child: Text(
                                phaseName(item['blocked'] ? 'blocked' : item['phase']),
                                style: const TextStyle(fontSize: 13),
                              ),
                            ),
                            Text(
                              '执行中 ${item["active"]}    完成 ${item["completed"]}    失败 ${item["failed"]}',
                              style: TextStyle(fontSize: 12, color: item['failed'] > 0 ? red : muted),
                            ),
                          ],
                        ),
                      );
                    },
                  ),
          ),
        ],
      ),
    );
  }
}
