import AppKit
import Foundation
import UserNotifications

struct RouterUiMeta: Decodable {
    let url: String
    let port: Int
    let token: String
    let pid: Int?
}

struct HeldItem: Decodable {
    let id: String
    let thread_id: String
    let from_project: String
    let to_project: String
    let from_client: String?
    let to_client: String?
    let topic: String
    let status: String
    let hold_reason: String
    let created_at: String
}

struct TrayStatusResponse: Decodable {
    let ok: Bool
    let ui_url: String
    let held_count: Int
    let unread_count: Int
    let session_count: Int
    let idle_sessions: Int
    let running_sessions: Int
    let held_items: [HeldItem]
}

struct QueuedNotification: Decodable {
    let id: String
    let title: String
    let subtitle: String?
    let body: String
    let urgency: String?
    let sound: Bool?
    let open_url: String?
    let msg_id: String?
    let category: String?
}

final class AgentMeshTrayApp: NSObject, NSApplicationDelegate, UNUserNotificationCenterDelegate {
    private var statusItem: NSStatusItem!
    private var pollTimer: Timer?
    private var notifyQueueTimer: Timer?
    private var currentMeta: RouterUiMeta?
    private var currentStatus: TrayStatusResponse?
    private var seenHeldIds = Set<String>()
    private var seededSeen = false
    private var baseLogoImage: NSImage?
    private let homeDir: String

    override init() {
        var dir = ProcessInfo.processInfo.environment["AGY_MESSENGER_HOME"] ?? ""
        let args = CommandLine.arguments
        if let idx = args.firstIndex(of: "--data-dir"), idx + 1 < args.count {
            dir = args[idx + 1]
        } else if let eq = args.first(where: { $0.hasPrefix("--data-dir=") }) {
            dir = String(eq.dropFirst("--data-dir=".count))
        }
        if dir.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            dir = (NSHomeDirectory() as NSString).appendingPathComponent(".config/agy-messenger")
        }
        self.homeDir = dir
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        if let logoPath = Bundle.main.path(forResource: "amm-logo", ofType: "png"),
           let img = NSImage(contentsOfFile: logoPath) {
            baseLogoImage = img
        }
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateStatusBarTitle(connected: false, heldCount: 0, unreadCount: 0)
        rebuildMenu()
        setupNotifications()
        writeHeartbeat()

