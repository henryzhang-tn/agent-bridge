import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:xterm/xterm.dart';
import 'task.dart';

/// One terminal emulator for the lifetime of a PTY, independent of its view.
class TaskShell {
  TaskShell(this.id, this.call, this.notify, this.refresh) {
    terminal.onOutput = (text) {
      if (utf8.encode(text).length > 16384) {
        notify('单次输入不能超过 16 KiB，请分段粘贴。');
        return;
      }
      _send('write', {'text': text});
    };
    terminal.onResize = (cols, rows, _, _) {
      if (cols > 0 && rows > 0) {
        _send('resize', {'cols': cols, 'rows': rows});
      }
    };
    _read();
  }

  final String id;
  final Call call;
  final ValueChanged<String> notify;
  final VoidCallback refresh;
  final terminal = Terminal(
    maxLines: 2500,
    platform: TerminalTargetPlatform.macos,
  );
  final controller = TerminalController();
  Timer? _timer;
  int _offset = 0;
  bool _disposed = false;
  bool visible = true;
  bool ended = false;
  bool disconnected = false;
  bool collapsed = false;

  Future<void> _send(String op, Json data) async {
    if (_disposed || ended || disconnected) return;
    try {
      await call(op, {'shell': id, ...data});
    } catch (e) {
      if (!_disposed) notify('终端请求失败 · $e');
    }
  }

  Future<void> _read() async {
    try {
      final result = await call('read', {'shell': id, 'offset': _offset});
      if (_disposed) return;
      if (disconnected) {
        disconnected = false;
        refresh();
      }
      _offset = result['offset'];
      if (result['truncated'] == true) {
        terminal.write('\r\n[部分输出超出缓冲区]\r\n');
      }
      if (result['output'] != '') terminal.write(result['output']);
      if (result['closed'] == true) {
        ended = true;
        refresh();
        return;
      }
      _timer = Timer(
        Duration(milliseconds: visible && !collapsed ? 55 : 500),
        _read,
      );
    } catch (e) {
      if (_disposed) return;
      // A read timeout is not proof that the shell exited. Stop forwarding
      // keystrokes until output returns and keep the close confirmation.
      if (!disconnected) {
        disconnected = true;
        refresh();
        notify('读取终端失败 · $e');
      }
      _timer = Timer(const Duration(seconds: 2), _read);
    }
  }

  void dispose() {
    _disposed = true;
    _timer?.cancel();
    terminal.onOutput = null;
    terminal.onResize = null;
    controller.dispose();
  }
}

class ShellPane extends StatelessWidget {
  const ShellPane({
    super.key,
    required this.shell,
    required this.source,
    required this.tasks,
    required this.toggle,
    required this.close,
  });
  final TaskShell shell;
  final Task source;
  final List<Task> tasks;
  final VoidCallback toggle;
  final VoidCallback close;

  Future<void> _share(BuildContext context) async {
    final range = shell.controller.selection;
    if (range == null) return;
    final text = shell.terminal.buffer.getText(range);
    if (text.trim().isEmpty || text.length > 1600) {
      shell.notify('请选择 1 至 1600 个字符，不能全是空白。');
      return;
    }
    final recipients = tasks
        .where(
          (task) =>
              task.sendable &&
              (task.id == source.id ||
                  (source.goalId.isNotEmpty && task.goalId == source.goalId)),
        )
        .toList();
    final target = await showDialog<Task>(
      context: context,
      builder: (_) => _ShareDialog(recipients: recipients, text: text),
    );
    if (target == null || !context.mounted) return;
    try {
      final result = await shell.call('share', {
        'shell': shell.id,
        'source': source.id,
        'text': text,
        'id': target.id,
      });
      if (!context.mounted) return;
      shell.controller.clearSelection();
      shell.notify(
        result['status'] == 'queued'
            ? '选区已排队，等待 ${target.agent} 接收。执行结束后可能无法送达。'
            : '发送状态 · ${result["status"]}',
      );
    } catch (e) {
      if (context.mounted) shell.notify('发送失败 · $e');
    }
  }

