import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'bridge_client.dart';
import 'dashboard.dart';
import 'task.dart';
import 'usage_view.dart';

const projectChannel = MethodChannel('agent_bridge/project');
typedef PanelSession = ({Call call, VoidCallback dispose});

Future<PanelSession> connectDesktop(Map<String, String> environment) async {
  final client = BridgeClient(const [], environment: environment);
  try {
    // Check the private pipe without starting pairing or reading any history.
    final status = await client.call('hubStatus');
    if (status is! Json || status['running'] is! bool) {
      throw const LaunchFailure('本机服务版本不兼容，请重新安装 Agent Bridge。');
    }
    return (call: client.call, dispose: client.dispose);
  } on Object {
    client.dispose();
    rethrow;
  }
}

class ProjectLauncher extends StatefulWidget {
  const ProjectLauncher({super.key, required this.environment, this.connect = connectDesktop});
  final Map<String, String> environment;
  final Future<PanelSession> Function(Map<String, String>) connect;

  @override
  State<ProjectLauncher> createState() => _ProjectLauncherState();
}

class _ProjectLauncherState extends State<ProjectLauncher> {
  PanelSession? _session;
  String? _name, _error;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    final project = widget.environment['BRIDGE_PANEL_PROJECT'];
    if (project != null) _open(project);
  }

  Future<void> _open([String? initialProject]) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final chosen = initialProject ?? await projectChannel.invokeMethod<String>('chooseDirectory');
      if (chosen == null || !mounted) return;
      final project = canonicalProject(chosen);
      final session = await widget.connect({
        ...widget.environment,
        'BRIDGE_PANEL_PROJECT': project,
        // A manual selection must not inherit the previous synthetic session.
        if (initialProject == null) 'BRIDGE_PANEL_DEMO': '0',
      });
      if (!mounted) {
        session.dispose();
        return;
      }
      _name = project == '/' ? project : project.split('/').last;
      _session = session;
    } on LaunchFailure catch (error) {
      _error = error.message;
    } on PlatformException {
      _error = '无法打开目录选择器，请重新尝试。';
    } on Object {
      _error = '无法启动本机服务，请检查安装文件和 Bot 配置后重试。';
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _changeProject() async {
    if (_busy) return;
    _busy = true;
    try {
      if (await projectChannel.invokeMethod<bool>('confirmChange') == true && mounted) {
        // Removing BridgePanel disposes its timers, terminals and private pipe.
        setState(() => _session = null);
      }
    } finally {
      _busy = false;
    }
  }

  @override
  Widget build(BuildContext context) {
    final session = _session;
    if (session != null) {
      return BridgePanel(
        call: session.call,
        disposeClient: session.dispose,
        projectName: _name,
        onChangeProject: _changeProject,
        usage: (data) => UsageView(data: data),
      );
    }
    return MaterialApp(
      title: 'Agent Bridge',
      debugShowCheckedModeBanner: false,
      theme: panelTheme(mobileClient: false),
      home: Scaffold(
        backgroundColor: canvas,
        body: Center(
          child: SingleChildScrollView(
            padding: const EdgeInsets.all(28),
            child: Container(
              width: 424,
              padding: const EdgeInsets.symmetric(horizontal: 40, vertical: 36),
              decoration: BoxDecoration(
                color: Colors.white,
                border: Border.all(color: line),
                borderRadius: BorderRadius.circular(22),
                boxShadow: const [BoxShadow(color: Color(0x080f3028), blurRadius: 32, offset: Offset(0, 8))],
              ),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(
                    children: [
                      Container(
                        width: 38,
                        height: 38,
                        decoration: BoxDecoration(color: teal, borderRadius: BorderRadius.circular(11)),
                        child: const Icon(Icons.account_tree_outlined, size: 22, color: Colors.white),
                      ),
                      const SizedBox(width: 12),
                      const Text(
                        'Agent Bridge',
                        style: TextStyle(color: ink, fontSize: 19, fontWeight: FontWeight.w700),
                      ),
                    ],
                  ),
                  const SizedBox(height: 32),
                  const Text(
                    '打开本地项目',
                    style: TextStyle(fontSize: 25, fontWeight: FontWeight.w600, color: ink),
                  ),
                  const SizedBox(height: 8),
                  const Text('在同一处查看对话、任务进度和用量。', style: TextStyle(fontSize: 14, color: muted)),
                  if (_error != null) ...[
                    const SizedBox(height: 16),
                    Semantics(
                      liveRegion: true,
                      child: Text(_error!, style: const TextStyle(color: red, height: 1.5)),
                    ),
                  ],
                  const SizedBox(height: 28),
                  FilledButton.icon(
                    onPressed: _busy ? null : _open,
                    style: FilledButton.styleFrom(minimumSize: const Size(0, 46)),
                    icon: _busy
                        ? const SizedBox.square(dimension: 16, child: CircularProgressIndicator(strokeWidth: 2))
                        : const Icon(Icons.folder_open_rounded, size: 20),
                    label: Text(_busy ? '正在打开…' : '选择项目文件夹'),
                  ),
                  const SizedBox(height: 18),
                  const Row(
                    mainAxisAlignment: MainAxisAlignment.center,
                    children: [
                      Icon(Icons.lock_outline_rounded, color: muted, size: 14),
                      SizedBox(width: 6),
                      Text('默认仅本机访问，手机连接需单独开启。', style: TextStyle(fontSize: 12, color: muted)),
                    ],
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
