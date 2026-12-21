import 'package:bridge_panel/dashboard.dart';
import 'package:bridge_panel/task.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

Json bot(String id, String name) => {
  'id': id,
  'name': name,
  'platform': 'Codex',
  'canSend': true,
  'group': 'text',
  'endpoint': 'https://$id.invalid/chat/completions',
};
Json room(String id, List<String> bots) => {
  'id': id,
  'bots': bots,
  'platform': 'Codex',
  'status': 'running',
  'title': '会话$id',
  'updatedAt': 10,
  'contextByBot': {'b': '只给乙的上下文', 'a': '只给甲的上下文'},
  'version': 'v1',
  'messages': [
    {
      'id': 'one',
      'from': 'a',
      'role': 'assistant',
      'text': '**摘要**\n\n原始内容\n```js\nconst a=10;\n```',
      'at': 1,
    },
  ],
  'tasks': [
    {
      'id': 'job',
      'phase': 'tools',
      'artifacts': ['src/lib.dart'],
      'tokens': 23,
      'events': [
        {'at': 2, 'phase': 'starting'},
      ],
    },
  ],
};

class MockHost {
  final chats = [
    room('alpha', ['a', 'b'])..['autoPeer'] = true,
    room('history', [])..['status'] = 'readonly',
  ];
  final calls = <(String, Json)>[];
  bool running = false, enabled = false, disconnected = false;
  List<Json> requests(String op) => [
    for (final c in calls)
      if (c.$1 == op) c.$2,
  ];
  Future<dynamic> call(String op, [Json p = const {}]) async {
    calls.add((op, p));
    switch (op) {
      case 'inbox':
        if (disconnected) throw StateError('offline');
        return {
          'conversations': chats,
          'bots': [bot('a', '甲'), bot('b', '乙')],
        };
      case 'mobileUsage':
        return <String, dynamic>{};
      case 'createChat':
        chats.add(room('new', List<String>.from(p['bots']))..['title'] = p['title']);
        return {'id': 'new'};
      case 'disablePeer':
        chats.first['autoPeer'] = false;
        return {};
      case 'sendChat':
        return {'status': 'queued'};
      case 'saveArchive':
        return {'id': 'archive-example'};
      case 'authorize':
        enabled = p['enabled'];
        return {};
      case 'sources':
        return {
          'sources': [
            {'id': 'c1', 'title': '可选记录', 'platform': 'Codex', 'enabled': enabled},
            {'id': 'disabled', 'platform': 'Z Code', 'title': '不可用', 'disabled': true},
          ],
        };
      case 'hubStart':
        running = true;
      case 'hubStop':
        running = false;
      case 'hubStatus':
        break;
      default:
        throw StateError('Unexpected $op');
    }
    return {
      'running': running,
      'url': 'https://device.invalid',
      'code': '654321',
      'expiresAt': DateTime.now().millisecondsSinceEpoch + 180000,
      'selfSigned': true,
      'fingerprint': 'FAKE-TEST',
    };
  }

  Future<void> boot(WidgetTester tester, {int width = 1150, bool mobile = false}) async {
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = Size(width.toDouble(), 730);
    addTearDown(tester.view.reset);
    await tester.pumpWidget(
      BridgePanel(call: call, disposeClient: () {}, mobileClient: mobile, usage: (_) => const Text('用量数据')),
    );
    await tester.pumpAndSettle();
  }
}

Finder draft() => find.byKey(const ValueKey('message-draft'));
Future<void> click(WidgetTester t, Finder target) async {
  await t.ensureVisible(target.first);
  await t.tap(target.first);
  await t.pumpAndSettle();
}

