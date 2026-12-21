import 'dart:async';
import 'dart:convert';
import 'dart:io';

class LaunchFailure implements Exception {
  const LaunchFailure(this.message);
  final String message;
}

String canonicalProject(String path) {
  const invalid = LaunchFailure('无法访问项目文件夹，请检查目录和读取权限后重新选择。');
  if (!path.startsWith('/') || path.contains('\x00')) throw invalid;
  try {
    final directory = Directory(path);
    if (!directory.existsSync()) throw invalid;
    return directory.resolveSymbolicLinksSync();
  } on FileSystemException {
    throw invalid;
  }
}

/// Finder may set the working directory to /. Resolve resources relative to
/// the running executable only. A broken bundle never falls back to PATH.
({String node, String script}) resolveRuntime(Map<String, String> env, {String? executable}) {
  const invalid = LaunchFailure('本机服务文件缺失或不可执行，请重新安装 Agent Bridge。');
  final binary = File(executable ?? Platform.resolvedExecutable);
  if (!binary.isAbsolute) throw invalid;
  final root = '${binary.parent.parent.path}/Resources/bridge';
  final bundled =
      binary.parent.path.endsWith('/Contents/MacOS') &&
      FileSystemEntity.typeSync(root, followLinks: false) != FileSystemEntityType.notFound;
  String resolve(String? path, {bool program = false}) {
    if (path == null || !path.startsWith('/') || path.contains('\x00')) throw invalid;
    try {
      final file = File(path);
      final resolved = file.resolveSymbolicLinksSync();
      final stat = file.statSync();
      if ((bundled && resolved != path) ||
          stat.type != FileSystemEntityType.file ||
          (program && stat.mode & 0x49 == 0)) {
        throw invalid;
      }
      return resolved;
    } on FileSystemException {
      throw invalid;
    }
  }

  return (
    node: resolve(bundled ? '$root/node/bin/node' : env['BRIDGE_PANEL_NODE'], program: true),
    script: resolve(bundled ? '$root/plugins/agent-bridge/scripts/panel-server.mjs' : env['BRIDGE_PANEL_SERVER']),
  );
}

/// Desktop controls stay on a private pipe, even after pairing mobile devices.
class BridgeClient {
  BridgeClient(List<String> args, {Map<String, String>? environment, String? executable}) {
    _ready = _start({
      ...environment ?? Platform.environment,
      if (args.contains('--demo')) 'BRIDGE_PANEL_DEMO': '1',
    }, executable);
    // Starting the app outside the launcher is a recoverable UI error.
    _ready.ignore();
  }

  late final Future<void> _ready;
  Process? _child;
  final _pending = <int, Completer<dynamic>>{};
  int _next = 0;
  bool _closed = false;

  Future<void> _start(Map<String, String> env, String? executable) async {
    final project = canonicalProject(env['BRIDGE_PANEL_PROJECT'] ?? '');
    final runtime = resolveRuntime(env, executable: executable);
    if (env['HOME']?.startsWith('/') != true) {
      throw const LaunchFailure('无法访问本机用户目录，请检查启动环境。');
    }
    for (final key in const ['AGENT_BRIDGE_CHAT_BOTS', 'AGENT_BRIDGE_MOBILE_CERT', 'AGENT_BRIDGE_MOBILE_KEY']) {
      if (env.containsKey(key) && !env[key]!.startsWith('/')) {
        throw const LaunchFailure('请为 Bot 配置和设备证书使用绝对路径。');
      }
    }
    try {
      // Trigger an actual directory read without enumerating the full tree.
      await Directory(project).list(followLinks: false).isEmpty;
    } on FileSystemException {
      throw const LaunchFailure('无法读取项目文件夹，请检查目录权限。');
    }
    if (_closed) return;
    final process = await Process.start(
      runtime.node,
      [runtime.script, project],
      workingDirectory: File(runtime.script).parent.path,
      includeParentEnvironment: false,
      environment: {
        'HOME': env['HOME'] ?? '',
        for (final key in const [
          'BRIDGE_PANEL_DEMO',
          'AGENT_BRIDGE_MOBILE_HOST',
          'AGENT_BRIDGE_MOBILE_CERT',
          'AGENT_BRIDGE_MOBILE_KEY',
          'AGENT_BRIDGE_CHAT_BOTS',
        ])
          if (env[key] != null) key: env[key]!,
        'PATH': '/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin',
      },
    );
    _child = process;
    if (_closed) {
      await process.stdin.close();
      return;
    }
    process.stdin.done.catchError((Object _) => _stop());
    process.stderr.drain<void>();
    process.stdout
        .transform(utf8.decoder)
        .transform(const LineSplitter())
        .listen(
          (line) {
            try {
              final message = jsonDecode(line) as Map<String, dynamic>;
              final pending = _pending.remove(message['seq']);
              if (message['error'] != null) {
                pending?.completeError(StateError(message['error']));
              } else {
                pending?.complete(message['result']);
              }
            } on Object {
              _stop();
            }
          },
          onDone: _stop,
          onError: (Object _) => _stop(),
        );
  }

  Future<dynamic> call(String op, [Map<String, dynamic> params = const {}]) async {
    await _ready;
    if (_closed) throw StateError('本地服务已断开，请重新启动面板');
    final seq = ++_next;
    final request = _pending[seq] = Completer<dynamic>();
    try {
      _child!.stdin.writeln(jsonEncode({'seq': seq, 'op': op, 'params': params}));
      return await request.future.timeout(const Duration(seconds: 15));
    } finally {
      _pending.remove(seq);
    }
  }

  void _stop() {
    if (_closed) return;
    _closed = true;
    for (final request in _pending.values) {
      request.completeError(StateError('本地面板已关闭'));
    }
    _pending.clear();
    _child?.stdin.close().ignore();
  }

  void dispose() => _stop();
}
