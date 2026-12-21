import 'dart:async';
import 'package:flutter/material.dart';
import 'task.dart';
import 'task_shell.dart';
import 'inbox.dart';
import 'inbox_access.dart';

ThemeData panelTheme({required bool mobileClient}) {
  // Material overlays and navigation replace the inherited TextTheme. Give
  // those styles the same locally loaded font so Web needs no fallback files.
  final family = mobileClient ? 'Noto Sans SC' : null;
  return ThemeData(
    useMaterial3: true,
    fontFamily: family,
    tooltipTheme: TooltipThemeData(
      textStyle: TextStyle(fontFamily: family, color: Colors.white, fontSize: 13),
      decoration: BoxDecoration(color: ink, borderRadius: BorderRadius.circular(6)),
    ),
    colorScheme: const ColorScheme.light(
      primary: teal,
      primaryContainer: tint,
      onPrimaryContainer: teal,
      secondary: teal,
      secondaryContainer: tint,
      onSecondaryContainer: teal,
      tertiary: muted,
      error: red,
      surface: Colors.white,
      surfaceTint: Colors.transparent,
      surfaceContainerLow: canvas,
      surfaceContainer: canvas,
      surfaceContainerHigh: Colors.white,
      surfaceContainerHighest: neutral,
      onSurface: ink,
      onSurfaceVariant: muted,
      outline: muted,
      outlineVariant: line,
      inverseSurface: ink,
      onInverseSurface: Colors.white,
    ),
    dividerColor: line,
    scaffoldBackgroundColor: Colors.white,
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(10))),
    ),
    dialogTheme: DialogThemeData(
      backgroundColor: Colors.white,
      titleTextStyle: TextStyle(fontFamily: family, fontSize: 19, fontWeight: FontWeight.w600, color: ink),
      contentTextStyle: TextStyle(fontFamily: family, fontSize: 14, height: 1.55, color: ink),
    ),
    navigationBarTheme: NavigationBarThemeData(
      elevation: 0,
      labelTextStyle: WidgetStateProperty.resolveWith(
        (states) => TextStyle(
          fontFamily: family,
          fontSize: 12,
          fontWeight: FontWeight.w500,
          color: states.contains(WidgetState.selected) ? teal : muted,
        ),
      ),
    ),
  );
}

enum _Page { chat, tasks, usage, access }

class BridgePanel extends StatelessWidget {
  const BridgePanel({
    super.key,
    required this.call,
    required this.disposeClient,
    required this.usage,
    this.mobileClient = false,
    this.initialInbox = true,
    this.projectName,
    this.onChangeProject,
  });
  final bool mobileClient, initialInbox;
  final String? projectName;
  final VoidCallback? onChangeProject;
  final Call call;
  final VoidCallback disposeClient;
  final Widget Function(Json) usage;

  @override
  Widget build(BuildContext context) => MaterialApp(
    title: 'Agent Bridge',
    debugShowCheckedModeBanner: false,
    theme: panelTheme(mobileClient: mobileClient),
    home: _Dashboard(panel: this),
  );
}

class _Dashboard extends StatefulWidget {
  const _Dashboard({required this.panel});
  final BridgePanel panel;
  @override
  State<_Dashboard> createState() => _DashboardState();
}

class _DashboardState extends State<_Dashboard> {
  final _shells = <String, TaskShell>{};
  final _busy = <String>{};
  List<Task> _tasks = [];
  Json? _usage;
  Timer? _timer;
  String? _selected;
  String? _error;
  bool _loading = false;
  bool get mobile => widget.panel.mobileClient;
  late _Page _page = mobile || widget.panel.initialInbox ? _Page.chat : _Page.tasks;
  Json? _inbox;
  int _generation = 0;
  bool _detail = false;

  void _go(_Page page) {
    if (mobile && page != _Page.chat && page != _Page.usage) return;
    if (_page == page) return;
    setState(() {
      if (page == _Page.access || mobile) _inbox = null;
      _error = null;
      _page = page;
      _generation++;
      _loading = false;
      _detail = false;
    });
    _snapshot();
  }

  double _height = 330;

  @override
  void initState() {
    super.initState();
    _snapshot();
    _timer = Timer.periodic(const Duration(seconds: 1), (_) => _snapshot());
  }

  @override
  void dispose() {
    _timer?.cancel();
    for (final shell in _shells.values) {
      shell.dispose();
    }
    widget.panel.disposeClient();
    super.dispose();
  }

