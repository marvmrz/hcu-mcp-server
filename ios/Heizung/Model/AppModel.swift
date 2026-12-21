import Foundation
import LocalAuthentication
import Observation
import WidgetKit

/// Zentraler Zustand der App: Anmeldung, Sperre und die zuletzt geladenen Daten.
@MainActor
@Observable
final class AppModel {
    enum Phase { case signedOut, locked, ready }

    var phase: Phase
    var service: any HomeService = DemoService()
    var isDemo = false
    var home: HomeState?
    var error: String?
    var deviceName: String?

    let presence = PresenceMonitor()

    /// Chatverlauf mit der KI, bleibt beim Schließen der App erhalten (nur auf diesem iPhone).
    var chat: [ChatMessage] = AppModel.loadChat() {
        didSet { AppModel.saveChat(chat) }
    }

    private static func loadChat() -> [ChatMessage] {
        guard let data = UserDefaults.standard.data(forKey: "chat") else { return [] }
        return (try? JSONDecoder().decode([ChatMessage].self, from: data)) ?? []
    }

    private static func saveChat(_ chat: [ChatMessage]) {
        let data = try? JSONEncoder().encode(Array(chat.suffix(100)))
        UserDefaults.standard.set(data, forKey: "chat")
    }

    init() {
        if let stored = Keychain.load() {
            phase = .locked
            deviceName = stored.device
            service = LiveService(baseURL: stored.server, tokens: TokenManager(access: stored))
        } else {
            phase = .signedOut
        }
        presence.onChange = { [weak self] state in
            guard let self, !self.isDemo, self.phase != .signedOut else { return false }
            do { try await self.service.reportPresence(state); return true } catch { return false }
        }
    }

    // MARK: Anmeldung

    func finishSignIn(_ result: OAuth.Result) {
        Keychain.save(result.access)
        deviceName = result.access.device
        let tokens = TokenManager(access: result.access, accessToken: result.token.access_token, expiresIn: TimeInterval(result.token.expires_in))
        service = LiveService(baseURL: result.access.server, tokens: tokens)
        isDemo = false
        phase = .ready
        Task { await refresh() }
    }

    func startDemo() {
        service = DemoService()
        isDemo = true
        deviceName = "Demo"
        phase = .ready
        Task { await refresh() }
    }

    func signOut() {
        Keychain.delete()
        WidgetStore.clear()
        WidgetCenter.shared.reloadAllTimelines()
        chat = []
        presence.stop()
        home = nil
        isDemo = false
        phase = .signedOut
    }

    // MARK: Face ID

    func lock() {
        if phase == .ready && !isDemo { phase = .locked }
    }

    func unlock() async {
        let context = LAContext()
        context.localizedCancelTitle = "Abbrechen"
        do {
            // Face ID, bei Problemen fällt iOS auf den Gerätecode zurück.
            let ok = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Heizung entsperren")
            if ok {
                phase = .ready
                await refresh()
            }
        } catch {
            self.error = nil
        }
    }

    // MARK: Daten

    func refresh() async {
        do {
            home = try await service.home()
            error = nil
            await updateWidgets()
        } catch {
            show(error)
        }
    }

    /// Führt eine Änderung aus und lädt danach den Stand neu.
    func perform(_ action: @escaping () async throws -> Void) async {
        do {
            try await action()
            await refresh()
        } catch {
            show(error)
        }
    }

    // MARK: Widgets

    /// Legt den aktuellen Stand für die Widgets ab und besorgt einmalig den Lese-Schlüssel.
    private func updateWidgets() async {
        guard !isDemo, let home, let live = service as? LiveService else { return }
        let previous = WidgetStore.snapshot
        let people = home.presence.people
        WidgetStore.snapshot = WidgetData(
            updatedAt: Date(),
            rooms: home.rooms.map {
                .init(id: $0.id, name: $0.name, actual: $0.actual, target: $0.target,
                      humidity: $0.humidity, heating: $0.heating, valve: $0.valve)
            },
            outdoor: previous?.outdoor,
            mode: .init(
                vacation: home.vacation.active ? .init(until: home.vacation.until, temp: home.vacation.temperature) : nil,
                eco: home.eco.active ? .init(until: home.eco.until, temp: home.eco.temperature) : nil),
            presence: people.isEmpty ? nil : .init(home: people.filter { $0.state == .home }.count, total: people.count),
            ai: .init(enabled: home.ai.enabled, summaryShort: previous?.ai?.summaryShort))
        if WidgetStore.token == nil || WidgetStore.server != live.baseURL {
            if let token = try? await live.widgetToken() {
                WidgetStore.server = live.baseURL
                WidgetStore.token = token
            }
        }
        WidgetCenter.shared.reloadAllTimelines()
    }

    func show(_ error: Error) {
        if (error as? ServiceError)?.message == ServiceError.signedOut.message {
            signOut()
        }
        self.error = error.localizedDescription
    }
}