Future<void> end(WidgetTester t) => t.pumpWidget(const SizedBox());
void main() {
  test('phone overlays and navigation use the bundled Chinese font', () {
    final theme = panelTheme(mobileClient: true);
    const family = 'Noto Sans SC';
    expect(theme.dialogTheme.titleTextStyle?.fontFamily, family);
    expect(theme.dialogTheme.contentTextStyle?.fontFamily, family);
    expect(theme.tooltipTheme.textStyle?.fontFamily, family);
    final labels = theme.navigationBarTheme.labelTextStyle!;
    expect(labels.resolve({})?.fontFamily, family);
    expect(labels.resolve({WidgetState.selected})?.fontFamily, family);
  });

  testWidgets('desktop fits project switch in a narrow window and phone never shows it', (t) async {
    final host = MockHost();
    var changes = 0;
    final project = '项目名称很长' * 15;
    t.view.devicePixelRatio = 1;
    addTearDown(t.view.reset);
    for (final width in [1200, 780, 320]) {
      final mobile = width == 320;
      t.view.physicalSize = Size(width.toDouble(), 540);
      await t.pumpWidget(
        BridgePanel(
          call: host.call,
          disposeClient: () {},
          mobileClient: mobile,
          usage: (_) => const SizedBox(),
          projectName: project,
          onChangeProject: () => changes++,
        ),
      );
      await t.pumpAndSettle();
      final scheme = Theme.of(t.element(find.byType(Scaffold))).colorScheme;
      expect(scheme.primary, teal);
      expect(scheme.surface, Colors.white);
      expect(find.text(project), width == 1200 ? findsOneWidget : findsNothing);
      final button = find.byTooltip('切换项目');
      if (mobile) {
        expect(button, findsNothing);
      } else {
        await click(t, button);
      }
      expect(t.takeException(), isNull);
      await end(t);
    }
    expect(changes, 2);
  });

  testWidgets('desktop confirms a snapshot of the reviewed version without resending', (t) async {
    final host = MockHost();
    host.chats.first['canArchive'] = true;
    await host.boot(t);
    await click(t, find.byTooltip('保存到本机'));
    expect(host.requests('saveArchive'), isEmpty);
    await click(t, find.text('取消'));
    await click(t, find.byTooltip('保存到本机'));
    await click(t, find.text('确认保存'));
    expect(host.requests('saveArchive'), [
      {'id': 'alpha', 'version': 'v1', 'confirmed': true},
    ]);
    expect(host.requests('sendChat'), isEmpty);
    await end(t);
  });
  testWidgets('desktop defaults to chats and confirms one explicitly selected group bot', (t) async {
    final host = MockHost();
    await host.boot(t);
    expect(find.text('聊天'), findsOneWidget);
    expect(host.requests('sources'), isEmpty);
    expect(find.byTooltip('复制代码'), findsOneWidget);
    await click(t, find.byTooltip('会话详情'));
    await click(t, find.text('job'));
    expect(find.text('src/lib.dart'), findsOneWidget);
    await click(t, find.text('点名一个 Bot'));
    await click(t, find.text('乙').last);
    await t.enterText(draft(), '讨论一个问题');
    await t.pump();
    await click(t, find.byTooltip('发送消息'));
    expect(find.text('只给乙的上下文'), findsOneWidget);
    expect(find.textContaining('最多触发 3 次模型请求'), findsOneWidget);
    expect(find.text('只给甲的上下文'), findsNothing);
    expect(find.textContaining('https://a.invalid'), findsWidgets);
    expect(host.requests('sendChat'), isEmpty);
    await click(t, find.text('取消'));
    await click(t, find.byTooltip('发送消息'));
    await click(t, find.text('确认发送'));
    final payload = host.requests('sendChat').single;
    expect(payload['to'], 'b');
    expect(payload['version'], 'v1');
    expect(payload['text'], '讨论一个问题');
    expect(payload['requestId'], matches(RegExp(r'^[0-9a-f]{32}$')));
    expect(payload['confirmed'], isTrue);
    await click(t, find.byTooltip('关闭互问'));
    await click(t, find.text('确认关闭'));
    expect(host.requests('disablePeer'), [
      {'id': 'alpha'},
    ]);
    await end(t);
  });
  testWidgets('mobile shows only chats and usage, quotes read-only history into unsent draft', (t) async {
    final host = MockHost();
    host.chats.last['messages'][0]['role'] = 'user';
    host.chats.last['messages'][0]['from'] = '我';
    host.chats.last['messages'][0]['at'] = 0;
    await host.boot(t, width: 360, mobile: true);
    expect(find.text('任务与终端'), findsNothing);
    expect(find.text('设备与授权'), findsNothing);
    await click(t, find.byKey(const ValueKey('conversation-history')));
    expect(draft(), findsNothing);
    expect(find.textContaining('1970'), findsNothing);
    await click(t, find.text('引用到新对话'));
    await click(t, find.text('甲').last);
    await click(t, find.text('创建单聊'));
    expect(host.requests('createChat').single['bots'], ['a']);
    expect(t.widget<TextField>(draft()).controller!.text, contains('原始内容'));
    expect(host.requests('sendChat'), isEmpty);
    await click(t, find.byTooltip('返回列表'));
    await click(t, find.text('用量与效率'));
    expect(find.text('用量数据'), findsOneWidget);
    await click(t, find.text('聊天'));
    expect(host.calls.map((v) => v.$1).toSet(), {'inbox', 'createChat', 'mobileUsage'});
    await end(t);
  });
  testWidgets('delivery status is visible and a changed context blocks confirmation', (t) async {
    final host = MockHost();
    host.chats.first['messages'] = [
      {
        'id': 'peer',
        'role': 'peer',
        'from': 'a',
        'to': 'b',
        'text': '问题示例',
        'status': 'uncertain',
        'at': DateTime.now().millisecondsSinceEpoch,
      },
    ];
    await host.boot(t, width: 345, mobile: true);
    await click(t, find.byKey(const ValueKey('conversation-alpha')));
    expect(find.textContaining('送达未确认'), findsOneWidget);
    await click(t, find.textContaining('协作 ·'));
    expect(find.text('问题示例'), findsOneWidget);
    await click(t, find.byTooltip('选择接收方'));
    await click(t, find.text('乙').last);
    await t.enterText(draft(), '请核对版本');
    await t.pump();
    await click(t, find.byTooltip('发送消息'));
    host.chats.first['version'] = 'v2';
    await t.pump(const Duration(seconds: 1));
    await t.pump();
    await click(t, find.text('确认发送'));
    expect(host.requests('sendChat'), isEmpty);
    expect(t.widget<TextField>(draft()).controller!.text, '请核对版本');
    await end(t);
  });
  testWidgets('mobile creates a group, handles long content and disconnects safely', (t) async {
    final host = MockHost();
    host.chats.first['title'] = '长名称' * 45;
    host.chats.first['messages'][0]['text'] = '```dart\n${'a' * 700}\n```\n${'测试' * 2000}';
    await host.boot(t, width: 320, mobile: true);
    await click(t, find.byKey(const ValueKey('conversation-alpha')));
    await click(t, find.text('展开全文'));
    await click(t, find.byTooltip('会话详情'));
    await click(t, find.byTooltip('关闭详情'));
    await click(t, find.byTooltip('返回列表'));
    await click(t, find.byTooltip('新建对话'));
    await click(t, find.text('甲').last);
    await click(t, find.text('乙').last);
    expect(t.widget<SwitchListTile>(find.byType(SwitchListTile)).value, isFalse);
    await click(t, find.text('群内互问'));
    await click(t, find.text('创建群聊'));
    expect(host.requests('createChat').single['hybrid'], isTrue);
    host.disconnected = true;
    await t.pump(const Duration(seconds: 1));
    await t.pump();
    expect(draft(), findsNothing);
    expect(find.text('重试连接'), findsOneWidget);
    await end(t);
  });
  testWidgets('desktop source selection is explicit, mobile pairing is confirmed', (t) async {
    final host = MockHost();
    await host.boot(t, width: 780);
    await click(t, find.text('设备与授权'));
    expect(host.requests('authorize'), isEmpty);
    expect(t.widget<CheckboxListTile>(find.byKey(const ValueKey('disabled'))).onChanged, isNull);
    await click(t, find.text('可选记录'));
    expect(host.requests('authorize'), [
      {'id': 'c1', 'enabled': true},
    ]);
    await click(t, find.text('开启手机配对'));
    expect(host.requests('hubStart'), isEmpty);
    await click(t, find.text('确认开启'));
    expect(find.text('654321'), findsOneWidget);
    await click(t, find.text('停止访问'));
    await click(t, find.text('确认停止'));
    expect(find.text('654321'), findsNothing);
    await end(t);
  });
}