  void _notify(String text) {
    if (!mounted) return;
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(SnackBar(content: Text(text)));
  }

  Future<void> _snapshot({bool force = false}) async {
    if (_page == _Page.access || (_loading && !force)) return;
    final generation = ++_generation;
    _loading = true;
    try {
      final chat = _page == _Page.chat;
      final data = await widget.panel.call(
        chat
            ? 'inbox'
            : mobile
            ? 'mobileUsage'
            : 'snapshot',
      );
      if (!mounted || generation != _generation) return;
      if (chat || mobile) {
        setState(() {
          _error = null;
          if (chat) {
            _inbox = data;
          } else {
            _usage = data;
          }
        });
        return;
      }
      final tasks = List<Json>.from(data['tasks'] ?? const []).map(Task.new).toList();
      // A disappearing task must never switch the visible PTY to a different job.
      for (final previous in _tasks) {
        if (_shells.containsKey(previous.id) && !tasks.any((item) => item.id == previous.id)) {
          tasks.add(
            Task({
              'id': previous.id,
              'taskId': previous.title,
              'goalId': previous.goalId,
              'worker': previous.worker,
              'participant': previous.participant,
              'model': previous.model,
              'mode': previous.mode,
              'status': '记录不可用',
              'phase': '',
              'workspace': previous.workspace,
              'endpoint': '',
              'sendable': false,
              'events': <Json>[],
            }),
          );
        }
      }
      setState(() {
        _error = null;
        _tasks = tasks;
        _usage = data['usage'];
        if (!tasks.any((item) => item.id == _selected)) {
          _selected = tasks.firstOrNull?.id;
        }
      });
    } catch (e) {
      if (mounted && generation == _generation) {
        setState(() {
          _error = mobile ? '连接已断开，请检查网络和设备配对。' : e.toString();
          if (mobile) {
            _inbox = _usage = null;
            _detail = false;
          }
        });
      }
    } finally {
      if (generation == _generation) _loading = false;
    }
  }

  Future<void> _open(Task task) async {
    if (_shells.containsKey(task.id) || !_busy.add(task.id)) return;
    setState(() {});
    try {
      final result = await widget.panel.call('open', {'id': task.id});
      if (!mounted) return;
      _shells[task.id] = TaskShell(result['shell'], widget.panel.call, _notify, () {
        if (mounted) setState(() {});
      });
    } catch (e) {
      _notify('无法在此任务工作区打开终端 · $e');
    } finally {
      _busy.remove(task.id);
      if (mounted) setState(() {});
    }
  }