        pollOnce()
        drainNotificationQueue()
        pollTimer = Timer.scheduledTimer(withTimeInterval: 3.0, repeats: true) { [weak self] _ in
            self?.writeHeartbeat()
            self?.pollOnce()
        }
        notifyQueueTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.drainNotificationQueue()
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        let hbPath = (homeDir as NSString).appendingPathComponent("tray-heartbeat.json")
        try? FileManager.default.removeItem(atPath: hbPath)
    }

    private func writeHeartbeat() {
        let hbPath = (homeDir as NSString).appendingPathComponent("tray-heartbeat.json")
        let payload: [String: Any] = [
            "pid": Int(ProcessInfo.processInfo.processIdentifier),
            "updated_at_ms": Int64(Date().timeIntervalSince1970 * 1000)
        ]
        if let data = try? JSONSerialization.data(withJSONObject: payload) {
            try? data.write(to: URL(fileURLWithPath: hbPath), options: .atomic)
        }
    }

    private func drainNotificationQueue() {
        let queueDir = (homeDir as NSString).appendingPathComponent("tray-notifications")
        guard let files = try? FileManager.default.contentsOfDirectory(atPath: queueDir) else {
            return
        }
        let jsonFiles = files.filter { $0.hasSuffix(".json") }.sorted()
        guard !jsonFiles.isEmpty else { return }

        let center = UNUserNotificationCenter.current()
        for file in jsonFiles {
            let fullPath = (queueDir as NSString).appendingPathComponent(file)
            guard let data = try? Data(contentsOf: URL(fileURLWithPath: fullPath)) else {
                try? FileManager.default.removeItem(atPath: fullPath)
                continue
            }
            try? FileManager.default.removeItem(atPath: fullPath)

            guard let item = try? JSONDecoder().decode(QueuedNotification.self, from: data) else {
                continue
            }

            if let msgId = item.msg_id, !msgId.isEmpty {
                seenHeldIds.insert(msgId)
            }

            let content = UNMutableNotificationContent()
            content.title = item.title
            if let sub = item.subtitle, !sub.isEmpty {
                content.subtitle = sub
            }
            content.body = item.body
            if item.sound == true {
                content.sound = .default
            }
            if item.category == "OWNER_APPROVAL" {
                content.categoryIdentifier = "OWNER_APPROVAL"
            }

            var userInfo: [AnyHashable: Any] = [:]
            if let msgId = item.msg_id, !msgId.isEmpty {
                userInfo["msg_id"] = msgId
            }
            if let openUrl = item.open_url, !openUrl.isEmpty {
                userInfo["open_url"] = openUrl
            } else if let base = currentMeta?.url {
                userInfo["open_url"] = "\(base)/?tab=approvals"
            }
            content.userInfo = userInfo

            let req = UNNotificationRequest(
                identifier: item.id,
                content: content,
                trigger: nil
            )
            center.add(req, withCompletionHandler: nil)
        }
    }

    private func setupNotifications() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self

        let reviewAction = UNNotificationAction(
            identifier: "REVIEW_ACTION",
            title: "Review Thread",
            options: [.foreground]
        )
        let approveAction = UNNotificationAction(
            identifier: "APPROVE_ACTION",
            title: "Approve & Reset Hops",
            options: []
        )
        let category = UNNotificationCategory(
            identifier: "OWNER_APPROVAL",
            actions: [reviewAction, approveAction],
            intentIdentifiers: [],
            options: []
        )
        center.setNotificationCategories([category])
        center.requestAuthorization(options: [.alert, .sound, .badge]) { _, _ in }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        if #available(macOS 11.0, *) {
            completionHandler([.banner, .sound, .list])
        } else {
            completionHandler([.alert, .sound])
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let info = response.notification.request.content.userInfo
        let msgId = info["msg_id"] as? String ?? ""
        let openUrl = info["open_url"] as? String ?? ""

        if response.actionIdentifier == "APPROVE_ACTION", !msgId.isEmpty {
            callOwnerTool(name: "app_approve_owner_gate", arguments: ["message_id": msgId]) { [weak self] in
                self?.pollOnce()
                completionHandler()
            }
            return
        }

        if let url = URL(string: openUrl), !openUrl.isEmpty {
            NSWorkspace.shared.open(url)
        } else if let base = currentMeta?.url, let url = URL(string: "\(base)/?tab=approvals") {
            NSWorkspace.shared.open(url)
        }
        completionHandler()
    }

    private func loadRouterMeta() -> RouterUiMeta? {
        let path = (homeDir as NSString).appendingPathComponent("router-ui.json")
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: path)) else {
            return nil
        }
        return try? JSONDecoder().decode(RouterUiMeta.self, from: data)
    }

    private func pollOnce() {
        guard let meta = loadRouterMeta() else {
            DispatchQueue.main.async {
                self.currentMeta = nil
                self.currentStatus = nil
                self.updateStatusBarTitle(connected: false, heldCount: 0, unreadCount: 0)
                self.rebuildMenu()
            }
            return
        }
        guard let url = URL(string: "\(meta.url)/api/tray-status") else { return }

        var req = URLRequest(url: url)
        req.timeoutInterval = 2.5
        req.setValue(meta.token, forHTTPHeaderField: "X-Agy-Token")

        URLSession.shared.dataTask(with: req) { [weak self] data, response, _ in
            guard let self = self else { return }
            let http = response as? HTTPURLResponse
            guard
                let data = data,
                http?.statusCode == 200,
                let decoded = try? JSONDecoder().decode(TrayStatusResponse.self, from: data),
                decoded.ok
            else {
                DispatchQueue.main.async {
                    self.currentMeta = nil
                    self.currentStatus = nil
                    self.updateStatusBarTitle(connected: false, heldCount: 0, unreadCount: 0)
                    self.rebuildMenu()
                }
                return
            }

            DispatchQueue.main.async {
                self.currentMeta = meta
                self.currentStatus = decoded
                self.updateStatusBarTitle(
                    connected: true,
                    heldCount: decoded.held_count,
                    unreadCount: decoded.unread_count
                )
                self.handleNewHeldNotifications(decoded)
                self.rebuildMenu()
            }
        }.resume()
    }

    private func handleNewHeldNotifications(_ status: TrayStatusResponse) {
        let currentIds = Set(status.held_items.map { $0.id })
        if !seededSeen {
            seenHeldIds = currentIds
            seededSeen = true
            return
        }

        let newlyHeld = status.held_items.filter { !seenHeldIds.contains($0.id) }
        seenHeldIds = currentIds

        let center = UNUserNotificationCenter.current()
        for item in newlyHeld {
            let content = UNMutableNotificationContent()
            content.title = "AgentMesh — Approval Needed"
            content.subtitle = "\(item.from_project) → \(item.to_project) (\(item.hold_reason))"
            content.body = "\(item.id): \(item.topic)"
            content.sound = .default
            content.categoryIdentifier = "OWNER_APPROVAL"
            content.userInfo = [
                "msg_id": item.id,
                "thread_id": item.thread_id,
                "open_url": "\(status.ui_url)/?tab=approvals&msg=\(item.id)"
            ]

            let req = UNNotificationRequest(
                identifier: "agentmesh-held-\(item.id)",
                content: content,
                trigger: nil
            )
            center.add(req, withCompletionHandler: nil)
        }
    }

    private func buildFallbackVectorLogo(in rect: NSRect) {
        let bgPath = NSBezierPath(roundedRect: rect.insetBy(dx: 1.0, dy: 1.0), xRadius: 4.0, yRadius: 4.0)
        NSColor(calibratedRed: 0.08, green: 0.12, blue: 0.21, alpha: 1.0).setFill()
        bgPath.fill()

        let strokeGrad = NSGradient(
            starting: NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 1.0),
            ending: NSColor(calibratedRed: 0.66, green: 0.33, blue: 0.97, alpha: 1.0)
        )
        NSGraphicsContext.saveGraphicsState()
        bgPath.lineWidth = 1.25
        NSColor(calibratedRed: 0.39, green: 0.40, blue: 0.95, alpha: 1.0).setStroke()
        bgPath.stroke()
        NSGraphicsContext.restoreGraphicsState()
        _ = strokeGrad

        // Left node
        let leftNode = NSBezierPath(roundedRect: NSRect(x: 3.0, y: 5.5, width: 3.6, height: 7.0), xRadius: 1.3, yRadius: 1.3)
        NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 1.0).setStroke()
        leftNode.lineWidth = 1.1
        leftNode.stroke()

        // Right node
        let rightNode = NSBezierPath(roundedRect: NSRect(x: 11.4, y: 5.5, width: 3.6, height: 7.0), xRadius: 1.3, yRadius: 1.3)
        NSColor(calibratedRed: 0.66, green: 0.33, blue: 0.97, alpha: 1.0).setStroke()
        rightNode.lineWidth = 1.1
        rightNode.stroke()

        // Bidirectional arrows
        let arrows = NSBezierPath()
        arrows.lineWidth = 1.1
        arrows.lineCapStyle = .round
        arrows.move(to: NSPoint(x: 7.2, y: 10.6))
        arrows.line(to: NSPoint(x: 10.8, y: 10.6))
        arrows.move(to: NSPoint(x: 10.8, y: 7.4))
        arrows.line(to: NSPoint(x: 7.2, y: 7.4))
        NSColor(calibratedRed: 0.51, green: 0.55, blue: 0.97, alpha: 1.0).setStroke()
        arrows.stroke()
    }

    private func buildMenuBarIcon(connected: Bool, heldCount: Int, unreadCount: Int) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let img = NSImage(size: size, flipped: false) { rect in
            NSGraphicsContext.current?.imageInterpolation = .high
            let alpha: CGFloat = connected ? 1.0 : 0.45
            if let logo = self.baseLogoImage {
                logo.draw(
                    in: rect.insetBy(dx: 0.5, dy: 0.5),
                    from: .zero,
                    operation: .sourceOver,
                    fraction: alpha
                )
            } else {
                self.buildFallbackVectorLogo(in: rect)
            }

            // Crisp live corner indicator dot when approvals or unread items need attention
            if connected && (heldCount > 0 || unreadCount > 0) {
                let dotSize: CGFloat = heldCount > 0 ? 6.5 : 5.5
                let dotRect = NSRect(
                    x: rect.maxX - dotSize - 0.5,
                    y: rect.maxY - dotSize - 0.5,
                    width: dotSize,
                    height: dotSize
                )
                let haloRect = dotRect.insetBy(dx: -1.0, dy: -1.0)
                NSColor(calibratedRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.92).setFill()
                NSBezierPath(ovalIn: haloRect).fill()

                let dotColor: NSColor = heldCount > 0
                    ? NSColor(calibratedRed: 0.98, green: 0.62, blue: 0.05, alpha: 1.0)
                    : NSColor(calibratedRed: 0.22, green: 0.74, blue: 0.97, alpha: 1.0)
                dotColor.setFill()
                NSBezierPath(ovalIn: dotRect).fill()
            }
            return true
        }
        img.isTemplate = false
        return img
    }

    private func updateStatusBarTitle(connected: Bool, heldCount: Int, unreadCount: Int) {
        guard let button = statusItem.button else { return }
        button.image = buildMenuBarIcon(connected: connected, heldCount: heldCount, unreadCount: unreadCount)
        button.imagePosition = .imageLeft

        let font = NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold)
        let attr = NSMutableAttributedString()

        if !connected {
            attr.append(NSAttributedString(
                string: " ○",
                attributes: [.font: font, .foregroundColor: NSColor.secondaryLabelColor]
            ))
            button.toolTip = "AgentMeshMessenger — Push Router offline"
        } else if heldCount > 0 {
            attr.append(NSAttributedString(
                string: " \(heldCount)",
                attributes: [.font: font, .foregroundColor: NSColor.systemOrange]
            ))
            button.toolTip = "AgentMeshMessenger — \(heldCount) approval(s) waiting"
        } else if unreadCount > 0 {
            attr.append(NSAttributedString(
                string: " \(unreadCount)",
                attributes: [.font: font, .foregroundColor: NSColor(calibratedRed: 0.35, green: 0.78, blue: 1.0, alpha: 1.0)]
            ))
            button.toolTip = "AgentMeshMessenger — \(unreadCount) unread message(s)"
        } else {
            button.toolTip = "AgentMeshMessenger — All clear"
        }

        button.attributedTitle = attr
    }

    private func rebuildMenu() {
        let menu = NSMenu()
        menu.autoenablesItems = false

        if let status = currentStatus {
            let headerText: String
            if status.held_count > 0 {
                headerText = "AgentMesh · \(status.held_count) Approval(s) Pending"
            } else {
                headerText = "AgentMesh · All Clear (\(status.session_count) sessions)"
            }
            let header = NSMenuItem(title: headerText, action: nil, keyEquivalent: "")
            header.isEnabled = false
            menu.addItem(header)

            let subHeader = NSMenuItem(
                title: "Unread: \(status.unread_count)  ·  Idle: \(status.idle_sessions)  ·  Running: \(status.running_sessions)",
                action: nil,
                keyEquivalent: ""
            )
            subHeader.isEnabled = false
            menu.addItem(subHeader)
            menu.addItem(NSMenuItem.separator())

            if !status.held_items.isEmpty {
                let sectionLabel = NSMenuItem(title: "Awaiting Owner Approval", action: nil, keyEquivalent: "")
                sectionLabel.isEnabled = false
                menu.addItem(sectionLabel)

                for item in status.held_items.prefix(10) {
                    let routeLabel = "⚠ \(item.id) · \(item.from_project) → \(item.to_project) (\(item.hold_reason))"
                    let row = NSMenuItem(title: routeLabel, action: nil, keyEquivalent: "")
                    row.toolTip = item.topic

                    let sub = NSMenu()
                    let topicItem = NSMenuItem(title: "Topic: \(item.topic)", action: nil, keyEquivalent: "")
                    topicItem.isEnabled = false
                    sub.addItem(topicItem)
                    sub.addItem(NSMenuItem.separator())

                    let review = NSMenuItem(
                        title: "Review Thread in Inbox",
                        action: #selector(openUrlAction(_:)),
                        keyEquivalent: ""
                    )
                    review.target = self
                    review.representedObject = "\(status.ui_url)/?tab=approvals&msg=\(item.id)"
                    sub.addItem(review)

                    let approve = NSMenuItem(
                        title: "Approve & Dispatch (Reset Hops)",
                        action: #selector(approveAction(_:)),
                        keyEquivalent: ""
                    )
                    approve.target = self
                    approve.representedObject = item.id
                    sub.addItem(approve)

                    if item.hold_reason == "MAX_HOPS_EXCEEDED" {
                        let approveExtend = NSMenuItem(
                            title: "Approve & +20 Hops",
                            action: #selector(approveExtendAction(_:)),
                            keyEquivalent: ""
                        )
                        approveExtend.target = self
                        approveExtend.representedObject = item.id
                        sub.addItem(approveExtend)
                    }

                    let dismiss = NSMenuItem(
                        title: "Dismiss Held Message",
                        action: #selector(dismissAction(_:)),
                        keyEquivalent: ""
                    )
                    dismiss.target = self
                    dismiss.representedObject = item.id
                    sub.addItem(dismiss)

                    row.submenu = sub
                    menu.addItem(row)
                }
                menu.addItem(NSMenuItem.separator())
            }

            let openInbox = NSMenuItem(title: "Open AgentMesh Inbox", action: #selector(openUrlAction(_:)), keyEquivalent: "i")
            openInbox.target = self
            openInbox.representedObject = "\(status.ui_url)/?tab=inbox"
            menu.addItem(openInbox)

            let openApprovals = NSMenuItem(title: "Open Approvals", action: #selector(openUrlAction(_:)), keyEquivalent: "a")
            openApprovals.target = self
            openApprovals.representedObject = "\(status.ui_url)/?tab=approvals"
            menu.addItem(openApprovals)

            let openAnalytics = NSMenuItem(title: "Open Analytics", action: #selector(openUrlAction(_:)), keyEquivalent: "")
            openAnalytics.target = self
            openAnalytics.representedObject = "\(status.ui_url)/?tab=analytics"
            menu.addItem(openAnalytics)
        } else {
            let offline = NSMenuItem(title: "AgentMesh Push Router Offline", action: nil, keyEquivalent: "")
            offline.isEnabled = false
            menu.addItem(offline)

            let hint = NSMenuItem(title: "Restart Push Router or run: amm ui", action: nil, keyEquivalent: "")
            hint.isEnabled = false
            menu.addItem(hint)
        }

        menu.addItem(NSMenuItem.separator())

        let refresh = NSMenuItem(title: "Refresh Now", action: #selector(refreshAction(_:)), keyEquivalent: "r")
        refresh.target = self
        menu.addItem(refresh)

        let quit = NSMenuItem(title: "Quit AgentMesh Tray", action: #selector(quitAction(_:)), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)

        statusItem.menu = menu
    }

    @objc private func openUrlAction(_ sender: NSMenuItem) {
        guard let urlStr = sender.representedObject as? String, let url = URL(string: urlStr) else {
            return
        }
        NSWorkspace.shared.open(url)
    }

    @objc private func approveAction(_ sender: NSMenuItem) {
        guard let msgId = sender.representedObject as? String else { return }
        callOwnerTool(name: "app_approve_owner_gate", arguments: ["message_id": msgId]) { [weak self] in
            self?.pollOnce()
        }
    }

    @objc private func approveExtendAction(_ sender: NSMenuItem) {
        guard let msgId = sender.representedObject as? String else { return }
        callOwnerTool(
            name: "app_approve_owner_gate",
            arguments: ["message_id": msgId, "extend_max_hops": 20]
        ) { [weak self] in
            self?.pollOnce()
        }
    }

    @objc private func dismissAction(_ sender: NSMenuItem) {
        guard let msgId = sender.representedObject as? String else { return }
        callOwnerTool(name: "app_dismiss_held", arguments: ["message_id": msgId]) { [weak self] in
            self?.pollOnce()
        }
    }

    @objc private func refreshAction(_ sender: NSMenuItem) {
        pollOnce()
    }

    @objc private func quitAction(_ sender: NSMenuItem) {
        NSApplication.shared.terminate(nil)
    }

    private func callOwnerTool(name: String, arguments: [String: Any], completion: @escaping () -> Void) {
        guard let meta = currentMeta, let url = URL(string: "\(meta.url)/api/tool") else {
            completion()
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 5.0
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue(meta.token, forHTTPHeaderField: "X-Agy-Token")
        let payload: [String: Any] = ["name": name, "arguments": arguments]
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)

        URLSession.shared.dataTask(with: req) { _, _, _ in
            DispatchQueue.main.async {
                completion()
            }
        }.resume()
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AgentMeshTrayApp()
app.delegate = delegate
app.run()
