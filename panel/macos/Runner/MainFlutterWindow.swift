import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow {
  private var projectChannel: FlutterMethodChannel?

  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)
    title = "Agent Bridge"
    contentMinSize = NSSize(width: 780, height: 540)
    setContentSize(NSSize(width: 1140, height: 740))
    center()

    RegisterGeneratedPlugins(registry: flutterViewController)
    let channel = FlutterMethodChannel(
      name: "agent_bridge/project",
      binaryMessenger: flutterViewController.engine.binaryMessenger
    )
    projectChannel = channel
    channel.setMethodCallHandler { [weak self] call, reply in
      guard let window = self, window.attachedSheet == nil else {
        reply(nil)
        return
      }
      switch call.method {
      case "chooseDirectory":
        let panel = NSOpenPanel()
        panel.title = "选择项目文件夹"
        panel.prompt = "打开项目"
        panel.canChooseFiles = false
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.resolvesAliases = true
        panel.beginSheetModal(for: window) { result in
          guard result == .OK, let url = panel.url, url.isFileURL else {
            reply(nil)
            return
          }
          reply(url.resolvingSymlinksInPath().standardizedFileURL.path)
        }
      case "confirmChange":
        let alert = NSAlert()
        alert.messageText = "返回项目选择？"
        alert.informativeText = "当前项目的独立终端和手机连接将关闭，未存档的独立聊天会丢失。正在运行的 Agent 任务会继续。"
        alert.addButton(withTitle: "取消")
        alert.addButton(withTitle: "返回选择")
        alert.beginSheetModal(for: window) { result in
          reply(result == .alertSecondButtonReturn)
        }
      default:
        reply(FlutterMethodNotImplemented)
      }
    }

    super.awakeFromNib()
  }
}