  Future<void> _close(Task task) async {
    final shell = _shells[task.id];
    if (shell == null || !_busy.add(task.id)) return;
    try {
      if (!shell.ended) {
        final confirmed = await showDialog<bool>(
          context: context,
          builder: (context) => AlertDialog(
            title: const Text('关闭独立终端？'),
            content: Text('将停止「${task.title}」终端中运行的命令并清除本次终端显示。Agent 任务会继续。'),
            actions: [
              TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('取消')),
              FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('确认关闭')),
            ],
          ),
        );
        if (confirmed != true || !mounted) return;
      }
      await widget.panel.call('close', {'shell': shell.id});
      if (!mounted) return;
      _shells.remove(task.id);
      shell.dispose();
    } catch (e) {
      _notify('关闭终端失败 · $e');
    } finally {
      _busy.remove(task.id);
      if (mounted) setState(() {});
    }
  }

  @override
  Widget build(BuildContext context) {
    for (final entry in _shells.entries) {
      entry.value.visible = _page == _Page.tasks && entry.key == _selected;
    }
    final width = MediaQuery.sizeOf(context).width;
    final inChat = _page == _Page.chat;
    final switchProject = !mobile && widget.panel.onChangeProject != null;
    final projectName = widget.panel.projectName?.trim() ?? '';
    final compact = mobile && width < 750;
    final focusChat = compact && inChat && _detail;
    return Scaffold(
      body: SafeArea(
        child: Column(
          children: [
            if (!focusChat) ...[
              SizedBox(
                height: mobile ? 52 : 62,
                child: Row(
                  children: [
                    SizedBox(width: mobile ? 15 : 20),
                    Container(
                      width: 31,
                      height: 31,
                      decoration: BoxDecoration(color: teal, borderRadius: BorderRadius.circular(9)),
                      child: const Icon(Icons.account_tree_outlined, color: Colors.white, size: 19),
                    ),
                    const SizedBox(width: 10),
                    ConstrainedBox(
                      constraints: BoxConstraints(maxWidth: mobile ? (width - 164).clamp(52, 190) : 138),
                      child: FittedBox(
                        fit: BoxFit.scaleDown,
                        alignment: Alignment.centerLeft,
                        child: const Text(
                          'Agent Bridge',
                          style: TextStyle(fontWeight: FontWeight.w700, fontSize: 17.5, letterSpacing: -0.5),
                        ),
                      ),
                    ),
                    if (!mobile) ...[
                      SizedBox(width: width < 960 ? 15 : 34),
                      _tab(_Page.chat, Icons.forum_outlined, '聊天'),
                      _tab(_Page.tasks, Icons.view_sidebar_outlined, '任务与终端'),
                      _tab(_Page.usage, Icons.query_stats_rounded, '用量与效率'),
                      _tab(_Page.access, Icons.devices_outlined, '设备与授权'),
                    ],
                    const Spacer(),
                    if (switchProject)
                      if (width >= 1060)
                        Tooltip(
                          message: '切换项目',
                          child: TextButton.icon(
                            onPressed: widget.panel.onChangeProject,
                            icon: const Icon(Icons.folder_open_rounded, size: 17),
                            style: TextButton.styleFrom(foregroundColor: muted),
                            label: ConstrainedBox(
                              constraints: const BoxConstraints(maxWidth: 125),
                              child: Text(
                                projectName.isEmpty ? '切换项目' : projectName,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: const TextStyle(fontSize: 13),
                              ),
                            ),
                          ),
                        )
                      else
                        IconButton(
                          tooltip: '切换项目',
                          icon: const Icon(Icons.folder_open_rounded, size: 19, color: muted),
                          onPressed: widget.panel.onChangeProject,
                        ),
                    if (_page != _Page.access) ...[
                      if (!mobile && width >= (switchProject ? 1160 : 940)) ...[
                        Icon(
                          Icons.circle,
                          color: _error != null
                              ? red
                              : _loading && _usage == null && _inbox == null
                              ? muted
                              : teal,
                          size: 7,
                        ),
                        const SizedBox(width: 7),
                        Text(
                          _error != null
                              ? '连接异常'
                              : _usage == null && _inbox == null
                              ? '正在连接'
                              : '本机实时更新',
                          style: const TextStyle(color: muted, fontSize: 12),
                        ),
                        const SizedBox(width: 6),
                      ],
                      IconButton(
                        onPressed: () => _snapshot(force: true),
                        tooltip: '刷新',
                        icon: const Icon(Icons.refresh, size: 19, color: muted),
                      ),
                    ],
                    if (mobile)
                      IconButton(
                        tooltip: '断开设备',
                        icon: const Icon(Icons.link_off_rounded, color: muted, size: 20),
                        onPressed: _disconnect,
                      ),
                    const SizedBox(width: 8),
                  ],
                ),
              ),
              const Divider(height: 1),
            ],
            if (_error != null)
              Container(
                width: double.infinity,
                color: canvas,
                padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 8),
                child: Text(
                  mobile ? _error! : '无法刷新，$_error',
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: const TextStyle(color: red),
                ),
              ),
            Expanded(
              child: Stack(
                fit: StackFit.expand,
                children: [
                  if (_inbox != null)
                    Offstage(
                      offstage: !inChat,
                      child: TickerMode(
                        enabled: inChat,
                        child: InboxView(
                          data: _inbox!,
                          call: widget.panel.call,
                          mobile: mobile,
                          refresh: () => _snapshot(force: true),
                          enabled: _error == null,
                          access: () => _go(_Page.access),
                          onDetail: (value) => setState(() => _detail = value),
                        ),
                      ),
                    ),
                  if (!inChat || _inbox == null) _body(),
                ],
              ),
            ),
          ],
        ),
      ),
      bottomNavigationBar: mobile && !focusChat && MediaQuery.viewInsetsOf(context).bottom == 0
          ? NavigationBar(
              backgroundColor: Colors.white,
              indicatorColor: tint,
              height: 64,
              selectedIndex: inChat ? 0 : 1,
              onDestinationSelected: (index) => _go(index == 0 ? _Page.chat : _Page.usage),
              destinations: const [
                NavigationDestination(
                  icon: Icon(Icons.forum_outlined),
                  selectedIcon: Icon(Icons.forum_rounded, color: teal),
                  label: '聊天',
                ),
                NavigationDestination(
                  icon: Icon(Icons.query_stats_rounded),
                  selectedIcon: Icon(Icons.query_stats_rounded, color: teal),
                  label: '用量与效率',
                ),
              ],
            )
          : null,
    );
  }

  Future<void> _disconnect() async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('断开设备？'),
        content: const Text('此设备将退出，重新连接需要再次配对。'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context), child: const Text('取消')),
          FilledButton(onPressed: () => Navigator.pop(context, true), child: const Text('确认断开')),
        ],
      ),
    );
    if (confirmed != true || !mounted) return;
    try {
      await widget.panel.call('disconnect');
    } catch (_) {
      _notify('未能断开，请检查连接或在桌面端撤销授权。');
    }
  }

  Widget _tab(_Page page, IconData icon, String label) {
    final selected = page == _page;
    return TextButton.icon(
      onPressed: () => _go(page),
      icon: Icon(icon, size: 17),
      label: Text(label),
      style: TextButton.styleFrom(
        foregroundColor: selected ? teal : muted,
        backgroundColor: selected ? tint : Colors.transparent,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8)),
      ),
    );
  }

  Widget _body() {
    if (_page == _Page.access && !mobile) return AccessView(call: widget.panel.call);
    if (_page == _Page.chat || _usage == null) {
      return Center(
        child: _error == null
            ? const CircularProgressIndicator()
            : OutlinedButton(onPressed: _snapshot, child: const Text('重试连接')),
      );
    }
    if (_page == _Page.usage || mobile) return widget.panel.usage(_usage!);
    if (_tasks.isEmpty) {
      return const Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.folder_open_rounded, size: 38, color: muted),
            SizedBox(height: 12),
            Text('此项目还没有 Bridge 任务', style: TextStyle(fontWeight: FontWeight.w600, fontSize: 17)),
            SizedBox(height: 6),
            Text('任务启动后会在这里显示进度和独立终端入口。', style: TextStyle(color: muted)),
          ],
        ),
      );
    }
    final task = _tasks.firstWhere((t) => t.id == _selected);
    final shell = _shells[task.id];
    return Row(
      children: [
        SizedBox(
          width: MediaQuery.sizeOf(context).width < 940 ? 220 : 266,
          child: TaskList(
            tasks: _tasks,
            selected: task,
            shells: _shells.keys.toSet(),
            select: (t) => setState(() => _selected = t.id),
          ),
        ),
        const VerticalDivider(width: 1),
        Expanded(
          child: LayoutBuilder(
            builder: (context, bounds) {
              final maxHeight = (bounds.maxHeight - 205).clamp(112.0, double.infinity);
              final height = _height.clamp(112.0, maxHeight);
              return Column(
                children: [
                  Expanded(child: ActivityLog(task)),
                  if (shell == null) ...[
                    const Divider(height: 1),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 16),
                      child: Row(
                        children: [
                          const Expanded(
                            child: Text(
                              '在当前工作区运行本机命令，独立于 Agent 进程。',
                              style: TextStyle(color: muted, fontSize: 12),
                            ),
                          ),
                          const SizedBox(width: 12),
                          FilledButton.icon(
                            onPressed: _busy.contains(task.id) || _error != null ? null : () => _open(task),
                            icon: const Icon(Icons.terminal, size: 17),
                            label: const Text('打开独立终端'),
                          ),
                        ],
                      ),
                    ),
                  ] else ...[
                    if (!shell.collapsed)
                      MouseRegion(
                        cursor: SystemMouseCursors.resizeUpDown,
                        child: GestureDetector(
                          behavior: HitTestBehavior.opaque,
                          onVerticalDragUpdate: (event) =>
                              setState(() => _height = (height - event.delta.dy).clamp(112.0, maxHeight)),
                          child: Center(
                            child: Container(
                              width: 36,
                              height: 3,
                              margin: const EdgeInsets.symmetric(vertical: 4),
                              decoration: BoxDecoration(color: line, borderRadius: BorderRadius.circular(2)),
                            ),
                          ),
                        ),
                      ),
                    SizedBox(
                      height: shell.collapsed ? null : height,
                      child: ShellPane(
                        key: ValueKey(shell.id),
                        shell: shell,
                        source: task,
                        tasks: _error == null ? _tasks : const [],
                        toggle: () => setState(() => shell.collapsed = !shell.collapsed),
                        close: () => _close(task),
                      ),
                    ),
                  ],
                ],
              );
            },
          ),
        ),
      ],
    );
  }
}
