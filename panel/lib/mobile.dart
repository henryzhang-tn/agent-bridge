import 'dart:async';
import 'dart:convert';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:http/http.dart' as http;
import 'dashboard.dart';
import 'usage_view.dart';
import 'task.dart';

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  final font = await http.readBytes(Uri.base.resolve('/NotoSansSC.ttf'));
  // Flutter uses Roboto for some Material overlays regardless of the
  // inherited TextTheme. Resolve those glyphs locally before the first frame.
  for (final family in ['Noto Sans SC', 'Roboto']) {
    final loader = FontLoader(family)
      ..addFont(Future.value(ByteData.sublistView(font)));
    await loader.load();
  }
  runApp(const MobileConnection());
}

/// Keep device credentials in memory only. A tab reload requires a new code.
/// A network interruption leaves the token in memory for automatic resync.
class MobileConnection extends StatefulWidget {
  const MobileConnection({super.key});
  @override
  State<MobileConnection> createState() => _Connection();
}

class _Connection extends State<MobileConnection> {
  final code = TextEditingController();
  final name = TextEditingController(text: '我的手机');
  String? token, error;
  bool pending = false;
  @override
  void dispose() {
    code.dispose();
    name.dispose();
    super.dispose();
  }

  Future<Json> post(String path, Json params, {String? bearer}) async {
    if (Uri.base.scheme != 'https') throw StateError('请使用 HTTPS');
    final response = await http
        .post(
          Uri.base.resolve(path),
          headers: {
            'content-type': 'application/json',
            if (bearer != null) 'authorization': 'Bearer $bearer',
          },
          body: utf8.encode(jsonEncode(params)),
        )
        .timeout(const Duration(seconds: 12));
    if (response.statusCode == 401 && token == bearer && mounted) {
      setState(() {
        token = null;
        error = '授权已撤销或已到期，请重新配对。';
      });
    }
    if (response.statusCode != 200) throw StateError('无法完成请求');
    return jsonDecode(utf8.decode(response.bodyBytes)) as Json;
  }

  Future<dynamic> rpc(String method, [Json params = const {}]) async {
    final key = token;
    if (key == null) throw StateError('设备未连接');
    try {
      final data = await post('/rpc', {
        'method': method,
        'params': params,
      }, bearer: key);
      if (key != token) throw StateError('连接已断开');
      return data['result'];
    } finally {
      if (method == 'disconnect' && token == key && mounted) {
        setState(() {
          token = null;
          error = null;
        });
      }
    }
  }

  Future<void> pair() async {
    if (pending) return;
    if (name.text.trim().isEmpty || code.text.trim().isEmpty) {
      setState(() => error = '请输入设备名称和电脑上显示的配对码。');
      return;
    }
    setState(() {
      pending = true;
      error = null;
    });
    try {
      final result = await post('/pair', {
        'code': code.text.trim(),
        'name': name.text.trim(),
      });
      if (mounted) {
        setState(() {
          token = result['token'];
          code.clear();
        });
      }
    } on Object {
      if (mounted) setState(() => error = '连接失败。请核对本机网络与配对码，或从电脑获取新码。');
    } finally {
      if (mounted) setState(() => pending = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (token != null) {
      return BridgePanel(
        mobileClient: true,
        call: rpc,
        disposeClient: () {},
        usage: (data) => UsageView(data: data),
      );
    }
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      title: 'Agent Bridge',
      theme: panelTheme(mobileClient: true),
      home: Scaffold(
        backgroundColor: canvas,
        body: SafeArea(
          child: Center(
            child: SingleChildScrollView(
              padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 36),
              child: ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 400),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    const Row(
                      children: [
                        Icon(Icons.hub_outlined, size: 26, color: teal),
                        SizedBox(width: 10),
                        Text(
                          'Agent Bridge',
                          style: TextStyle(
                            fontSize: 18,
                            fontWeight: FontWeight.w700,
                            color: ink,
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 36),
                    const Text(
                      '连接到电脑',
                      style: TextStyle(
                        fontSize: 27,
                        color: ink,
                        fontWeight: FontWeight.w700,
                      ),
                    ),
                    const SizedBox(height: 10),
                    const Text(
                      '请核对电脑上的地址与证书。配对后可查看已授权的会话和用量，并向指定 Bot 发送消息。',
                      style: TextStyle(color: muted, height: 1.65),
                    ),
                    const SizedBox(height: 24),
                    TextField(
                      controller: name,
                      maxLength: 40,
                      decoration: const InputDecoration(
                        labelText: '设备名称',
                        counterText: '',
                        filled: true,
                        fillColor: Colors.white,
                        border: OutlineInputBorder(),
                      ),
                    ),
                    const SizedBox(height: 18),
                    TextField(
                      controller: code,
                      enableSuggestions: false,
                      autocorrect: false,
                      obscureText: true,
                      onSubmitted: (_) => pair(),
                      decoration: const InputDecoration(
                        labelText: '一次性配对码',
                        filled: true,
                        fillColor: Colors.white,
                        border: OutlineInputBorder(),
                      ),
                    ),
                    if (error != null)
                      Padding(
                        padding: const EdgeInsets.only(top: 12),
                        child: Text(error!, style: const TextStyle(color: red)),
                      ),
                    const SizedBox(height: 22),
                    FilledButton(
                      style: FilledButton.styleFrom(
                        backgroundColor: teal,
                        minimumSize: const Size(0, 50),
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(12),
                        ),
                      ),
                      onPressed: pending ? null : pair,
                      child: Text(pending ? '正在连接…' : '配对并打开会话'),
                    ),
                    const SizedBox(height: 16),
                    const Text(
                      '配对码 3 分钟内有效。刷新页面需重新配对。',
                      style: TextStyle(fontSize: 12, color: muted),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