  @override
  Widget build(BuildContext context) {
    final collapsed = shell.collapsed;
    return ColoredBox(
      color: const Color(0xff262a29),
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 3, 8, 3),
            child: Row(
              children: [
                const Icon(Icons.terminal, color: Color(0xff9ed7c7), size: 18),
                const SizedBox(width: 9),
                const Text(
                  '独立终端',
                  style: TextStyle(
                    color: Colors.white,
                    fontWeight: FontWeight.w600,
                    fontSize: 13,
                  ),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Text(
                    shell.disconnected
                        ? '读取中断，正在重试'
                        : shell.ended
                        ? '已退出'
                        : collapsed
                        ? '后台运行中'
                        : '本机权限  ·  默认不共享',
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: const TextStyle(
                      fontSize: 12,
                      color: Color(0xffbbc4c0),
                    ),
                  ),
                ),
                if (!collapsed)
                  ListenableBuilder(
                    listenable: shell.controller,
                    builder: (context, _) => Tooltip(
                      message: '仅发送选中的文本，需另行确认接收方',
                      child: TextButton.icon(
                        onPressed:
                            !shell.disconnected &&
                                shell.controller.selection != null
                            ? () => _share(context)
                            : null,
                        icon: const Icon(Icons.send_outlined, size: 15),
                        style: TextButton.styleFrom(
                          foregroundColor: const Color(0xff9ed7c7),
                          disabledForegroundColor: const Color(0xff969e9b),
                          textStyle: const TextStyle(fontSize: 12),
                        ),
                        label: const Text('发送选区'),
                      ),
                    ),
                  ),
                IconButton(
                  tooltip: collapsed ? '展开终端' : '收起终端',
                  onPressed: toggle,
                  color: Colors.white,
                  icon: Icon(
                    collapsed ? Icons.expand_less : Icons.expand_more,
                    size: 20,
                  ),
                ),
                IconButton(
                  tooltip: '关闭终端',
                  onPressed: close,
                  color: Colors.white,
                  icon: const Icon(Icons.close, size: 18),
                ),
              ],
            ),
          ),
          if (!collapsed)
            Expanded(
              child: TerminalView(
                shell.terminal,
                key: ValueKey(shell.id),
                controller: shell.controller,
                autofocus: true,
                readOnly: shell.ended || shell.disconnected,
                textStyle: const TerminalStyle(
                  fontFamily: mono,
                  fontSize: 13,
                  height: 1.4,
                ),
                padding: const EdgeInsets.all(12),
                theme: _theme,
              ),
            ),
        ],
      ),
    );
  }
}

class _ShareDialog extends StatefulWidget {
  const _ShareDialog({required this.recipients, required this.text});
  final List<Task> recipients;
  final String text;

  @override
  State<_ShareDialog> createState() => _ShareDialogState();
}

class _ShareDialogState extends State<_ShareDialog> {
  Task? target;
  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      title: const Text('发送终端选区'),
      scrollable: true,
      content: SizedBox(
        width: 500,
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisSize: MainAxisSize.min,
          children: [
            if (widget.recipients.isEmpty)
              const Text('当前范围内没有可接收选区的 Agent。', style: TextStyle(color: muted))
            else
              DropdownButtonFormField<Task>(
                isExpanded: true,
                decoration: const InputDecoration(
                  labelText: '接收方',
                  hintText: '选择运行中的 Agent',
                  border: OutlineInputBorder(),
                ),
                items: [
                  for (final recipient in widget.recipients)
                    DropdownMenuItem(
                      value: recipient,
                      child: Text(
                        '${recipient.agent}  ·  ${recipient.title}',
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                ],
                onChanged: (value) => setState(() => target = value),
              ),
            const SizedBox(height: 12),
            if (target != null) ...[
              Text('目标任务   ${target!.title}  ·  ${target!.agent}'),
              Text(
                '推理目的地   ${target!.endpoint}',
                style: const TextStyle(fontWeight: FontWeight.w600),
              ),
              const SizedBox(height: 10),
            ],
            Text(
              '仅发送以下 ${widget.text.length} 个字符，请先检查是否包含密钥或隐私。',
              style: const TextStyle(fontSize: 13),
            ),
            const SizedBox(height: 8),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: BoxDecoration(
                color: canvas,
                borderRadius: BorderRadius.circular(8),
              ),
              child: SelectableText(
                widget.text,
                style: const TextStyle(fontFamily: mono, fontSize: 12),
              ),
            ),
            const SizedBox(height: 10),
            const Text(
              '仅支持任务范围内运行中的 Codex 和混合模式下的 Z Code。Z Code 在当前提示结束后读取，排队不保证送达。',
              style: TextStyle(fontSize: 12, color: muted),
            ),
          ],
        ),
      ),
      actions: [
        TextButton(
          onPressed: () => Navigator.pop(context),
          child: const Text('取消'),
        ),
        FilledButton(
          onPressed: target == null
              ? null
              : () => Navigator.pop(context, target),
          child: const Text('确认发送'),
        ),
      ],
    );
  }
}

// Preserve ANSI output distinctions for commands such as git diff.
const _theme = TerminalTheme(
  cursor: Color(0xff9ed7c7),
  selection: Color(0x99639587),
  foreground: Color(0xffe8edea),
  background: Color(0xff191c1b),
  black: Color(0xff191c1b),
  red: Color(0xffe69797),
  green: Color(0xff94ccb0),
  yellow: Color(0xffdcc598),
  blue: Color(0xff9ebacf),
  magenta: Color(0xffc5adc4),
  cyan: Color(0xff97ccc9),
  white: Color(0xffe8edea),
  brightBlack: Color(0xff88938e),
  brightRed: Color(0xfff3b2ad),
  brightGreen: Color(0xffb5e2c6),
  brightYellow: Color(0xffe9d8b6),
  brightBlue: Color(0xffbcd4e3),
  brightMagenta: Color(0xffdfcadd),
  brightCyan: Color(0xffbae2de),
  brightWhite: Colors.white,
  searchHitBackground: Color(0xffe9d8b6),
  searchHitBackgroundCurrent: Color(0xff9ed7c7),
  searchHitForeground: Color(0xff191c1b),
);
